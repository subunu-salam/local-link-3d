// ---------------------------------------------------------------------------
// MongoDB storage (used when MONGODB_URI is set).
//
// MongoDB is the ONLY permanent store: one collection per table, one document per row.
// Each server instance keeps an in-memory SQL copy so the app's existing queries run
// unchanged. The rules that keep data safe when Vercel runs several instances at once:
//
//   • Every /api request first pulls whatever other instances changed.
//   • Every write runs under one database-wide lock, so two instances can never hand out
//     the same id or overwrite each other's row.
//   • A write is answered only AFTER MongoDB has confirmed it (one transaction, majority).
//     If that fails the person sees an error, never a false "saved".
//   • Only changed rows are written, never the whole database.
//   • Photos live in their own collection and are served from /api/photo/<id>, so they are
//     not re-downloaded each time an instance starts (this is what used up the Turso quota).
//   • Demo data is never seeded here.
//
// First start: rows are copied from Turso (TURSO_DATABASE_URL + TURSO_AUTH_TOKEN), read
// back and compared one by one. The app opens only if every row matches. Turso is only
// ever read. See docs/MONGODB.md.
// By default the app does not wait for Turso: it starts on MongoDB with the original catalogue.
// (COPY_FROM_TURSO=1 brings back the wait-and-copy start described above.) New records get ids from ID_FLOOR up, so old Turso rows can be added later.
// ---------------------------------------------------------------------------
import { MongoClient, Binary } from 'mongodb';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'libsql';
import { db, MONGO, initSchema, loadViewOnlyCatalogue } from './db.js';
import { ADMIN_EMAIL, FROM_TURSO } from './auth.js';

const LOCK_MS = 8000;                  // a crashed instance frees the lock after this long
const LOCK_WAIT_MS = 12000;            // how long a write queues before giving up
const KEEP_CHANGES_S = 7 * 24 * 3600;  // change log kept for running instances to catch up from
const ID_FLOOR = 1000000;              // fresh start: new ids begin after this, clear of every id in Turso
const NATIVE = new Set(['ux_events']); // append-only analytics: goes straight to MongoDB
const PHOTO = /data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})/g;
const PHOTO_REF = /\/api\/photo\/([0-9a-f]{64})/g;
const TXN = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const qi = (name) => '"' + String(name).replace(/"/g, '""') + '"';

export class StoreError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/* ---------------- connection ---------------- */
let _client = null, _connecting = null;
async function mongo() {
  if (_client) return _client.db(process.env.MONGODB_DB || 'locallink');
  _connecting ??= (async () => {
    const c = new MongoClient(process.env.MONGODB_URI, {
      maxPoolSize: 10, maxIdleTimeMS: 60000, serverSelectionTimeoutMS: 8000,
      retryWrites: true, w: 'majority', readPreference: 'primary',
    });
    await c.connect(); _client = c;
  })().finally(() => { _connecting = null; });
  await _connecting;
  return _client.db(process.env.MONGODB_DB || 'locallink');
}
export async function closeStore() { if (_client) { await _client.close(); _client = null; } }

/* ---------------- local SQL copy ---------------- */
let TABLES = {};   // table -> { pk, cols:Set }
let localSeq = -1; // last change applied to this instance's copy (-1 = nothing loaded yet)

function describe(d, table) {
  const info = d.prepare(`PRAGMA table_info(${qi(table)})`).all();
  const pk = info.filter(c => c.pk);
  return { pk: pk.length === 1 ? pk[0].name : null, cols: new Set(info.map(c => c.name)) };
}
function userTables(d) {
  return d.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name)
    .filter(n => !/^(sqlite_|libsql_|_ll_)/.test(n));
}
if (MONGO) {
  initSchema();
  db.exec('CREATE TABLE _ll_dirty(n INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, k)');
  for (const t of userTables(db)) {
    if (NATIVE.has(t)) continue;
    TABLES[t] = describe(db, t);
    const pk = qi(TABLES[t].pk);
    // every INSERT / UPDATE / DELETE notes which row changed; no query has to remember to do it
    db.exec(`CREATE TRIGGER ${qi('_ll_i_' + t)} AFTER INSERT ON ${qi(t)} BEGIN INSERT INTO _ll_dirty(t,k) VALUES('${t}',NEW.${pk}); END;
      CREATE TRIGGER ${qi('_ll_u_' + t)} AFTER UPDATE ON ${qi(t)} BEGIN INSERT INTO _ll_dirty(t,k) VALUES('${t}',NEW.${pk}); END;
      CREATE TRIGGER ${qi('_ll_d_' + t)} AFTER DELETE ON ${qi(t)} BEGIN INSERT INTO _ll_dirty(t,k) VALUES('${t}',OLD.${pk}); END;`);
  }
}
const toSql = (v) => v === undefined ? null : v instanceof Binary ? Buffer.from(v.buffer) : typeof v === 'boolean' ? Number(v) : v;
function putRow(table, doc) {
  const meta = TABLES[table];
  const { _id, ...row } = doc;
  for (const c of Object.keys(row)) if (!meta.cols.has(c)) { db.exec(`ALTER TABLE ${qi(table)} ADD COLUMN ${qi(c)}`); meta.cols.add(c); }
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${qi(table)}(${cols.map(qi).join(',')}) VALUES(${cols.map(() => '?').join(',')})`).run(...cols.map(c => toSql(row[c])));
}
const delRow = (table, key) => db.prepare(`DELETE FROM ${qi(table)} WHERE ${qi(TABLES[table].pk)}=?`).run(key);

async function hydrate(m, state) {
  const all = {};
  await Promise.all(Object.keys(TABLES).map(async t => { all[t] = await m.collection(t).find().sort({ _id: 1 }).toArray(); }));
  db.transaction(() => { // synchronous, so no request can see a half-loaded copy
    for (const t of Object.keys(TABLES)) { db.exec(`DELETE FROM ${qi(t)}`); for (const d of all[t]) putRow(t, d); }
    if (state.idFloor) for (const t of Object.keys(TABLES)) if (TABLES[t].pk === 'id') {
      const max = db.prepare(`SELECT MAX(id) n FROM ${qi(t)}`).get().n || 0;
      db.prepare('DELETE FROM sqlite_sequence WHERE name=?').run(t);
      db.prepare('INSERT INTO sqlite_sequence(name,seq) VALUES (?,?)').run(t, Math.max(state.idFloor, max));
    }
    db.exec('DELETE FROM _ll_dirty');
  })();
  localSeq = state.seq;
}

/* ---------------- pull changes made by other instances ---------------- */
async function pull() {
  const m = await mongo();
  let state = await m.collection('_meta').findOne({ _id: 'state' });
  if (!state || !state.ready) { await setup(m); state = await m.collection('_meta').findOne({ _id: 'state' }); }
  for (let i = 0; i < 5; i++) {
    if (localSeq === state.seq) return;
    if (localSeq < 0 || localSeq > state.seq) await hydrate(m, state);
    else {
      const log = await m.collection('_changes').find({ _id: { $gt: localSeq, $lte: state.seq } }).sort({ _id: 1 }).toArray();
      if (log.length !== state.seq - localSeq) await hydrate(m, state); // slept too long: reload
      else {
        const keys = {};
        for (const c of log) for (const [t, k] of c.rows) (keys[t] ??= new Set()).add(k);
        const got = {};
        await Promise.all(Object.keys(keys).filter(t => TABLES[t]).map(async t => { got[t] = await m.collection(t).find({ _id: { $in: [...keys[t]] } }).toArray(); }));
        db.transaction(() => {
          for (const t of Object.keys(got)) { for (const k of keys[t]) delRow(t, k); for (const d of got[t]) putRow(t, d);
            for (const k of keys[t]) db.prepare('DELETE FROM _ll_dirty WHERE t=? AND k=?').run(t, k); }
        })();
        localSeq = state.seq;
      }
    }
    state = await m.collection('_meta').findOne({ _id: 'state' });
  }
}
let _pulling = null;
export async function refresh({ fresh = false } = {}) {
  if (fresh && _pulling) await _pulling.catch(() => {});
  _pulling ??= pull().finally(() => { _pulling = null; });
  return _pulling;
}

export const storeVersion = () => localSeq;
export function warmStore() { if (MONGO) refresh().catch(() => {}); } // a failure is reported by the first real request

/* ---------------- database-wide write lock ---------------- */
async function lock(m, waitMs) {
  const owner = crypto.randomUUID(), end = Date.now() + waitMs, meta = m.collection('_meta');
  for (let wait = 15; ; wait = Math.min(150, wait * 1.5)) {
    const got = await meta.findOneAndUpdate({ _id: 'lock', $expr: { $lt: ['$until', '$$NOW'] } },
      [{ $set: { owner, until: { $add: ['$$NOW', LOCK_MS] } } }], { returnDocument: 'after' });
    if (got) break;
    if (!(await meta.findOne({ _id: 'lock' }))) { await meta.insertOne({ _id: 'lock', owner: null, until: new Date(0) }).catch(e => { if (e.code !== 11000) throw e; }); continue; }
    if (Date.now() > end) throw new StoreError('busy', 'BUSY');
    await sleep(wait * (0.5 + Math.random()));
  }
  const beat = setInterval(() => { meta.updateOne({ _id: 'lock', owner }, [{ $set: { until: { $add: ['$$NOW', LOCK_MS] } } }]).catch(() => {}); }, LOCK_MS / 3);
  beat.unref?.();
  let done = false;
  return { owner, release: async () => { if (done) return; done = true; clearInterval(beat);
    await meta.updateOne({ _id: 'lock', owner }, { $set: { owner: null, until: new Date(0) } }).catch(() => {}); } };
}

/* ---------------- photos ---------------- */
function extractPhotos(text, photos) {
  return text.replace(PHOTO, (whole, type, b64) => {
    const data = Buffer.from(b64, 'base64');
    if (data.toString('base64') !== b64) return whole; // not exactly reversible: leave it untouched
    const id = crypto.createHash('sha256').update(type + '\0').update(data).digest('hex');
    photos.set(id, { _id: id, mime: 'image/' + type, data: new Binary(data) });
    return '/api/photo/' + id;
  });
}
async function savePhotos(m, photos) {
  if (!photos.size) return;
  const have = new Set((await m.collection('_photos').find({ _id: { $in: [...photos.keys()] } }, { projection: { _id: 1 } }).toArray()).map(p => p._id));
  for (const p of photos.values()) if (!have.has(p._id)) await m.collection('_photos').updateOne({ _id: p._id }, { $setOnInsert: { mime: p.mime, data: p.data } }, { upsert: true });
}
export async function photo(id) {
  if (!/^[0-9a-f]{64}$/.test(id)) return null;
  const p = await (await mongo()).collection('_photos').findOne({ _id: id });
  return p && { mime: p.mime, data: Buffer.from(p.data.buffer) };
}

/* ---------------- save this instance's changes ---------------- */
async function commit(owner) {
  const last = db.prepare('SELECT MAX(n) n FROM _ll_dirty').get().n;
  if (!last) return;
  const rows = db.prepare('SELECT DISTINCT t, k FROM _ll_dirty WHERE n<=?').all(last);
  const m = await mongo(), photos = new Map(), byTable = {}, base = localSeq;
  for (const { t, k } of rows) {
    const pk = TABLES[t].pk;
    const row = db.prepare(`SELECT * FROM ${qi(t)} WHERE ${qi(pk)}=?`).all(k)[0];
    if (!row) { (byTable[t] ??= []).push({ deleteOne: { filter: { _id: k } } }); continue; }
    const doc = {};
    for (const c of TABLES[t].cols) {
      let v = row[c];
      if (typeof v === 'string' && v.includes('data:image/')) {
        const s = extractPhotos(v, photos);
        if (s !== v) { db.prepare(`UPDATE ${qi(t)} SET ${qi(c)}=? WHERE ${qi(pk)}=?`).run(s, k); v = s; }
      }
      doc[c] = v ?? null;
    }
    (byTable[t] ??= []).push({ replaceOne: { filter: { _id: k }, replacement: doc, upsert: true } });
  }
  const upTo = db.prepare('SELECT MAX(n) n FROM _ll_dirty').get().n;
  await savePhotos(m, photos);
  let seq;
  await _client.withSession(s => s.withTransaction(async () => {
    const held = await m.collection('_meta').updateOne({ _id: 'lock', owner },
      [{ $set: { until: { $add: ['$$NOW', LOCK_MS] } } }], { session: s });
    if (held.matchedCount !== 1) throw new StoreError('lock lost', 'LOCK_LOST');
    const st = await m.collection('_meta').findOneAndUpdate({ _id: 'state', ready: true }, { $inc: { seq: 1 } }, { session: s, returnDocument: 'after' });
    if (!st || st.seq !== base + 1) throw new StoreError('copy out of date', 'STALE');
    for (const t of Object.keys(byTable)) await m.collection(t).bulkWrite(byTable[t], { session: s });
    await m.collection('_changes').insertOne({ _id: st.seq, at: new Date(), rows: rows.map(r => [r.t, r.k]) }, { session: s });
    seq = st.seq;
  }, TXN));
  db.prepare('DELETE FROM _ll_dirty WHERE n<=?').run(upTo);
  if (localSeq === base) localSeq = seq;
}
function discardLocal() { db.exec('DELETE FROM _ll_dirty'); localSeq = -1; } // reload from MongoDB on the next request

/* ---------------- Express ---------------- */
let _tail = Promise.resolve(); // writes on this instance queue here before asking for the shared lock
function localTurn() { let free; const prev = _tail; _tail = new Promise(r => { free = r; }); return prev.then(() => free); }

const READ_ONLY_POSTS = new Set(['/auth/login', '/ask', '/tts', '/stt', '/live', '/track']);
function writes(req) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return !READ_ONLY_POSTS.has(req.path.replace(/\/+$/, ''));
  // opening a chat marks its messages as read
  let x = /^\/chat\/(\d+)\/?$/.exec(req.path);
  if (x) return !!db.prepare("SELECT id FROM chat_messages WHERE business_id=? AND sender='partner' AND read_by_user=0 LIMIT 1").all(Number(x[1])).length;
  x = /^\/partner\/chats\/(\d+)\/?$/.exec(req.path);
  if (x) return !!db.prepare("SELECT id FROM chat_messages WHERE user_id=? AND sender='user' AND read_by_partner=0 LIMIT 1").all(Number(x[1])).length;
  return false;
}
function unavailable(res, e) {
  console.error('[store]', e.code || '', e.message);
  const text = e.code === 'SETUP' ? 'Local Link is being updated. Please try again in a few minutes.'
    : e.code === 'BUSY' ? 'Local Link is busy right now. Please try again.'
    : 'We could not reach our database. Nothing was saved. Please try again.';
  return { status: 503, body: JSON.stringify({ error: text }) };
}
// View-only mode: the copy from Turso is still waiting. Public catalogue pages work from the original
// shops in the code; everything personal or that would save something is paused. localSeq stays -1,
// so commit() can never run on this data, and hydrate() replaces all of it with the real rows.
const VIEW_OK = /^\/(bootstrap|categories|businesses(\/\d+)?|products(\/\d+)?|services|workers|drivers|offers|news(\/\d+)?|events|local-info|subscription-plans|search|settings|places(\/[^/]+)?|place-photo|ai-status|voice-check|geo\/[a-z-]+)\/?$/;
const VIEW_POST_OK = new Set(['/ask', '/tts', '/stt', '/live']);
let _viewLoaded = false;
function viewOnly(req, res, next) {
  res.set({ 'X-Local-Link-Mode': 'view-only', 'Cache-Control': 'no-store' });
  if (req.method === 'POST' && req.path === '/track') return res.json({ ok: true });
  if (!(req.method === 'GET' && VIEW_OK.test(req.path)) && !(req.method === 'POST' && VIEW_POST_OK.has(req.path)))
    return res.status(503).set('Retry-After', '3600').json({ error: 'Sign-in, orders and registration are paused while we update Local Link. They will be back soon.', view_only: true });
  if (!_viewLoaded) { loadViewOnlyCatalogue(); _viewLoaded = true; }
  next();
}
export async function storeMiddleware(req, res, next) {
  const fail = (e) => { const u = unavailable(res, e); res.set('Retry-After', '30'); res.status(u.status).type('json').send(u.body); };
  try { await refresh(); } catch (e) {
    if (e.code !== 'SETUP' || localSeq >= 0) return fail(e);
    try { return viewOnly(req, res, next); } catch (e2) { return fail(e2); }
  }
  if (!writes(req)) return next();
  const free = await localTurn();
  let held;
  try { held = await lock(await mongo(), LOCK_WAIT_MS); await refresh({ fresh: true }); }
  catch (e) { await held?.release(); free(); return fail(e); }
  // Hold the reply until MongoDB has confirmed the write.
  const end = res.end; let finished = false;
  const finish = async () => { finished = true; await held.release(); free(); };
  res.end = function (...args) {
    res.end = end;
    (async () => {
      try {
        if (res.statusCode >= 500) discardLocal(); else await commit(held.owner);
        await finish(); end.apply(res, args);
      } catch (e) {
        discardLocal(); await finish();
        const u = unavailable(res, e), body = Buffer.from(u.body);
        for (const h of ['ETag', 'Content-Encoding', 'Cache-Control']) res.removeHeader(h);
        res.statusCode = u.status; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Content-Length', body.length);
        end.call(res, body);
      }
    })();
    return res;
  };
  // a handler that never answers must not block everyone else
  setTimeout(() => { if (!finished && res.end !== end) { res.end = end; discardLocal(); finish(); if (!res.headersSent) fail(new StoreError('handler timed out', 'TIMEOUT')); } }, 55000).unref?.();
  next();
}

/* ---------------- anonymous usage events ---------------- */
const sqlTime = (d = new Date()) => d.toISOString().slice(0, 19).replace('T', ' ');
export async function trackEvent(name, session, userId, meta) {
  const m = await mongo();
  const c = await m.collection('_meta').findOneAndUpdate({ _id: 'ux_events_id' }, { $inc: { n: 1 } }, { upsert: true, returnDocument: 'after' });
  await m.collection('ux_events').insertOne({ _id: c.n, id: c.n, name, session, user_id: userId, meta, created_at: sqlTime() });
}
export async function funnelRows(days) {
  const m = await mongo();
  const rows = await m.collection('ux_events').aggregate([
    { $match: { created_at: { $gte: sqlTime(new Date(Date.now() - days * 86400000)) } } },
    { $group: { _id: { n: '$name', s: '$session' }, events: { $sum: 1 } } },
    { $group: { _id: '$_id.n', events: { $sum: '$events' }, sessions: { $sum: { $cond: [{ $eq: ['$_id.s', null] }, 0, 1] } } } },
  ]).toArray();
  return rows.map(r => ({ name: r._id, sessions: r.sessions, events: r.events }));
}

/* ---------------- first start: copy everything from Turso, then prove it ---------------- */
const RETRY_MS = Number(process.env.COPY_RETRY_MS || 120000); // ask Turso at most this often, across all instances
let _lastTry = 0, _lastError = null;
async function setup(m) {
  if (!FROM_TURSO) return freshSetup(m);
  if (_lastError && Date.now() - _lastTry < RETRY_MS / 4) throw _lastError;
  const last = await m.collection('_meta').findOne({ _id: 'migration' });
  if (last && last.state === 'waiting' && Date.now() - last.at.getTime() < RETRY_MS) throw new StoreError('waiting for Turso', 'SETUP');
  let held;
  try { held = await lock(m, 0); } catch (e) { throw e.code === 'BUSY' ? new StoreError('copy already running', 'SETUP') : e; }
  try {
    const st = await m.collection('_meta').findOne({ _id: 'state' });
    if (st && st.ready) return;
    _lastTry = Date.now();
    await migrate(m, held.owner);
    _lastError = null;
  } catch (e) {
    const err = new StoreError('Copy from Turso not finished: ' + e.message, 'SETUP');
    _lastError = err;
    await m.collection('_meta').updateOne({ _id: 'migration' }, { $set: { state: 'waiting', at: new Date(), error: String(e.message).slice(0, 300) } }, { upsert: true }).catch(() => {});
    throw err;
  } finally { await held.release(); }
}
/* ---------------- fresh start: open on MongoDB without waiting for Turso ---------------- */
async function freshSetup(m) {
  let held;
  try { held = await lock(m, LOCK_WAIT_MS); } catch (e) { throw e.code === 'BUSY' ? new StoreError('start already running', 'SETUP') : e; }
  try {
    const st = await m.collection('_meta').findOne({ _id: 'state' });
    if (st && st.ready) return; // another instance finished it
    // Original shops from the code. No demo logins, orders, chats or leads; the shops have no owner until
    // an admin links one. The only account is the administrator, who chooses a password on /admin-setup.html.
    loadViewOnlyCatalogue();
    const rows = {};
    for (const t of Object.keys(TABLES)) rows[t] = db.prepare(`SELECT * FROM ${qi(t)}`).all().map(({ _metadata, ...r }) => ({ _id: r[TABLES[t].pk], ...r }));
    for (const b of rows.businesses) b.owner_id = null;
    for (const r of rows.reviews) r.user_id = null;
    const id = ID_FLOOR + 1; // not 1: a sign-in saved from the old site must never open this account
    rows.users = [{ _id: id, id, name: 'Local Link Admin', phone: null, email: ADMIN_EMAIL, password_hash: '', role: 'super_admin',
      avatar_color: '#0B5A55', lang: 'en', area_id: null, created_at: sqlTime() }];
    await m.collection('_changes').createIndex({ at: 1 }, { expireAfterSeconds: KEEP_CHANGES_S });
    await m.collection('ux_events').createIndex({ created_at: 1 });
    for (const t of Object.keys(rows)) if (!rows[t].length) await m.createCollection(t).catch(e => { if (e.code !== 48) throw e; });
    // one transaction: either the whole starting point is saved, or nothing is
    await fenced(m, held.owner, async (session) => {
      for (const t of Object.keys(rows)) {
        await m.collection(t).deleteMany({}, { session }); // only leftovers of an unfinished Turso copy
        if (rows[t].length) await m.collection(t).insertMany(rows[t], { session });
      }
      await m.collection('_meta').replaceOne({ _id: 'ux_events_id' }, { n: ID_FLOOR }, { upsert: true, session });
      await m.collection('_meta').replaceOne({ _id: 'migration' }, { state: 'fresh', at: new Date(), old_data: 'not copied from Turso yet' }, { upsert: true, session });
      await m.collection('_meta').replaceOne({ _id: 'state' }, { ready: true, seq: 0, idFloor: ID_FLOOR }, { upsert: true, session });
    });
    console.log('✅ Started on MongoDB with the original catalogue');
  } finally { await held.release(); }
}
function openSource() {
  const url = process.env.TURSO_DATABASE_URL || process.env.LIBSQL_URL, authToken = process.env.TURSO_AUTH_TOKEN || process.env.LIBSQL_AUTH_TOKEN;
  if (!url) throw new Error('TURSO_DATABASE_URL is not set, so there is nothing to copy from');
  if (url.startsWith('file:')) return { src: new Database(url.slice(5), { readonly: true }), done: () => {} }; // tests / a local export
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'll-copy-'));
  let src;
  try { src = new Database(path.join(dir, 'turso.db'), { syncUrl: url, authToken }); src.sync(); }
  catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
  return { src, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const bytes = (v) => v instanceof Binary ? Buffer.from(v.buffer) : v instanceof ArrayBuffer ? Buffer.from(new Uint8Array(v)) : ArrayBuffer.isView(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : null;
// One exact text form per row. An unexpected kind of value stops the copy instead of passing unnoticed.
const canonical = (row) => JSON.stringify(Object.keys(row).sort().map(k => { const v = row[k];
  if (v == null || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) return [k, v ?? null];
  const b = bytes(v); if (b) return [k, { bytes: b.toString('base64') }];
  throw new Error(`column ${k} holds a kind of value that cannot be copied safely`); }));

// Every write of the copy re-checks, in the same transaction, that we still hold the lock and that the
// app is not live yet, so a stalled attempt can never overwrite newer live data.
async function fenced(m, owner, fn) {
  await _client.withSession(s => s.withTransaction(async () => {
    const held = await m.collection('_meta').updateOne({ _id: 'lock', owner },
      [{ $set: { until: { $add: ['$$NOW', LOCK_MS] } } }], { session: s });
    if (held.matchedCount !== 1 || await m.collection('_meta').findOne({ _id: 'state', ready: true }, { session: s })) throw new Error('another copy took over, will retry');
    await fn(s);
  }, TXN));
}
async function migrate(m, owner) {
  const { src, done } = openSource();
  try {
    const names = userTables(src);
    const count = (t) => names.includes(t) ? src.prepare(`SELECT COUNT(*) c FROM ${qi(t)}`).get().c : 0;
    if (!count('users') || !count('businesses')) throw new Error('the Turso database has no users or shops, refusing to go live with an empty copy');
    const report = {}, whole = crypto.createHash('sha256');
    for (const t of names) {
      const { pk } = describe(src, t);
      const rows = src.prepare(pk ? `SELECT * FROM ${qi(t)} ORDER BY ${qi(pk)}` : `SELECT rowid AS _ll_rowid, * FROM ${qi(t)} ORDER BY rowid`).all();
      const expected = new Map(), col = m.collection(t);
      let batch = [], photos = new Map();
      const flush = async () => { await savePhotos(m, photos); photos = new Map(); if (batch.length) await fenced(m, owner, (session) => col.bulkWrite(batch, { session })); batch = []; };
      for (const raw of rows) {
        const { _ll_rowid, ...row } = raw; delete row._metadata;
        const _id = pk ? row[pk] : _ll_rowid;
        if (_id == null || expected.has(_id)) throw new Error(`${t}: a row has no usable id`);
        expected.set(_id, crypto.createHash('sha256').update(canonical(row)).digest('hex'));
        const doc = {};
        for (const [k, v] of Object.entries(row)) doc[k] = typeof v === 'string' && v.includes('data:image/') ? extractPhotos(v, photos) : bytes(v) ? new Binary(bytes(v)) : v ?? null;
        batch.push({ replaceOne: { filter: { _id }, replacement: doc, upsert: true } });
        if (batch.length >= 200 || photos.size >= 20) await flush();
      }
      await flush();
      // leftovers of an earlier unfinished attempt (this code cannot run once the copy is live)
      await fenced(m, owner, (session) => col.deleteMany({ _id: { $nin: [...expected.keys()] } }, { session }));

      // read everything back from MongoDB and compare each row with Turso, photos included
      let ok = 0, nPhotos = 0; const cache = new Map();
      for await (const { _id, ...doc } of col.find().sort({ _id: 1 })) {
        for (const [k, v] of Object.entries(doc)) if (typeof v === 'string' && v.includes('/api/photo/')) {
          for (const [, id] of v.matchAll(PHOTO_REF)) if (!cache.has(id)) { if (cache.size > 40) cache.clear(); const p = await photo(id); if (p) { cache.set(id, `data:${p.mime};base64,${p.data.toString('base64')}`); } }
          doc[k] = v.replace(PHOTO_REF, (ref, id) => { if (!cache.has(id)) return ref; nPhotos++; return cache.get(id); });
        }
        const h = crypto.createHash('sha256').update(canonical(doc)).digest('hex');
        if (expected.get(_id) !== h) throw new Error(`check failed: ${t} row ${_id} differs from Turso`);
        whole.update(t + '\0' + _id + '\0' + h); ok++;
      }
      if (ok !== rows.length) throw new Error(`check failed: ${t} has ${ok} of ${rows.length} rows`);
      report[t] = { rows: ok, photos: nPhotos };
    }
    await m.collection('_changes').createIndex({ at: 1 }, { expireAfterSeconds: KEEP_CHANGES_S });
    await m.collection('ux_events').createIndex({ created_at: 1 });
    const maxUx = names.includes('ux_events') ? src.prepare('SELECT MAX(id) n FROM ux_events').get().n || 0 : 0;
    await m.collection('_meta').updateOne({ _id: 'ux_events_id' }, { $set: { n: maxUx } }, { upsert: true });
    await m.collection('_meta').replaceOne({ _id: 'migration' }, { state: 'done', at: new Date(), tables: report, checksum: whole.digest('hex') }, { upsert: true });
    // last step: open the app
    await fenced(m, owner, (session) => m.collection('_meta').replaceOne({ _id: 'state' }, { ready: true, seq: 0 }, { upsert: true, session }));
    console.log('✅ Turso → MongoDB copy verified:', JSON.stringify(report));
  } finally { try { src.close(); } catch (e) {} done(); }
}

/* ---------------- health ---------------- */
export async function storeHealth() {
  let error = null;
  try { await refresh(); } catch (e) { error = e.code === 'SETUP' ? 'waiting for the copy from Turso' : 'database unreachable'; }
  let migration = null;
  try { migration = await (await mongo()).collection('_meta').findOne({ _id: 'migration' }, { projection: { _id: 0 } }); } catch (e) {}
  const n = (sql) => db.prepare(sql).get().c;
  return { ok: !error, persistent: true, storage: 'mongodb', error, migration,
    ...(error ? {} : { businesses: n('SELECT COUNT(*) c FROM businesses'), self_registered: n("SELECT COUNT(*) c FROM businesses WHERE source='self'") }) };
}

// End-to-end test of the MongoDB store. Needs a throwaway MongoDB replica set:
//   TEST_MONGODB_URI="mongodb://127.0.0.1:27099/?directConnection=true" node tests/mongo-store.test.mjs
// Builds a Turso-like source file, copies it, then runs two servers at once on the same database.
import { spawn, execFileSync } from 'child_process';
import fs from 'fs'; import os from 'os'; import path from 'path'; import crypto from 'crypto'; import assert from 'assert';
import Database from 'libsql'; import { MongoClient } from 'mongodb';
const URI = process.env.TEST_MONGODB_URI; if (!URI) { console.error('Set TEST_MONGODB_URI'); process.exit(1); }
if (/mongodb\.net/.test(URI)) { console.error('Refusing to run against Atlas'); process.exit(1); }
const ROOT = path.resolve(import.meta.dirname, '..'), DB = 'll_test_' + Date.now(), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lltest-'));
const FILE = path.join(dir, 'source.db'), procs = [];
let pass = 0; const ok = (name, c, extra = '') => { assert(c, name + ' ' + extra); pass++; console.log('  ✓', name); };
const cli = new MongoClient(URI); await cli.connect(); const M = cli.db(DB);
const start = async (port, env = {}) => {
  const e = { ...process.env, PORT: port, JWT_SECRET: 'test', MONGODB_URI: URI, MONGODB_DB: DB, TURSO_DATABASE_URL: 'file:' + FILE, GOOGLE_API_KEY: '', COPY_RETRY_MS: '1000', COPY_FROM_TURSO: '1', ...env };
  const p = spawn('node', ['server.js'], { cwd: ROOT, env: e }); procs.push(p); p.log = '';
  p.stdout.on('data', d => p.log += d); p.stderr.on('data', d => p.log += d);
  for (let i = 0; i < 80; i++) { if (/running on/.test(p.log)) return p; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('server did not start: ' + p.log);
};
const call = async (port, method, url, body, token) => {
  const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j };
};
const jpg = (n) => 'data:image/jpeg;base64,' + crypto.createHash('sha512').update('p' + n).digest('base64') + '';
const b64ok = (u) => { const x = u.split(',')[1]; return 'data:image/jpeg;base64,' + Buffer.from(x, 'base64').toString('base64'); };
const P1 = b64ok(jpg(1)), P2 = b64ok(jpg(2)), P3 = b64ok(jpg(3));
try {
  console.log('source');
  execFileSync('node', ['src/db.js', '--seed'], { cwd: ROOT, env: { ...process.env, DATABASE_FILE: FILE, MONGODB_URI: '', TURSO_DATABASE_URL: '', LIBSQL_URL: '' } });
  execFileSync('node', ['src/db.js'], { cwd: ROOT, env: { ...process.env, DATABASE_FILE: FILE, MONGODB_URI: '', TURSO_DATABASE_URL: '', LIBSQL_URL: '' } }); // second start: the old app's own housekeeping
  const src = new Database(FILE);
  src.prepare("UPDATE businesses SET cover_url=?, reg_details=?, source='self' WHERE id=5").run(P1, JSON.stringify({ inside_photo: P2, local_body: 'കുന്ദമംഗലം' }));
  src.prepare("INSERT INTO businesses(id,name,cover_url,rating) VALUES (900,'Broken photo','data:image/jpeg;base64,abc',4.25)").run();
  src.prepare("INSERT INTO ux_events(id,name,session,created_at) VALUES (41,'app_open','s1',datetime('now'))").run();
  src.exec("CREATE TABLE old_extra(a TEXT, b REAL, c BLOB); INSERT INTO old_extra VALUES('x',1.5,x'00ff10'),('y',NULL,NULL); DELETE FROM products WHERE id=3; ALTER TABLE users ADD COLUMN added_later TEXT; UPDATE users SET added_later='keep me' WHERE id=2;");
  const T = src.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);

  console.log('view-only while the source is unavailable');
  let a = await start(4101, { TURSO_DATABASE_URL: 'file:' + dir + '/missing.db' });
let r = await call(4101, 'GET', '/api/businesses'); ok('original shops can be browsed', r.status === 200 && r.body.length === 29);
  for (const u of ['/api/bootstrap', '/api/businesses/1', '/api/products?deal=1', '/api/search?q=biri', '/api/settings']) assert.equal((await call(4101, 'GET', u)).status, 200, u);
  for (const [m, u, b] of [['POST', '/api/auth/login', { identifier: 'admin@locallink.app', password: 'password' }], ['POST', '/api/auth/register', { name: 'x' }], ['POST', '/api/partner/register', {}], ['POST', '/api/orders', {}], ['GET', '/api/admin/overview'], ['GET', '/api/orders'], ['DELETE', '/api/admin/news/1']])
    assert.equal((await call(4101, m, u, b)).status, 503, u);
  ok('sign-in, orders, registration and admin are paused', true);
  r = await fetch('http://127.0.0.1:4101/'); ok('app page still opens', r.status === 200 && (await r.text()).includes('<html'));
  ok('health reports waiting', (await call(4101, 'GET', '/api/health')).body.migration.state === 'waiting');
  ok('nothing was written to MongoDB', await M.collection('businesses').countDocuments() === 0 && await M.collection('users').countDocuments() === 0);
  a.kill();

  console.log('copy, with two servers starting together');
  await Promise.all([start(4101), start(4102)]);
  await Promise.all([1, 2, 3, 4].map(i => call(i % 2 ? 4101 : 4102, 'GET', '/api/bootstrap')));
  let h; for (let i = 0; i < 40; i++) { h = (await call(4101, 'GET', '/api/health')).body; if (h.ok) break; await new Promise(r => setTimeout(r, 500)); }
  ok('copy finished', h.ok && h.migration.state === 'done', JSON.stringify(h));
  for (const t of T) { const n = src.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c; assert.equal(h.migration.tables[t].rows, n, t); assert.equal(await M.collection(t).countDocuments(), n, t); }
  ok(`all ${T.length} tables have every row (including a table the app does not know)`, true);
  const inline = async (v) => { let o = v; for (const [u, id] of String(v).matchAll(/\/api\/photo\/([0-9a-f]{64})/g)) { const p = await M.collection('_photos').findOne({ _id: id }); o = o.replace(u, `data:${p.mime};base64,` + Buffer.from(p.data.buffer).toString('base64')); } return o; };
  let cells = 0;
  for (const t of T.filter(t => t !== 'old_extra')) { const pk = t === 'settings' ? 'key' : 'id';
    for (const row of src.prepare(`SELECT * FROM "${t}"`).all()) { const d = await M.collection(t).findOne({ _id: row[pk] });
      for (const [k, v] of Object.entries(row)) { if (k === '_metadata') continue; const got = typeof d[k] === 'string' ? await inline(d[k]) : d[k]; assert.deepStrictEqual(got, v, `${t}.${k} #${row[pk]}`); cells++; } } }
  ok(`independent check: ${cells} values identical`, true);
  const extra = await M.collection('old_extra').find().sort({ _id: 1 }).toArray(); ok('binary value kept', Buffer.from(extra[0].c.buffer).toString('hex') === '00ff10');

  console.log('same answers as the old database');
  const FILE2 = path.join(dir, 'old.db'); src.exec(`VACUUM INTO '${FILE2}'`);
  await start(4103, { MONGODB_URI: '', TURSO_DATABASE_URL: '', DATABASE_FILE: FILE2 });
  const A = (await call(4101, 'POST', '/api/auth/login', { identifier: 'admin@locallink.app', password: 'password' })).body.token;
  const tok = async (id) => (await call(4101, 'POST', '/api/auth/login', { identifier: id, password: 'password' })).body.token;
  const C = await tok('customer@locallink.app'), PT = await tok('partner@locallink.app'); ok('existing logins work', A && C && PT);
  const urls = [['/api/bootstrap'], ['/api/businesses'], ['/api/businesses?category=shopping&q=a'], ['/api/businesses?featured=1'], ['/api/products?deal=1'], ['/api/search?q=biri'], ['/api/services'], ['/api/workers'], ['/api/drivers'], ['/api/offers'], ['/api/news'], ['/api/events'], ['/api/local-info'], ['/api/settings'],
    ['/api/businesses/1'], ['/api/orders', C], ['/api/notifications', C], ['/api/saved', C], ['/api/partner/overview', PT], ['/api/partner/analytics', PT], ['/api/partner/forecast', PT], ['/api/partner/leads', PT], ['/api/partner/chats', PT], ['/api/partner/orders', PT], ['/api/partner/products', PT],
    ['/api/admin/overview', A], ['/api/admin/areas', A], ['/api/admin/options', A], ['/api/admin/funnel', A], ['/api/admin/notifications', A], ['/api/admin/search?q=ra', A], ['/api/admin/partner-applications?status=all', A], ['/api/admin/table/businesses', A], ['/api/admin/table/leads', A], ['/api/admin/table/users', A], ['/api/admin/table/advertisements', A]];
  for (const [u, t] of urls) { const [x, y] = await Promise.all([call(4101, 'GET', u, null, t), call(4103, 'GET', u, null, t)]);
    const norm = async (b) => JSON.parse(await inline(JSON.stringify(b, (k, v) => k === '_metadata' ? undefined : v))); assert.equal(x.status, 200, u); assert.deepStrictEqual(await norm(x.body), await norm(y.body), u); }
  ok(`${urls.length} screens' data identical to the old app`, true);

  console.log('photos');
  const biz = (await call(4102, 'GET', '/api/businesses/5')).body; r = await fetch('http://127.0.0.1:4102' + biz.cover_url);
  ok('photo served byte for byte', 'data:image/jpeg;base64,' + Buffer.from(await r.arrayBuffer()).toString('base64') === P1 && /immutable/.test(r.headers.get('cache-control')));

  console.log('two servers writing at the same time');
  const before = src.prepare('SELECT MAX(id) m FROM users').get().m;
  const regs = await Promise.all([...Array(24)].map((_, i) => call(4101 + i % 2, 'POST', '/api/auth/register', { name: 'User ' + i, email: `u${i}@t.in`, phone: '90000' + (10000 + i), password: 'secret1' })));
  ok('24 sign-ups accepted', regs.every(x => x.status === 200), JSON.stringify(regs.find(x => x.status !== 200)));
  const ids = regs.map(x => x.body.user.id); ok('no id given out twice', new Set(ids).size === 24 && Math.min(...ids) === before + 1);
  for (let i = 0; i < 24; i++) assert.equal((await M.collection('users').findOne({ _id: ids[i] })).email, `u${i}@t.in`); ok('all 24 stored as sent', true);
  const dup = await Promise.all([0, 1, 2, 3].map(i => call(4101 + i % 2, 'POST', '/api/auth/register', { name: 'Dup', email: 'dup@t.in', phone: '9111111111', password: 'secret1' })));
  ok('same phone cannot register twice', dup.filter(x => x.status === 200).length === 1 && dup.filter(x => x.status === 409).length === 3);
  const orders = await Promise.all([...Array(10)].map((_, i) => call(4101 + i % 2, 'POST', '/api/orders', { business_id: 1, total: 100 + i, item_summary: 'x' }, C)));
  ok('10 orders at once, all different', new Set(orders.map(o => o.body.id)).size === 10);

  console.log('partner flow across servers');
  const opt = (await call(4101, 'GET', '/api/geo/local-bodies?district=Kozhikode')).body, lb = (opt.bodies || opt.local_bodies || opt)[0];
  r = await call(4101, 'POST', '/api/partner/register', { partner_type: 'goods', business_name: 'Mongo Test Shop', shop_category: 'Pet Supplies', name: 'Asha', phone: '9876543210', same_number: true, pin: '4821', pin_confirm: '4821', district: 'Kozhikode', local_body_id: lb.id, front_photo: P3, inside_photo: P2, agree: true });
  ok('partner registers with photos', r.status === 200, JSON.stringify(r)); const bid = r.body.business_id, PN = r.body.token;
  const raw = await M.collection('businesses').findOne({ _id: bid }); ok('photos stored outside the row', !JSON.stringify(raw).includes('base64') && (await inline(raw.cover_url)) === P3 && JSON.parse(await inline(raw.reg_details)).inside_photo === P2);
  ok('admin on the other server sees it at once', (await call(4102, 'GET', '/api/admin/partner-applications', null, A)).body.rows.some(x => x.id === bid));
  ok('approve', (await call(4102, 'POST', `/api/admin/partner-applications/${bid}/decision`, { status: 'approved' }, A)).status === 200);
  ok('customer on the first server sees it live', (await call(4101, 'GET', '/api/businesses')).body.some(x => x.id === bid));
  ok('PIN sign-in on the other server', (await call(4102, 'POST', '/api/auth/login', { identifier: '9876543210', password: '4821' })).status === 200);
  r = await call(4102, 'POST', '/api/partner/products', { business_id: bid, name: 'Cat food', price: 99.5, image_url: P1 }, PN); const pid = r.body.id;
  await call(4101, 'PATCH', `/api/partner/products/${pid}`, { price: 88 }, PN); ok('edit is visible on the other server', (await call(4102, 'GET', `/api/products/${pid}`)).body.price === 88);
  ok('keeping the same photo while editing works', (await call(4101, 'PATCH', `/api/partner/businesses/${bid}`, { cover_url: raw.cover_url, landmark: 'Near temple' }, PN)).status === 200);
  await call(4101, 'DELETE', `/api/partner/products/${pid}`, null, PN); ok('delete is visible on the other server', (await call(4102, 'GET', `/api/products/${pid}`)).status === 404 && !(await M.collection('products').findOne({ _id: pid })));
  await call(4101, 'PUT', '/api/admin/settings', { city: 'Kerala' }, A); ok('settings saved', (await call(4102, 'GET', '/api/settings')).body.city === 'Kerala' && (await M.collection('settings').findOne({ _id: 'city' })).value === 'Kerala');
  await call(4101, 'POST', '/api/partner/chats/3', { business_id: 1, body: 'hello' }, PT); await call(4102, 'GET', '/api/chat/1', null, C);
  ok('chat read marks are saved', await M.collection('chat_messages').countDocuments({ business_id: 1, user_id: 3, sender: 'partner', read_by_user: 0 }) === 0);
  await call(4101, 'POST', '/api/track', { name: 'app_open', session: 's2' }); ok('usage events continue after the old ids', !!(await M.collection('ux_events').findOne({ _id: 42, session: 's2' })));

  console.log('failures');
  const users = await M.collection('users').countDocuments();
  await M.collection('_meta').updateOne({ _id: 'lock' }, { $set: { owner: 'crashed', until: new Date(Date.now() + 4000) } });
  const t0 = Date.now(); r = await call(4101, 'POST', '/api/saved', { entity_type: 'business', entity_id: 7 }, C); ok('a crashed server frees the lock by itself', r.status === 200 && Date.now() - t0 > 2500);
  await cli.db('admin').command({ configureFailPoint: 'failCommand', mode: 'alwaysOn', data: { failCommands: ['commitTransaction', 'bulkWrite', 'update'], errorCode: 8000 } }).then(() => true, () => false).then(async (can) => {
    if (!can) return console.log('  – fail points not enabled on this server, skipped');
    r = await call(4101, 'POST', '/api/auth/register', { name: 'Ghost', email: 'ghost@t.in', phone: '9222222222', password: 'secret1' });
    await cli.db('admin').command({ configureFailPoint: 'failCommand', mode: 'off' });
    ok('a failed save is reported as failed', r.status === 503, JSON.stringify(r));
    ok('and leaves nothing behind', await M.collection('users').countDocuments() === users && (await call(4101, 'GET', '/api/admin/search?q=ghost', null, A)).body.users.length === 0);
    await new Promise(r => setTimeout(r, 300));
    ok('and works on retry', (await call(4102, 'POST', '/api/auth/register', { name: 'Ghost', email: 'ghost@t.in', phone: '9222222222', password: 'secret1' })).status === 200);
  });

  console.log('restart, without Turso');
  procs.forEach(p => p.kill()); await new Promise(r => setTimeout(r, 500));
  const live = await M.collection('businesses').countDocuments();
  await start(4104, { TURSO_DATABASE_URL: '' });
  r = await call(4104, 'GET', '/api/health'); ok('all data still there after a restart', r.body.ok && r.body.businesses === live);
  src.prepare("UPDATE businesses SET name='CHANGED IN TURSO' WHERE id=1").run(); await start(4105); await call(4105, 'GET', '/api/bootstrap');
  ok('the copy never runs twice', (await call(4105, 'GET', '/api/businesses/1')).body.name === 'Paragon Restaurant');
  console.log(`\nAll ${pass} checks passed`);
} catch (e) { console.error('\nFAILED:', e.message, '\n', procs.map(p => p.log.slice(-1500)).join('\n---\n')); process.exitCode = 1; }
finally { procs.forEach(p => p.kill()); await M.dropDatabase().catch(() => {}); await cli.close(); fs.rmSync(dir, { recursive: true, force: true }); }

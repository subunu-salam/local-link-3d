// End-to-end test of starting on MongoDB without Turso (the default). Needs a throwaway replica set:
//   TEST_MONGODB_URI="mongodb://127.0.0.1:27099/?directConnection=true" node tests/mongo-fresh.test.mjs
import { spawn } from 'child_process';
import path from 'path'; import crypto from 'crypto'; import assert from 'assert'; import jwt from 'jsonwebtoken'; import { MongoClient } from 'mongodb';
const URI = process.env.TEST_MONGODB_URI; if (!URI) { console.error('Set TEST_MONGODB_URI'); process.exit(1); }
if (/mongodb\.net/.test(URI)) { console.error('Refusing to run against Atlas'); process.exit(1); }
const ROOT = path.resolve(import.meta.dirname, '..'), DB = 'll_fresh_' + Date.now(), procs = [], PW = 'kerala-shop-29', CODE = 'test-code';
let pass = 0; const ok = (n, c, x = '') => { assert(c, n + ' ' + x); pass++; console.log('  ✓', n); };
const cli = new MongoClient(URI); await cli.connect(); const M = cli.db(DB);
const start = async (port, env = {}) => {
  const p = spawn('node', ['server.js'], { cwd: ROOT, env: { ...process.env, PORT: port, JWT_SECRET: 'test', MONGODB_URI: URI, MONGODB_DB: DB, TURSO_DATABASE_URL: 'file:/nowhere/blocked.db', GOOGLE_API_KEY: '', ADMIN_PASSWORD: '', ADMIN_SETUP_SHA256: crypto.createHash('sha256').update('test-code').digest('hex'), COPY_RETRY_MS: '600000', ...env } });
  procs.push(p); p.log = ''; p.stdout.on('data', d => p.log += d); p.stderr.on('data', d => p.log += d);
  for (let i = 0; i < 80; i++) { if (/running on/.test(p.log)) return p; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('server did not start: ' + p.log);
};
const call = async (port, method, url, body, token) => {
  const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j, mode: r.headers.get('x-local-link-mode') };
};
const login = (port, identifier, password) => call(port, 'POST', '/api/auth/login', { identifier, password });
try {
  // exactly like production today: the previous version has been waiting for Turso
  let a = await start(4201, { COPY_FROM_TURSO: '1' }); let r = await call(4201, 'GET', '/api/businesses'); assert.equal(r.mode, 'view-only');
  assert.equal((await call(4201, 'GET', '/api/health')).body.migration.state, 'waiting'); a.kill();
  await M.collection('users').insertOne({ _id: 77, id: 77, name: 'half-copied' });

  await Promise.all([start(4202), start(4203)]);
  const rs = await Promise.all([1, 2, 3, 4, 5, 6].map(i => call(4202 + i % 2, 'GET', '/api/businesses')));
  ok('two servers start together and show the 29 shops', rs.every(x => x.status === 200 && x.mode === null && x.body.length === 29), JSON.stringify(rs.map(x => [x.status, x.mode])));
  let h = (await call(4202, 'GET', '/api/health')).body; ok('health is ok and says fresh', h.ok && h.migration.state === 'fresh');
  const us = await M.collection('users').find().toArray(); ok('the administrator is the only account', us.length === 1 && us[0].role === 'super_admin' && us[0]._id === 1000001);
  for (const t of ['orders', 'leads', 'chat_messages', 'notifications', 'enquiries']) assert.equal(await M.collection(t).countDocuments(), 0, t);

  for (const [i, p] of [['admin@locallink.app', 'password'], ['admin@locallink.app', ''], ['admin@locallink.app', undefined], ['partner@locallink.app', 'password'], ['customer@locallink.app', 'password']]) assert.equal((await login(4202, i, p)).status, 401, i);
  ok('old public demo logins are refused', true);
  for (const id of [1, 2, 3, 4, 77]) assert.equal((await call(4202, 'GET', '/api/admin/overview', null, jwt.sign({ id, role: 'super_admin' }, 'test'))).status, 401);
  ok('sign-ins saved from the old site are refused', true);
  const setup = (port, code, password) => call(port, 'POST', '/api/auth/admin-setup', { code, password });
  for (const c of ['', undefined, 'wrong']) assert.equal((await setup(4202, c, PW)).status, 403);
  for (const p of ['short', 'password1', 'LocalLink2026']) assert.equal((await setup(4202, CODE, p)).status, 400, p);
  ok('setup needs the private code and a sensible password', true);
  const two = await Promise.all([setup(4202, CODE, PW), setup(4203, CODE, 'someone-elses-choice')]); ok('the setup code works exactly once', two.filter(x => x.status === 200).length === 1 && two.filter(x => x.status === 410).length === 1, JSON.stringify(two));
  const PW1 = two[0].status === 200 ? PW : 'someone-elses-choice';
  r = await login(4203, 'admin@locallink.app', PW1); const A = r.body.token; ok('admin signs in with the chosen password', r.status === 200 && r.body.user.password_hash === undefined);
  for (const u of ['overview', 'areas', 'options', 'funnel', 'notifications', 'inbox', 'search?q=ra', 'partner-applications?status=all', 'table/businesses', 'table/leads', 'table/users', 'table/products', 'table/advertisements', 'businesses/1/full']) assert.equal((await call(4202, 'GET', '/api/admin/' + u, null, A)).status, 200, u);
  ok('every admin screen loads', true);

  const opt = (await call(4202, 'GET', '/api/geo/local-bodies?district=Kozhikode')).body, lb = (opt.bodies || opt.local_bodies || opt)[0];
  const reg = { partner_type: 'goods', business_name: 'Fresh Test Shop', shop_category: 'Pet Supplies', name: 'Asha', phone: '9876543210', same_number: true, pin: '4821', pin_confirm: '4821', district: 'Kozhikode', local_body_id: lb.id, agree: true };
  r = await call(4202, 'POST', '/api/partner/register', reg); ok('a shop registers', r.status === 200, JSON.stringify(r.body));
  const bid = r.body.business_id, PT = r.body.token; ok('its id is clear of the old ids', bid === 1000001 && r.body.user.id === 1000002, bid + '/' + r.body.user.id);
  ok('not public before approval', !(await call(4203, 'GET', '/api/businesses')).body.some(b => b.id === bid));
  const v = async (port) => (await call(port, 'GET', '/api/admin/pulse', null, A)).body.v, v0 = await v(4202);
  ok('both servers report the same change number', v0 > 0 && v0 === await v(4203) && (await call(4202, 'GET', '/api/admin/pulse')).status === 401);
  const inbox = (await call(4203, 'GET', '/api/admin/inbox', null, A)).body; ok('admin is notified', inbox.unread === 1 && inbox.pending === 1);
  assert.equal((await call(4203, 'POST', `/api/admin/partner-applications/${bid}/decision`, { status: 'approved' }, A)).status, 200);
  ok('it moves when something is saved', await v(4202) > v0);
  ok('approved shop is visible to customers', (await call(4202, 'GET', '/api/businesses')).body.some(b => b.id === bid));
  ok('partner signs in with the PIN', (await login(4203, reg.phone, reg.pin)).status === 200);
  r = await call(4203, 'POST', '/api/partner/products', { business_id: bid, name: 'Test item', price: 50, unit: 'piece' }, PT); ok('partner adds a product', r.status === 200, JSON.stringify(r.body));
  const pid = (await M.collection('products').findOne({ business_id: bid }))._id; assert(pid > 1000000);
  r = await call(4202, 'POST', '/api/auth/register', { name: 'Cust', email: 'c@t.in', phone: '9111111111', password: 'secret1' }); const C = r.body.token; ok('customer signs up', r.status === 200);
  r = await call(4203, 'POST', '/api/orders', { business_id: bid, items: [{ id: pid, product_id: pid, name: 'Test item', price: 50, qty: 2 }], payment_method: 'cod', address: 'x' }, C); ok('customer orders', r.status === 200, JSON.stringify(r.body));
  ok('partner sees the order', (await call(4202, 'GET', '/api/partner/orders', null, PT)).body.length === 1);
  const many = await Promise.all([...Array(12)].map((_, i) => call(4202 + i % 2, 'POST', '/api/auth/register', { name: 'P' + i, email: `p${i}@t.in`, phone: '93000000' + (10 + i), password: 'secret1' })));
  ok('12 sign-ups at once on two servers get different ids', new Set(many.map(x => x.body.user?.id)).size === 12 && many.every(x => x.body.user.id > 1000000));

  procs.forEach(p => p.kill()); await new Promise(r => setTimeout(r, 400));
  await start(4204, { ADMIN_PASSWORD: 'another-long-passphrase' });
  ok('everything is still there after a restart', (await call(4204, 'GET', '/api/businesses')).body.length === 30 && (await login(4204, reg.phone, reg.pin)).status === 200);
  ok('a lost admin password can be replaced from the server settings', (await login(4204, 'admin@locallink.app', PW1)).status === 401 && (await login(4204, 'admin@locallink.app', 'another-long-passphrase')).status === 200);
  await start(4205, { TURSO_DATABASE_URL: '' }); r = await call(4205, 'GET', '/api/businesses'); ok('removing the Turso settings later keeps the site open', r.mode === null && r.body.length === 30);
  ok('and does not open an admin login', (await login(4205, 'admin@locallink.app', '')).status === 401 && (await login(4205, 'admin@locallink.app', 'password')).status === 401);
  ok('Turso was never contacted by the new servers', !procs.slice(2).some(p => /Turso not finished|failed to pull/.test(p.log)));
  console.log(`\nAll ${pass} checks passed`);
} catch (e) { console.error('\nFAILED:', e.message, '\n', procs.map(p => p.log.slice(-1200)).join('\n---\n')); process.exitCode = 1; }
finally { procs.forEach(p => p.kill()); await M.dropDatabase().catch(() => {}); await cli.close(); }

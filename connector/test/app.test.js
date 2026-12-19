'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server');
const { openStore } = require('../store');

test('archive indexes incoming/outgoing text, accents, updates and revocations without duplicates', () => {
  const store = openStore(':memory:');
  store.chat({ id: { _serialized: 'group@g.us' }, name: '<script>Grupo</script>', isGroup: true });
  const message = { id: { _serialized: 'one' }, from: 'group@g.us', author: 'person', timestamp: 100,
    body: 'El presupuesto de reparación', type: 'chat' };
  store.messages([message, message]);
  assert.equal(store.stats().messages, 1);
  assert.equal(store.search('reparacion')[0].body, message.body);
  assert.equal(store.search('" OR *').length, 0);
  store.edit('one', 'Entrega mañana');
  assert.equal(store.search('presupuesto').length, 0);
  assert.equal(store.search('entrega').length, 1);
  store.messages([{ ...message, id: { _serialized: 'two' }, fromMe: true, to: 'group@g.us', timestamp: 101 }]);
  assert.equal(store.context('group@g.us', 100).length, 2);
  store.revoke('one');
  store.messages([{ ...message, body: 'Entrega mañana' }]);
  assert.equal(store.search('entrega').length, 0, 'old history cannot resurrect revoked text');
  store.close();
});

test('dashboard guards QR/search/actions, validates origin, and supports session login/logout', async t => {
  const store = openStore(':memory:');
  let starts = 0;
  let sends = 0;
  const outbound = {send:async()=>{sends++;return {status:'submitted'};},prepare:async()=>({status:'prepared'}),get:()=>({status:'prepared'})};
  let renewals = 0;
  const connection = { state: { status: 'idle' }, busy: false, snapshot: () => ({ status: 'qr', qr: 'private-qr' }), start: async () => { starts++; } };
  connection.requestQr = async () => { renewals++; };
  const app = createApp({ connection, store, outbound, key: 'test-only', host: '127.0.0.1', port: 5056 });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); store.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Host: '127.0.0.1:5056', Origin: 'http://127.0.0.1:5056', 'X-SOS-Request': '1', 'Content-Type': 'application/json' };
  const request = (url, opts = {}) => new Promise((resolve, reject) => {
    const req = require('node:http').request(base + url, { ...opts, headers: { ...headers, ...opts.headers } }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve(new Response(body, { status: res.statusCode, headers: res.headers })));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
  assert.equal((await request('/api/status')).status, 401);
  assert.equal((await request('/api/health')).status, 401);
  assert.equal((await request('/api/outbound/send',{method:'POST',body:'{}'})).status,401);
  assert.equal(sends,0);
  assert.equal((await request('/api/qr', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await request('/api/search?q=test')).status, 401);
  assert.equal((await request('/', { headers: { Host: 'evil.test' } })).status, 403);
  assert.equal((await request('/api/login', { method: 'POST', body: '{"key":"test-only"}', headers: { Origin: 'http://evil.test' } })).status, 403);
  assert.equal((await request('/api/login', { method: 'POST', body: '{"key":"wrong"}' })).status, 401);
  const login = await request('/api/login', { method: 'POST', body: '{"key":"test-only"}' });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly/);
  const authed = (url, opts = {}) => request(url, { ...opts, headers: { Cookie: cookie, ...opts.headers } });
  const health = await (await authed('/api/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.status, 'idle');
  assert.ok(health.memory.heapUsed > 0);
  assert.deepEqual(health.authCache, {sessions:1,temporarySessions:0,attempts:0});
  let reviews=0;
  outbound.review=()=>{reviews++;return {status:'unknown'};};
  assert.equal((await request('/api/outbound/review',{method:'POST',body:'{}'})).status,401);
  assert.equal((await authed('/api/outbound/review',{method:'POST',body:'{}',headers:{Origin:'http://evil.test'}})).status,403);
  assert.equal(reviews,0);
  assert.equal((await authed('/api/outbound/send',{method:'POST',body:'{}',headers:{Origin:'http://evil.test'}})).status,403);
  assert.equal(sends,0);
  assert.equal((await authed('/api/outbound/prepare',{method:'POST',body:'{}'})).status,200);
  assert.equal(sends,0);
  assert.equal((await authed('/api/outbound/send',{method:'POST',body:'{}'})).status,200);
  assert.equal(sends,1);
  assert.equal((await (await authed('/api/status')).json()).qr, 'private-qr');
  assert.equal((await authed('/api/connect', { method: 'POST', body: '{}' })).status, 202);
  assert.equal(starts, 1);
  assert.equal((await authed('/api/qr', { method: 'POST', body: '{}' })).status, 202);
  assert.equal(renewals, 1);
  assert.equal((await authed('/api/qr', { method: 'POST', body: '{}', headers: { Origin: 'http://evil.test' } })).status, 403);
  connection.state.status = 'connected';
  assert.equal((await authed('/api/qr', { method: 'POST', body: '{}' })).status, 409);
  assert.equal(renewals, 1);
  await authed('/api/connect', { method: 'POST', body: '{}' });
  assert.equal(starts, 1, 'connect must not reset an active session');
  assert.equal((await authed('/api/search?q=a')).status, 400);
  let lastCookie;
  for (let i = 0; i < 102; i++) {
    const internal = await request('/api/login', { method:'POST', body:JSON.stringify({key:'test-only',temporary:true}) });
    const cookieHeader = internal.headers.get('set-cookie');
    assert.match(cookieHeader, /Max-Age=900/);
    lastCookie = cookieHeader.split(';')[0];
  }
  const pools = (await (await authed('/api/health')).json()).authCache;
  assert.deepEqual(pools, {sessions:1,temporarySessions:100,attempts:0});
  const expires = Date.now() + 901000;
  const dateNow = t.mock.method(Date,'now',()=>expires);
  try {
    assert.equal((await request('/api/status',{headers:{Cookie:lastCookie}})).status,401);
    assert.equal((await authed('/api/status')).status,200);
  } finally { dateNow.mock.restore(); }
  await authed('/api/logout', { method: 'POST', body: '{}' });
  assert.equal((await authed('/api/status')).status, 401);
});

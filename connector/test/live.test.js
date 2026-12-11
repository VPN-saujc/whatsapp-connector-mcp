'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { refresh } = require('../live');
function fixture() {
  const saved = [];
  const chat = { id: { _serialized: '123@lid' }, timestamp: 1000,
    fetchMessages: async () => [{ timestamp: 999 }] };
  const c = { generation: 1, state: { status: 'connected' },
    store: { chat() {}, messages(rows) { saved.push(...rows); }, synced() {} },
    client: { getState: async () => 'CONNECTED', getChats: async () => [chat] } };
  return { c, chat, saved };
}
test('freshness requires browser read and stores fetched messages', async () => {
  const { c, saved } = fixture();
  const result = await refresh(c, { chatIds: ['123@lid', '456@c.us'] });
  assert.equal(result.live, true); assert.equal(saved.length, 1);
  assert.ok(result.verifiedAt); assert.equal(c.refreshBusy, false);
});
test('offline and missing chat never yield live evidence', async () => {
  const { c } = fixture(); c.client.getState = async () => 'DISCONNECTED';
  await assert.rejects(refresh(c, { since: 0 }), /not_connected/);
  c.client.getState = async () => 'CONNECTED';
  await assert.rejects(refresh(c, { chatIds: ['999@lid'] }), /live_chat_missing/);
  assert.equal(c.state.lastVerifiedAt, undefined);
});
test('partial fetch or connection change fails closed', async () => {
  const { c, chat } = fixture();
  chat.fetchMessages = async () => { throw new Error('browser_failure'); };
  await assert.rejects(refresh(c, { since: 0 }), /browser_failure/);
  chat.fetchMessages = async () => { c.generation++; return []; };
  await assert.rejects(refresh(c, { since: 0 }), /refresh_interrupted/);
  assert.equal(c.state.lastVerifiedAt, undefined);
});
test('inbox filters by real time and reports capped history', async () => {
  const { c, chat } = fixture();
  assert.equal((await refresh(c, { since: 1001 })).chats, 0);
  chat.fetchMessages = async () => Array.from({ length: 100 }, () => ({ timestamp: 999 }));
  assert.deepEqual((await refresh(c, { since: 900 })).limitedChats, ['123@lid']);
});
test('concurrent requests cannot claim a refresh that did not run', async () => {
  const { c } = fixture(); c.refreshBusy = true;
  await assert.rejects(refresh(c, { since: 0 }), /refresh_busy/);
});

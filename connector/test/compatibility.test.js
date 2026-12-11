'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { installIdCompatibility } = require('../compatibility');
test('destroy closes Puppeteer 25 browser without isConnected and preserves auth', async () => {
  const { CompatibleClient } = require('../compatibility');
  let closes = 0, destroys = 0;
  const client = { pupBrowser: { connected: true, close: async () => { closes++; } },
    authStrategy: { destroy: async () => { destroys++; }, logout: () => assert.fail('must not log out') } };
  await CompatibleClient.prototype.destroy.call(client);
  assert.equal(closes, 1); assert.equal(destroys, 1);
});
test('July WA IDs normalize before IndexedDB lookups and after model serialization', async () => {
  const api = {
    getChatModel: async chat => {
      assert.equal(chat.lastReceivedKey._serialized, 'false_123@lid_ABC');
      assert.equal(chat.id._serialized, '123@lid');
      return { id: { $1: '123@lid' } };
    },
    getMessageModel: () => ({ id: { $1: 'false_123@lid_ABC' }, from: { $1: '123@lid' },
      to: { _serialized: 'existing@lid', $1: 'ignored' } })
  };
  const context = vm.createContext({ window: { WWebJS: api } });
  vm.runInContext(`(${installIdCompatibility.toString()})()`, context);
  const chat = await api.getChatModel({ id: { $1: '123@lid' }, lastReceivedKey: { $1: 'false_123@lid_ABC' } });
  assert.equal(chat.id._serialized, '123@lid');
  const message = api.getMessageModel({ id: { $1: 'false_123@lid_ABC' } });
  assert.equal(message.id._serialized, 'false_123@lid_ABC');
  assert.equal(message.from._serialized, '123@lid');
  assert.equal(message.to._serialized, 'existing@lid');
  const wrapped = api.getMessageModel;
  vm.runInContext(`(${installIdCompatibility.toString()})()`, context);
  assert.equal(api.getMessageModel, wrapped);
});

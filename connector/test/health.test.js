'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { probe } = require('../health');

test('health checks actual browser state instead of cached connection status', async () => {
  assert.equal((await probe({state:{status:'connected'},client:{getState:async()=> 'CONNECTED'}})).ok,true);
  assert.equal((await probe({state:{status:'connected'},client:{getState:async()=> 'TIMEOUT'}})).ok,false);
});
test('hung and rejected browser checks fail within a deadline', async () => {
  assert.deepEqual(await probe({state:{status:'connected'},client:{getState:()=>new Promise(()=>{})}},20),
    {ok:false,status:'connected',browserResponsive:false});
  assert.equal((await probe({state:{status:'connected'},client:{getState:async()=>{throw Error('private');}}})).ok,false);
});
test('pairing and idle never trigger recovery; starting is unhealthy until grace period', async () => {
  for(const status of ['qr','logged_out','auth_failure','idle'])
    assert.equal((await probe({state:{status}})).ok,true);
  assert.equal((await probe({state:{status:'starting'}})).ok,false);
});

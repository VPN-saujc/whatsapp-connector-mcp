'use strict';
// Local operator action. Models cannot choose state directories or change policy.
const fs = require('node:fs');
const path = require('node:path');
const {readPolicy, writePolicy} = require('../connector/send-policy');
const [state, account, mode] = process.argv.slice(2);
if (!state || !path.isAbsolute(state) || !/^[a-z][a-z0-9]{2,15}$/.test(account || '') || !['enable','disable'].includes(mode)) {
  throw new Error('Usage: node scripts/set-send-policy.js ABSOLUTE_STATE_DIR personal|work enable|disable');
}
const dir = path.join(state,'permissions');
fs.mkdirSync(dir,{recursive:true,mode:0o700});
const current = readPolicy(account,dir);
const result = writePolicy(account, mode === 'enable', current.revision, dir);
console.log(JSON.stringify({account,enabled:result.enabled}));

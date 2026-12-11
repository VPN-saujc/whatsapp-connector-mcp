'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const DIRECTORY = '/var/lib/sos-permissions';
function filename(tenant, directory) {
  if (!/^[a-z][a-z0-9]{2,15}$/.test(tenant)) throw new Error('invalid_tenant');
  return path.join(directory, tenant + '.json');
}
function readPolicy(tenant, directory = DIRECTORY) {
  let fd;
  try {
    fd = fs.openSync(filename(tenant,directory),fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 512 || (stat.mode & 0o022)) throw new Error('invalid_policy');
    const policy = JSON.parse(fs.readFileSync(fd,'utf8'));
    if (typeof policy.enabled !== 'boolean' || !/^[a-f0-9-]{36}$/.test(policy.revision)) throw new Error('invalid_policy');
    return {enabled:policy.enabled,revision:policy.revision};
  } catch { return {enabled:false,revision:null}; }
  finally { if(fd !== undefined) fs.closeSync(fd); }
}
function writePolicy(tenant, enabled, expectedRevision, directory = DIRECTORY) {
  if (typeof enabled !== 'boolean') throw new Error('invalid_send_permission');
  const current = readPolicy(tenant,directory);
  if (current.revision !== expectedRevision) throw new Error('permission_changed');
  if (current.enabled === enabled) return current;
  const policy = {enabled,revision:randomUUID()};
  const destination = filename(tenant,directory), temporary = destination + '.' + randomUUID() + '.tmp';
  let fd;
  try {
    fd = fs.openSync(temporary,'wx',0o600);
    fs.writeFileSync(fd,JSON.stringify(policy));fs.fchmodSync(fd,0o644);fs.fsyncSync(fd);fs.closeSync(fd);fd=undefined;
    fs.renameSync(temporary,destination);
    const dirFd=fs.openSync(directory,'r');try{fs.fsyncSync(dirFd);}finally{fs.closeSync(dirFd);}
    return policy;
  } finally { if(fd !== undefined)fs.closeSync(fd);if(fs.existsSync(temporary))fs.unlinkSync(temporary); }
}
module.exports={readPolicy,writePolicy};

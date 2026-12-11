'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { openStore } = require('../store');
const { MediaArchive } = require('../media');
const { createApp } = require('../server');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sos-files-test-'));
  const store = openStore(path.join(root, 'test.sqlite'));
  const remote = new Map(); let downloads = 0;
  const connection = {state:{status:'connected'}, client:{getMessageById: async id => remote.get(id)}};
  const media = new MediaArchive(root, store, connection, {minFreeBytes:0});
  function add(id, mime, data, filename = 'report.txt') {
    store.messages([{id:{_serialized:id},from:'test@c.us',timestamp:123,type:'document',hasMedia:true,body:filename}]);
    remote.set(id, {type:'document',hasMedia:true,_data:{size:data.length},downloadMedia: async()=>{
      downloads++; return {mimetype:mime,filename,data:data.toString('base64')};
    }});
  }
  t.after(()=>{media.close(); store.close(); fs.rmSync(root,{recursive:true,force:true});});
  return {root,store,media,connection,add,downloads:()=>downloads};
}

test('documents download on demand, sanitize names, reject executable/spoofed formats and revoked records', async t=>{
  const f=fixture(t);
  f.add('doc','text/plain',Buffer.from('Invoice 123'), '../report\u0000.txt');
  assert.equal(f.downloads(),0);
  const info=await f.media.prepare('doc');
  assert.equal(info.original_name,'report_.txt');
  assert.equal(info.sha256,crypto.createHash('sha256').update('Invoice 123').digest('hex'));
  await f.media.prepare('doc'); assert.equal(f.downloads(),1);
  assert.equal(f.store.attachments({type:'document'}).length,1);
  f.add('exe','application/octet-stream',Buffer.from('MZtest'));
  f.add('fake','application/pdf',Buffer.from('not PDF'));
  f.add('exe-text','text/plain',Buffer.from('MZtest'));
  for(const id of ['exe','fake','exe-text']) await assert.rejects(f.media.prepare(id), /unsupported/);
  f.store.revoke('doc'); assert.throws(()=>f.media.file('doc'),/missing/);
});

test('document extraction is cached, consulted files renew retention, expired originals keep references and extracted text', async t=>{
  const f=fixture(t);
  f.add('doc','text/csv',Buffer.from('name,amount\nthe user,25\n'));
  await f.media.prepare('doc');
  assert.match((await f.media.document('doc')).text,/the user,25/);
  const filename=f.media.file('doc').filename;
  const now=Date.now()+91*86400000;
  f.store.touchMedia('doc',now);
  assert.equal((await f.media.cleanup({dryRun:false,now})).retired,0);
  // Only this synthetic record uses a simulated future clock; real file dates are untouched.
  assert.equal((await f.media.cleanup({dryRun:false,now:now+91*86400000})).retired,1);
  assert.equal(fs.existsSync(filename),false);
  assert.equal(f.media.info('doc').original_available,false);
  assert.equal(f.store.fileReference('doc').timestamp,123);
  f.connection.state.status='disconnected';
  assert.match((await f.media.document('doc')).text,/the user,25/);
  assert.equal(f.downloads(),1);
});

test('pin protects documents; malformed extraction does not prevent metadata retention or force permanent storage', async t=>{
  const f=fixture(t);
  f.add('pin','application/pdf',Buffer.from('%PDF-invalid'));
  await f.media.setPinned('pin',true);
  assert.ok((await f.media.document('pin')).error);
  assert.equal((await f.media.cleanup({dryRun:false,now:Date.now()+91*86400000})).retired,0);
  await f.media.setPinned('pin',false);
  assert.equal((await f.media.cleanup({dryRun:false,now:Date.now()+91*86400000})).retired,1);
  assert.equal(f.store.media('pin').original_name,'report.txt');
});

test('file opening rejects symlinks and a changed binary clears obsolete cached extraction', async t=>{
  const f=fixture(t); f.add('doc','text/plain',Buffer.from('old'));
  await f.media.prepare('doc'); await f.media.document('doc');
  const name=f.media.file('doc').filename;
  fs.unlinkSync(name); fs.symlinkSync('/etc/passwd',name);
  assert.throws(()=>f.media.file('doc'),/missing/);
  fs.unlinkSync(name);
  f.add('doc','text/plain',Buffer.from('new'));
  await f.media.prepare('doc');
  assert.equal(f.store.media('doc').document_json,null);
  assert.equal((await f.media.document('doc')).text,'new');
});

test('binary API reconstructs exact bytes with bounded offsets; new routes require authenticated origin and reject revocation', async t=>{
  const f=fixture(t); const bytes=Buffer.from('abc,'.repeat(140000));
  f.add('doc','text/csv',bytes); await f.media.prepare('doc');
  const server=createApp({connection:f.connection,store:f.store,media:f.media,key:'test-only',host:'127.0.0.1',port:5056}).listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const request=(url,opts={})=>new Promise((resolve,reject)=>{
    const req=require('node:http').request({host:'127.0.0.1',port:server.address().port,path:url,method:opts.method||'GET',
      headers:{Host:'127.0.0.1:5056',Origin:'http://127.0.0.1:5056','X-SOS-Request':'1','Content-Type':'application/json',...opts.headers}},res=>{
      let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data:JSON.parse(raw)}));
    });req.on('error',reject);req.end(opts.body);
  });
  for(const suffix of ['chunk?offset=0','reference']) assert.equal((await request('/api/media/doc/'+suffix)).status,401);
  assert.equal((await request('/api/media/doc/document',{method:'POST',body:'{}'})).status,401);
  assert.equal((await request('/api/media/doc/image',{method:'POST',body:'{}'})).status,401);
  const login=await request('/api/login',{method:'POST',body:'{"key":"test-only"}'});
  const headers={Cookie:login.headers['set-cookie'][0].split(';')[0]};
  assert.equal((await request('/api/media/doc/document',{method:'POST',headers:{...headers,Origin:'http://evil.test'},body:'{}'})).status,403);
  const chunks=[];let offset=0;
  while(offset<bytes.length){
    const r=await request('/api/media/doc/chunk?offset='+offset,{headers});
    assert.equal(r.status,200);const b=Buffer.from(r.data.data,'base64');assert.ok(b.length<=192*1024);
    assert.equal(r.data.offset,offset);assert.equal(r.data.sha256,f.media.info('doc').sha256);
    assert.ok(!JSON.stringify(r.data).includes(f.root));chunks.push(b);offset=r.data.next_offset;
  }
  assert.deepEqual(Buffer.concat(chunks),bytes);
  // Small client-requested chunks preserve offsets, EOF and full-file integrity.
  const small=[]; offset=0;
  while(offset<bytes.length){
    const r=await request('/api/media/doc/chunk?offset='+offset+'&limit=49152',{headers});
    assert.equal(r.status,200);
    const b=Buffer.from(r.data.data,'base64'); assert.ok(b.length<=49152);
    assert.equal(r.data.offset,offset); assert.equal(r.data.next_offset,offset+b.length);
    assert.equal(r.data.eof,r.data.next_offset===bytes.length);
    assert.equal(r.data.sha256,crypto.createHash('sha256').update(bytes).digest('hex'));
    small.push(b); offset=r.data.next_offset;
  }
  assert.deepEqual(Buffer.concat(small),bytes);
  for(const limit of ['0','-1','0.5','NaN','196609',''])
    assert.equal((await request('/api/media/doc/chunk?offset=0&limit='+limit,{headers})).status,400);
  for(const value of ['-1','NaN','0.5','20971521']) assert.equal((await request('/api/media/doc/chunk?offset='+value,{headers})).status,400);
  f.store.revoke('doc');assert.equal((await request('/api/media/doc/chunk?offset=0',{headers})).status,404);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {openStore} = require('../store');
const {MediaArchive,MAX_BYTES,MAX_VIDEO_BYTES,videoSignature} = require('../media');
const {createApp} = require('../server');
const DAY=86400000;
// Synthetic container bytes; these tests check storage/transport, not media decoding.
const mp4=Buffer.concat([Buffer.from('000000186674797069736f6d0000000069736f6d6d703432','hex'), Buffer.alloc(420000,17)]);
const webm=Buffer.from('1a45dfa38b4282847765626d','hex');

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sos-video-test-'));
  const store=openStore(path.join(root,'messages.sqlite'));
  const remote=new Map();let downloads=0;
  const connection={state:{status:'connected'},client:{getMessageById:async id=>remote.get(id)}};
  const media=new MediaArchive(root,store,connection,{minFreeBytes:0,
    makePreview:()=>{throw new Error('Video must not use image worker');}});
  function add(id,mime='video/mp4',data=mp4,{type='video',...flags}={}){
    store.messages([{id:{_serialized:id},from:'test@c.us',timestamp:123,type,body:'Synthetic test',hasMedia:true}]);
    remote.set(id,{type,hasMedia:true,_data:{size:data.length,...flags},downloadMedia:async()=>{
      downloads++;return {mimetype:mime,filename:'clip.mp4',data:data.toString('base64')};
    }});
  }
  t.after(()=>{media.close();store.close();fs.rmSync(root,{recursive:true,force:true});});
  return {store,media,connection,add,downloads:()=>downloads};
}

test('video MIME/header whitelist and on-demand exact storage; includes videos sent as documents',async t=>{
  const f=fixture(t);
  for(const [id,mime,data] of [['mp4','video/mp4',mp4],['mov','video/quicktime',mp4],['3gp','video/3gpp',mp4],['webm','video/webm',webm]]){
    const before=f.downloads();f.add(id,mime,data);assert.equal(f.downloads(),before);
    assert.ok(f.store.attachments({type:'video'}).some(m=>m.id===id));
    await f.media.prepare(id);assert.deepEqual(fs.readFileSync(f.media.file(id).filename),data);
    assert.equal(f.media.info(id).sha256,crypto.createHash('sha256').update(data).digest('hex'));
    await f.media.prepare(id);assert.equal(f.downloads(),before+1);
  }
  for(const mime of ['video/quicktime','video/3gpp']) assert.equal(videoSignature(mp4,mime),true);
  f.add('document-video','video/mp4',mp4,{type:'document'});
  await f.media.prepare('document-video');
  assert.ok(f.store.attachments({type:'video'}).some(m=>m.id==='document-video'));
  assert.ok(f.store.attachments({type:'document'}).some(m=>m.id==='document-video'));
  assert.equal(f.media.file('document-video').mime,'video/mp4');
});

test('spoofed, oversized, view-once, unsupported and revoked videos are rejected',async t=>{
  const f=fixture(t);
  for(const [id,mime,data,flags,code] of [
    ['fake','video/mp4',Buffer.from('MZ executable'),{},'unsupported'],
    ['bad-box','video/mp4',Buffer.from('ffffffff6674797069736f6d00000000','hex'),{},'unsupported'],
    ['bad-webm','video/webm',mp4,{},'unsupported'],
    ['avi','video/x-msvideo',mp4,{},'unsupported'],
    ['big','video/mp4',mp4,{size:MAX_VIDEO_BYTES+1},'too_large'],
    ['once','video/mp4',mp4,{isViewOnce:true},'unavailable']]){
    f.add(id,mime,data,flags);await assert.rejects(f.media.prepare(id),new RegExp(code));
  }
  f.add('revoked');await f.media.prepare('revoked');f.store.revoke('revoked');
  assert.throws(()=>f.media.file('revoked'),/missing/);
  assert.ok(!f.store.attachments({type:'video'}).some(m=>m.id==='revoked'));
});

test('90-day video expiry preserves metadata/notes, pin excludes, access renews, no worker needed',async t=>{
  const f=fixture(t),now=Date.now()+91*DAY;
  for(const id of ['expired','pinned','recent']){f.add(id);await f.media.prepare(id);}
  f.store.describeMedia('expired','User says this is a site video; content not inspected','user');
  await f.media.setPinned('pinned',true);f.store.touchMedia('recent',now);
  const dry=await f.media.cleanup({now});assert.equal(dry.candidates,1);
  const oldPath=f.media.file('expired').filename;
  const result=await f.media.cleanup({now,dryRun:false});
  assert.equal(result.retired,1);assert.equal(result.failed,0);assert.equal(fs.existsSync(oldPath),false);
  assert.equal(f.media.info('expired').original_available,false);
  assert.equal(f.store.media('expired').original_name,'clip.mp4');
  assert.equal(f.store.fileReference('expired').timestamp,123);
  assert.equal(f.store.search('site')[0].id,'expired');
  assert.equal(f.media.info('pinned').original_available,true);
  assert.equal(f.media.info('recent').original_available,true);
  f.connection.state.status='disconnected';await assert.rejects(f.media.prepare('expired',{original:true}),/disconnected/);
  f.connection.state.status='connected';await f.media.prepare('expired',{original:true});
  assert.equal(f.media.info('expired').purged_at,null);
  assert.deepEqual(fs.readFileSync(f.media.file('expired').filename),mp4);
});

test('video binary API requires login; chunks reassemble original and reject bad offsets',async t=>{
  const f=fixture(t);f.add('video');await f.media.prepare('video');
  const server=createApp({store:f.store,media:f.media,connection:f.connection,key:'fixture-only',host:'127.0.0.1',port:5056}).listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const request=(url,opts={})=>new Promise((resolve,reject)=>{
    const req=require('node:http').request({host:'127.0.0.1',port:server.address().port,path:url,method:opts.method||'GET',
      headers:{Host:'127.0.0.1:5056',Origin:'http://127.0.0.1:5056','X-SOS-Request':'1','Content-Type':'application/json',...opts.headers}},res=>{
      let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data:JSON.parse(raw)}));
    });req.on('error',reject);req.end(opts.body);
  });
  assert.equal((await request('/api/media/video/chunk?offset=0')).status,401);
  const login=await request('/api/login',{method:'POST',body:'{"key":"fixture-only"}'});
  const headers={Cookie:login.headers['set-cookie'][0].split(';')[0]};
  assert.equal((await request('/api/attachments?type=video',{headers})).data.messages[0].id,'video');
  const chunks=[];let offset=0;
  do{
    const r=await request('/api/media/video/chunk?offset='+offset,{headers});assert.equal(r.status,200);
    assert.equal(r.data.mime,'video/mp4');const data=Buffer.from(r.data.data,'base64');assert.ok(data.length<=192*1024);
    chunks.push(data);offset=r.data.next_offset;if(r.data.eof)break;
  }while(true);
  assert.deepEqual(Buffer.concat(chunks),mp4);
  assert.equal((await request('/api/media/video/chunk?offset=-1',{headers})).status,400);
});

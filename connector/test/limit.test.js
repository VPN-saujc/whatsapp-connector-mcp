'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const {openStore}=require('../store');
const {MediaArchive,MAX_VIDEO_BYTES,MAX_BYTES}=require('../media');
const {createApp}=require('../server');

function fixture(t, size, {type='video',mime='video/mp4',badChunk=false,revoke=false}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sos-100mib-'));
  const store=openStore(path.join(root,'messages.sqlite'));
  store.messages([{id:{_serialized:'test'},from:'test@c.us',type,timestamp:123,hasMedia:true,body:'fixture'}]);
  const bytes=Buffer.alloc(size,17);Buffer.from('000000186674797069736f6d0000000069736f6d6d703432','hex').copy(bytes);
  const raw={size,type,mimetype:mime,mediaData:{mediaStage:'RESOLVED'},filename:'fixture.mp4',downloadMedia:async()=>{}};
  let evaluations=0,chunkCalls=0;
  const context={AbortController,setTimeout:()=>1,clearTimeout:()=>{},window:{require:name=>name==='WAWebCollections'?{
    Msg:{get:()=>raw}}:{downloadManager:{downloadAndMaybeDecrypt:async()=>bytes.buffer}},
    WWebJS:{arrayBufferToBase64Async:async data=>Buffer.from(data).toString('base64')}}};
  const message={id:{_serialized:'test'},type,hasMedia:true,_data:{size,mimetype:mime}};
  const connection={state:{status:'connected'},client:{getMessageById:async()=>message,pupPage:{evaluate:async(fn,...args)=>{
    evaluations++;
    const result=await vm.runInNewContext('('+fn.toString()+')',context)(...args);
    if(fn.name==='readTransferChunk'){
      chunkCalls++;if(badChunk)result.next_offset++;if(revoke)store.revoke('test');
    }
    return result;
  }}}};
  const media=new MediaArchive(root,store,connection,{minFreeBytes:0});
  t.after(()=>{media.close();store.close();fs.rmSync(root,{recursive:true,force:true});});
  return {root,store,media,raw,bytes,connection,context,calls:()=>({evaluations,chunkCalls})};
}

test('exactly 100 MiB video streams in bounded chunks, preserves hash; binary API reads above 20 MiB',async t=>{
  const f=fixture(t,MAX_VIDEO_BYTES);
  const result=await f.media.prepare('test');
  assert.equal(result.bytes,MAX_VIDEO_BYTES);assert.equal(result.sha256,crypto.createHash('sha256').update(f.bytes).digest('hex'));
  assert.equal(f.calls().chunkCalls,100);assert.equal(f.context.window.WWebJS.__sosMediaTransfers.size,0);
  assert.equal(fs.statSync(f.media.file('test').filename).size,MAX_VIDEO_BYTES);
  assert.equal(f.media.info('test').pinned,false);
  const server=createApp({connection:f.connection,store:f.store,media:f.media,key:'fixture-only',host:'127.0.0.1',port:5056}).listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));t.after(()=>{server.closeAllConnections();server.close();});
  const request=(url,opts={})=>new Promise((resolve,reject)=>{
    const req=require('node:http').request({host:'127.0.0.1',port:server.address().port,path:url,method:opts.method||'GET',headers:{
      Host:'127.0.0.1:5056',Origin:'http://127.0.0.1:5056','X-SOS-Request':'1','Content-Type':'application/json',...opts.headers}},res=>{
      let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,data:JSON.parse(text)}));
    });req.on('error',reject);req.end(opts.body);
  });
  const login=await request('/api/login',{method:'POST',body:'{"key":"fixture-only"}'});
  const headers={Cookie:login.headers['set-cookie'][0].split(';')[0]};
  const tail=await request('/api/media/test/chunk?offset='+(MAX_VIDEO_BYTES-1),{headers});
  assert.equal(tail.status,200);assert.equal(tail.data.eof,true);assert.equal(tail.data.next_offset,MAX_VIDEO_BYTES);
  assert.deepEqual(Buffer.from(tail.data.data,'base64'),f.bytes.subarray(-1));
  const middle=await request('/api/media/test/chunk?offset='+(MAX_BYTES+123),{headers});
  assert.equal(middle.status,200);assert.equal(Buffer.from(middle.data.data,'base64').length,192*1024);
  assert.equal((await request('/api/media/test/chunk?offset='+(MAX_VIDEO_BYTES+1),{headers})).status,400);
});

test('over 100 MiB video rejected before download; nonvideo documents still limited to 20 MiB',async t=>{
  const f=fixture(t,24);f.raw.size=MAX_VIDEO_BYTES+1;
  f.connection.client.getMessageById=async()=>({type:'video',hasMedia:true,_data:{size:MAX_VIDEO_BYTES+1}});
  await assert.rejects(f.media.prepare('test'),/too_large/);assert.equal(f.calls().evaluations,0);
  const doc=fixture(t,24,{type:'document',mime:'application/pdf'});
  doc.connection.client.getMessageById=async()=>({type:'document',hasMedia:true,_data:{size:MAX_BYTES+1,mimetype:'application/pdf'}});
  await assert.rejects(doc.media.prepare('test'),/too_large/);assert.equal(doc.calls().evaluations,0);
});

test('video sent as document exceeds 20 MiB successfully; failed or revoked transfers leave no original or temporary copy',async t=>{
  const doc=fixture(t,MAX_BYTES+17,{type:'document'});
  assert.equal((await doc.media.prepare('test')).bytes,MAX_BYTES+17);
  for(const options of [{badChunk:true},{revoke:true}]){
    const f=fixture(t,2*1024*1024,options);
    await assert.rejects(f.media.prepare('test'));
    assert.equal(f.store.media('test'),undefined);assert.deepEqual(fs.readdirSync(f.media.dir),[]);
    assert.equal(f.context.window.WWebJS.__sosMediaTransfers.size,0);
  }
});

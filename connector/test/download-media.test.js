'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm');
const {downloadMediaInPage}=require('../download-media');

function fixture({size=12,viewOnce=false,stage='RESOLVED',missing=false,httpError=null}={}){
  let downloads=0,received;
  const message={size,isViewOnce:viewOnce,type:'video',mimetype:'video/mp4',filename:'test.mp4',
    mediaData:{mediaStage:stage},downloadMedia:async()=>{},directPath:'fake-private-path',mediaKey:'fake-key'};
  const bytes=new Uint8Array(12).buffer;
  const context={AbortController,window:{require:name=>name==='WAWebCollections' ? {
    Msg:{get:()=>missing?null:message,getMessagesById:async()=>({messages:[]})}} : {
    downloadManager:{downloadAndMaybeDecrypt:async options=>{
      downloads++;received=options;
      if(httpError)throw httpError;
      if(options.mimetype!=='video/mp4')throw new Error('InvalidMediaFileType');
      return bytes;
    }}},WWebJS:{arrayBufferToBase64Async:async b=>Buffer.from(b).toString('base64')}}};
  const run=()=>vm.runInNewContext('('+downloadMediaInPage.toString()+')',context)('test',20);
  return {run,downloads:()=>downloads,received:()=>received};
}

test('real browser function forwards original MIME; fixes InvalidMediaFileType without changing bytes',async()=>{
  const f=fixture();const result=await f.run();
  assert.equal(f.received().mimetype,'video/mp4');assert.equal(f.received().type,'video');
  assert.equal(result.filesize,12);assert.deepEqual(Buffer.from(result.data,'base64'),Buffer.alloc(12));
  assert.equal(f.downloads(),1);
});
test('browser-side limits and view-once/missing guards prevent downloads',async()=>{
  for(const options of [{size:21},{viewOnce:true},{missing:true},{stage:'REUPLOADING'}]){
    const f=fixture(options);const result=await f.run();
    assert.ok(result===null || result.error==='too_large');assert.equal(f.downloads(),0);
  }
});
test('download errors never expose private keys, URLs or upstream details',async()=>{
  for(const error of [{status:404},{status:410},new Error('secret-key https://private.example')]){
    const f=fixture({httpError:error}),result=await f.run();
    assert.ok(result===null || result.error==='failed');assert.doesNotMatch(JSON.stringify(result),/secret|https/);
  }
});

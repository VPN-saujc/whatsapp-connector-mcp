'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {Outbound}=require('../outbound');
const {MAX_FILE,CHUNK}=require('../outbound-media');
const recipient='15555550123@c.us';
const png=Buffer.from('89504e470d0a1a0a0000000049454e44ae426082','hex');
function setup(t,options={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sos-media-send-'));
 let calls=[];
 const client={getContactById:async id=>({id:{_serialized:id},isMyContact:true,isWAContact:true,name:'Synthetic'}),
  sendMessage:async(...a)=>{calls.push(a);return{id:{_serialized:'synthetic-id'}};}};
 const connection={state:{status:'connected'},client};
 let policy={enabled:true,revision:'test-revision'};
 const out=new Outbound(path.join(dir,'outbound.sqlite'),connection,{canSend:()=>policy,...options});
 t.after(()=>{out.close();fs.rmSync(dir,{recursive:true,force:true});});
 return{out,client,connection,dir,calls,setPolicy:v=>{policy=v;}};
}
function upload(out,data=png,{mime='image/png',name='foto.png',id=randomUUID()}={}){
 const sha=createHash('sha256').update(data).digest('hex');
 out.upload({action:'begin',upload_id:id,filename:name,mime,size:data.length,sha256:sha,user_instruction:'Prepará este archivo sintético'});
 for(let i=0;i<data.length;i+=CHUNK)out.upload({action:'append',upload_id:id,offset:i,data_base64:data.subarray(i,i+CHUNK).toString('base64')});
 out.upload({action:'finish',upload_id:id});return id;
}
const prepare=(out,id,extra={})=>out.prepareMedia(recipient,{file_id:id,user_instruction:'Prepará este archivo para el contacto',...extra});
test('upload/preparation do not send; exact immutable bytes, caption and contact; concurrent sends deduplicate',async t=>{
 const f=setup(t),id=upload(f.out),d=await prepare(f.out,id,{caption:'Caption exacta'});
 assert.equal(f.calls.length,0);assert.equal(d.kind,'media');assert.equal(d.media.size,png.length);
 await assert.rejects(f.out.send(d.draft_id,false,'Mandalo','media'),/explicit_user/);
 await assert.rejects(f.out.send(d.draft_id,true,'Mandalo'),/draft_kind_mismatch/);
 await Promise.all([f.out.send(d.draft_id,true,'Mandá esta foto con Caption exacta','media'),
  f.out.send(d.draft_id,true,'Mandá esta foto con Caption exacta','media')]);
 assert.equal(f.calls.length,1);
 const [to,media,options]=f.calls[0];
 assert.equal(to,recipient);assert.equal(media.mimetype,'image/png');
 assert.equal(media.filename,'foto.png');assert.deepEqual(Buffer.from(media.data,'base64'),png);
 assert.equal(options.caption,'Caption exacta');assert.equal(options.sendSeen,false);
 assert.equal(f.out.get(d.draft_id).status,'submitted');assert.equal(f.out.get(d.draft_id).delivery_confirmed,false);
 const copy=upload(f.out);assert.equal((await prepare(f.out,copy,{caption:'Caption exacta'})).draft_id,d.draft_id);
});
test('voice notes, native audio, documents and videos have explicit modes; text still works',async t=>{
 const f=setup(t);
 const audio=Buffer.concat([Buffer.from('OggS'),Buffer.alloc(40),Buffer.from('OpusHead')]);
 const id=upload(f.out,audio,{mime:'audio/ogg',name:'audio.ogg'});
 const voice=await prepare(f.out,id,{mode:'voice'});
 await f.out.send(voice.draft_id,true,'Mandá el audio como nota de voz','media');
 assert.equal(f.calls[0][2].sendAudioAsVoice,true);assert.equal(f.calls[0][2].sendMediaAsDocument,false);
 const native=await prepare(f.out,id);await f.out.send(native.draft_id,true,'Mandá el audio como archivo de audio','media');
 assert.equal(f.calls[1][2].sendAudioAsVoice,false);
 const doc=await prepare(f.out,id,{mode:'document',caption:'Adjunto'});
 await f.out.send(doc.draft_id,true,'Mandá el audio como documento con Adj unto','media');
 assert.equal(f.calls[2][2].sendMediaAsDocument,true);
 await assert.rejects(prepare(f.out,id,{mode:'voice',caption:'not supported'}),/invalid_caption/);
 const image=upload(f.out);await assert.rejects(prepare(f.out,image,{mode:'voice'}),/invalid_media_mode/);
 const video=Buffer.alloc(32);video.writeUInt32BE(24);video.write('ftypisom',4);
 const vid=upload(f.out,video,{mime:'video/mp4',name:'video.mp4'});
 const vd=await prepare(f.out,vid);await f.out.send(vd.draft_id,true,'Mandá este video','media');
 assert.equal(f.calls[3][1].mimetype,'video/mp4');
 const text=await f.out.prepare(recipient,'Texto existente');await f.out.send(text.draft_id,true,'Mandá el texto');
 assert.equal(f.calls[4][1],'Texto existente');
});
test('chunk retries, offsets, immutable completion and restart-tail recovery',t=>{
 const f=setup(t),id=randomUUID(),data=Buffer.concat([png,Buffer.alloc(CHUNK+17)]);
 const b={action:'begin',upload_id:id,filename:'foto.png',mime:'image/png',size:data.length,
  sha256:createHash('sha256').update(data).digest('hex'),user_instruction:'Prepará esta foto'};
 f.out.upload(b);assert.equal(f.out.upload(b).received,0);
 const first=data.subarray(0,CHUNK).toString('base64');
 f.out.upload({action:'append',upload_id:id,offset:0,data_base64:first});
 assert.equal(f.out.upload({action:'append',upload_id:id,offset:0,data_base64:first}).received,CHUNK);
 assert.throws(()=>f.out.upload({action:'append',upload_id:id,offset:0,data_base64:Buffer.alloc(CHUNK,1).toString('base64')}),/chunk_conflict/);
 assert.throws(()=>f.out.upload({action:'finish',upload_id:id}),/upload_incomplete/);
 fs.appendFileSync(f.out.media.file(id),'uncommitted crash tail');
 f.out.upload({action:'append',upload_id:id,offset:CHUNK,data_base64:data.subarray(CHUNK).toString('base64')});
 assert.equal(f.out.upload({action:'finish',upload_id:id}).status,'ready');
 assert.equal(f.out.upload({action:'append',upload_id:id,offset:0,data_base64:first}).status,'ready');
 assert.throws(()=>f.out.upload({...b,filename:'other.png'}),/chunk_conflict/);
});
test('hash, format, path, symlink, quota and size guards',async t=>{
 const f=setup(t);
 for(const name of ['../foto.png','/tmp/x.png','x.exe','x\n.png']){
  assert.throws(()=>upload(f.out,png,{name}),/invalid_file_metadata/);
 }
 assert.throws(()=>upload(f.out,png,{mime:'text/html',name:'x.html'}),/unsupported_media/);
 assert.throws(()=>upload(f.out,Buffer.from('not a png')),/media_content_mismatch/);
 const id=upload(f.out);fs.writeFileSync(f.out.media.file(id),Buffer.alloc(png.length));
 await assert.rejects(prepare(f.out,id),/media_hash_mismatch/);
 const b={action:'begin',upload_id:randomUUID(),filename:'foto.png',mime:'image/png',size:MAX_FILE+1,
  sha256:'a'.repeat(64),user_instruction:'Prepará esta foto'};
 assert.throws(()=>f.out.upload(b),/media_too_large/);
 for(let i=0;i<4;i++)f.out.upload({...b,upload_id:randomUUID(),size:MAX_FILE});
 assert.throws(()=>f.out.upload({...b,upload_id:randomUUID(),size:MAX_FILE}),/media_capacity/);
 const id2=upload(f.out);const external=path.join(f.dir,'external');fs.writeFileSync(external,png);
 fs.unlinkSync(f.out.media.file(id2));fs.symlinkSync(external,f.out.media.file(id2));
 await assert.rejects(prepare(f.out,id2));
 assert.deepEqual(fs.readFileSync(external),png);
});
test('expired payload cleanup preserves audit; permission changes, source revocation and unsupported recipients fail closed',async t=>{
 const f=setup(t),id=upload(f.out),d=await prepare(f.out,id);
 f.setPolicy({enabled:true,revision:'changed'});
 assert.equal((await f.out.send(d.draft_id,true,'Mandalo','media')).status,'permission_revoked');
 assert.equal(f.calls.length,0);
 for(const recipient of ['123@g.us','123@lid','status@broadcast'])
  await assert.rejects(f.out.prepareMedia(recipient,{file_id:id,user_instruction:'Prepará esto'}));
 f.out.db.prepare('UPDATE outbound SET expires=0 WHERE id=?').run(d.draft_id);
 f.out.db.prepare('UPDATE outbound_uploads SET expires=0 WHERE id=?').run(id);
 f.out.media.cleanup();assert.equal(fs.existsSync(f.out.media.file(id)),false);
 assert.equal(f.out.get(d.draft_id).status,'expired');assert.equal(f.out.get(d.draft_id).media.sha256,createHash('sha256').update(png).digest('hex'));
 f.setPolicy({enabled:false,revision:'disabled'});assert.throws(()=>upload(f.out),/read_only_mode/);
});
test('timeout retains unknown and holds memory slot until the underlying operation settles',async t=>{
 const f=setup(t,{timeoutMs:15});let resolve;
 f.client.sendMessage=()=>{f.calls.push('pending');return new Promise(r=>{resolve=r;});};
 const d=await prepare(f.out,upload(f.out));
 // Keep the synthetic event loop alive while the production timeout is unref'ed.
 const hold=setTimeout(()=>{},1000);t.after(()=>clearTimeout(hold));
 assert.equal((await f.out.send(d.draft_id,true,'Mandá la foto','media')).status,'unknown');
 const other=await prepare(f.out,upload(f.out),{caption:'different'});
 await assert.rejects(f.out.send(other.draft_id,true,'Mandá la otra foto','media'),/media_busy/);
 assert.equal((await prepare(f.out,upload(f.out))).draft_id,d.draft_id);
 await f.out.send(d.draft_id,true,'Mandalo','media');assert.equal(f.calls.length,1);
 resolve({id:{_serialized:'late'}});await new Promise(r=>setImmediate(r));
 assert.equal(f.out.get(d.draft_id).status,'submitted');assert.equal(f.out.mediaBusy,false);
 assert.equal(f.out.get(d.draft_id).message_id,'late');
 assert.equal(f.out.pending().send_updates[0].draft_id,d.draft_id);
 await f.out.send(d.draft_id,true,'Mandalo','media');assert.equal(f.calls.length,1);
});
test('archive copies original bytes; rejects revoked originals and never uses previews',async t=>{
 const f=setup(t);const source=path.join(f.dir,'archive.png');fs.writeFileSync(source,png);
 let revoked=false,purged=false;
 f.out.archive={prepare:async()=>{},message:()=>{if(revoked)throw Error('revoked');},
  file:()=>({filename:source,mime:'image/png'}),store:{media:()=>({purged_at:purged?1:null})}};
 const d=await f.out.prepareMedia(recipient,{message_id:'synthetic-message',user_instruction:'Mandá el adjunto de ese mensaje',filename:'original.png'});
 fs.writeFileSync(source,Buffer.alloc(png.length)); // immutable staging survives unrelated archive changes
 assert.deepEqual(f.out.media.bytes(d.media.file_id),png);
 revoked=true;await assert.rejects(f.out.send(d.draft_id,true,'Mandá el adjunto','media'),/media_source_unavailable/);
 revoked=false;purged=true;
 await assert.rejects(f.out.prepareMedia(recipient,{message_id:'synthetic-message',user_instruction:'Prepará el adjunto'}),/media_source_unavailable/);
 assert.equal(f.calls.length,0);
});

test('HTTP media routes accept bounded chunks, enforce authentication and preserve text limits',async t=>{
 const f=setup(t),{createApp}=require('../server'),{openStore}=require('../store');
 const store=openStore(':memory:');
 f.connection.snapshot=()=>({status:'connected'});
 const app=createApp({connection:f.connection,store,outbound:f.out,key:'synthetic-key',host:'127.0.0.1',port:5056});
 const server=app.listen(0,'127.0.0.1');
 await new Promise(r=>server.once('listening',r));
 t.after(()=>{server.closeAllConnections();server.close();store.close();});
 let cookie='';
 const call=(route,body,auth=true)=>new Promise((resolve,reject)=>{
  const req=require('node:http').request({host:'127.0.0.1',port:server.address().port,path:route,method:'POST',
   headers:{Host:'127.0.0.1:5056',Origin:'http://127.0.0.1:5056','X-SOS-Request':'1','Content-Type':'application/json',Cookie:auth?cookie:''}},res=>{
    let raw='';res.on('data',v=>{raw+=v;});res.on('end',()=>{let body;try{body=JSON.parse(raw);}catch{body={};}
     resolve({status:res.statusCode,headers:res.headers,body});});
   });
  req.on('error',reject);req.end(JSON.stringify(body));
 });
 const path='/api/outbound/';
 assert.equal((await call(path+'media-upload',{action:'status',upload_id:randomUUID()})).status,401);
 const login=await call('/api/login',{key:'synthetic-key',temporary:true});
 cookie=login.headers['set-cookie'][0].split(';')[0];
 assert.equal((await call(path+'capabilities',{})).body.max_file_bytes,MAX_FILE);
 const data=Buffer.concat([png,Buffer.alloc(CHUNK-png.length)]);
 const id=randomUUID(),begin={action:'begin',upload_id:id,filename:'synthetic.png',mime:'image/png',
  size:data.length,sha256:createHash('sha256').update(data).digest('hex'),user_instruction:'Prueba sintética'};
 assert.equal((await call(path+'media-upload',begin)).status,200);
 assert.equal((await call(path+'media-upload',{action:'append',upload_id:id,offset:0,data_base64:data.toString('base64')})).body.received,CHUNK);
 assert.equal((await call(path+'media-upload',{action:'finish',upload_id:id})).body.status,'ready');
 const draft=await call(path+'prepare-media',{recipient,file_id:id,caption:'Sintético',mode:'auto',user_instruction:'Prueba sintética'});
 assert.equal(draft.status,200);assert.equal(f.calls.length,0);
 assert.equal((await call(path+'send-media',{draft_id:draft.body.draft_id,explicit_user_request:false,user_instruction:'Prueba sintética'})).status,400);
 assert.equal(f.calls.length,0);
 assert.equal((await call(path+'send-media',{draft_id:draft.body.draft_id,explicit_user_request:true,user_instruction:'Prueba sintética'})).body.status,'submitted');
 assert.equal(f.calls.length,1);assert.deepEqual(Buffer.from(f.calls[0][1].data,'base64'),data);
 assert.equal((await call(path+'prepare',{text:'x'.repeat(40000)})).status,413);
 assert.equal((await call(path+'media-upload',{data_base64:'x'.repeat(310000)})).status,413);
});
test('maximum-size staging is bounded and metadata-only crash resumes safely',t=>{
 const f=setup(t),data=Buffer.alloc(MAX_FILE,65);
 const id=randomUUID(),sha=createHash('sha256').update(data).digest('hex');
 f.out.upload({action:'begin',upload_id:id,filename:'synthetic.txt',mime:'text/plain',size:MAX_FILE,sha256:sha,user_instruction:'Prueba sintética de límite'});
 fs.unlinkSync(f.out.media.file(id)); // interruption between metadata commit and file creation
 for(let offset=0;offset<data.length;offset+=CHUNK)
  f.out.upload({action:'append',upload_id:id,offset,data_base64:data.subarray(offset,offset+CHUNK).toString('base64')});
 assert.equal(f.out.upload({action:'finish',upload_id:id}).size,MAX_FILE);
 assert.equal(f.out.media.bytes(id).length,MAX_FILE);
 assert.equal(f.out.upload({action:'cancel',upload_id:id}).status,'cancelled');
 assert.equal(fs.existsSync(f.out.media.file(id)),false);
});

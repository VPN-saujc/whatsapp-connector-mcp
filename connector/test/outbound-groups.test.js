'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {Outbound}=require('../outbound');
const group='120363123456789012@g.us',legacy='15555550123-1234567890@g.us',self='15555550123@c.us';
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sos-group-'));
 const member={id:{_serialized:self},isAdmin:false,isSuperAdmin:false};
 const chat={id:{_serialized:group},name:'Synthetic group',isGroup:true,isReadOnly:false,
  groupMetadata:{announce:false},participants:[member]};
 const calls=[];
 const client={info:{wid:{_serialized:self}},getChatById:async()=>chat,
  sendMessage:async(...args)=>{calls.push(args);return{id:{_serialized:'synthetic-group-message'}};}};
 const connection={state:{status:'connected'},client};
 const out=new Outbound(path.join(dir,'outbound.sqlite'),connection,{canSend:()=>({enabled:true,revision:'synthetic'})});
 t.after(()=>{out.close();fs.rmSync(dir,{recursive:true,force:true});});
 return{out,chat,client,connection,calls,member};
}
function upload(out,data,mime,name){
 const id=randomUUID();out.upload({action:'begin',upload_id:id,filename:name,mime,size:data.length,
  sha256:createHash('sha256').update(data).digest('hex'),user_instruction:'Prueba sintética'});
 out.upload({action:'append',upload_id:id,offset:0,data_base64:data.toString('base64')});
 out.upload({action:'finish',upload_id:id});return id;
}
test('group text uses exact live ID, immutable draft, explicit request and deduplication',async t=>{
 const f=fixture(t),d=await f.out.prepare(group,'Texto sintético');
 assert.equal(d.recipient_type,'group');assert.equal(d.name,f.chat.name);assert.equal(f.calls.length,0);
 await assert.rejects(f.out.send(d.draft_id,false,'Enviar al grupo'),/explicit_user/);
 await Promise.all([f.out.send(d.draft_id,true,'Enviar este texto al grupo exacto'),f.out.send(d.draft_id,true,'Enviar este texto al grupo exacto')]);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0][0],group);assert.equal(f.calls[0][1],'Texto sintético');
 assert.equal((await f.out.prepare(group,'Texto sintético')).draft_id,d.draft_id);
});
test('group membership and admin-only restrictions are revalidated at send',async t=>{
 const f=fixture(t),d=await f.out.prepare(group,'Texto');
 f.chat.participants=[];
 await assert.rejects(f.out.send(d.draft_id,true,'Enviar el texto al grupo'),/group_membership_required/);
 f.chat.participants=[f.member];f.chat.isReadOnly=true;
 await assert.rejects(f.out.send(d.draft_id,true,'Enviar el texto al grupo'),/group_admin_required/);
 f.member.isAdmin=true;
 assert.equal((await f.out.send(d.draft_id,true,'Enviar el texto al grupo')).status,'submitted');
 assert.equal(f.calls.length,1);
});
test('unknown, wrong-ID, missing metadata, named-only and unsupported recipients never send',async t=>{
 const f=fixture(t);
 for(const id of ['Synthetic group','123@g.us','0@g.us','123456@newsletter','status@broadcast','123456@lid','123456-abc@g.us'])
  await assert.rejects(f.out.prepare(id,'Texto'),/recipient_id_required/);
 for(const patch of [{isGroup:false},{id:{_serialized:'120363999999999999@g.us'}},{groupMetadata:null},{participants:null},{isReadOnly:undefined},{name:''}]){
  const before={...f.chat};Object.assign(f.chat,patch);
  await assert.rejects(f.out.prepare(group,'Texto'));Object.assign(f.chat,before);
 }
 f.client.info={};await assert.rejects(f.out.prepare(group,'Texto'),/group_membership_required/);
 assert.equal(f.calls.length,0);
});
test('legacy group IDs and verified self PN/LID identities work without guessing',async t=>{
 const f=fixture(t);f.chat.id._serialized=legacy;
 const lid='123456789012345@lid';f.chat.participants=[{id:{_serialized:lid},isSuperAdmin:true}];
 f.chat.isReadOnly=true;f.client.getContactLidAndPhone=async ids=>{
  assert.deepEqual(ids,[self]);return[{pn:self,lid}];
 };
 const d=await f.out.prepare(legacy,'Texto');assert.equal(d.recipient,legacy);
 await f.out.send(d.draft_id,true,'Enviar al grupo legado');assert.equal(f.calls.length,1);
 f.client.getContactLidAndPhone=async()=>[{pn:'15555550999@c.us',lid:'999999999999@lid'}];
 await assert.rejects(f.out.prepare(legacy,'Otro texto'),/group_membership_required/);
});
test('connection replacement during group lookup fails closed',async t=>{
 const f=fixture(t);
 f.client.getChatById=async()=>{f.connection.client={};return f.chat;};
 await assert.rejects(f.out.prepare(group,'Texto'),/connection_changed/);assert.equal(f.calls.length,0);
});
test('group multimedia and voice preserve original bytes and modes',async t=>{
 const f=fixture(t);
 for(const [mime,name,data,mode] of [
  ['image/png','imagen.png',Buffer.from('89504e470d0a1a0a0000000049454e44ae426082','hex'),'auto'],
  ['video/mp4','video.mp4',Buffer.concat([Buffer.from('000000186674797069736f6d','hex'),Buffer.alloc(21)]),'auto'],
  ['application/pdf','documento.pdf',Buffer.from('%PDF-1.4 synthetic'),'document'],
  ['audio/ogg','audio.ogg',Buffer.from('OggS synthetic audio'),'auto'],
  ['audio/ogg','nota.ogg',Buffer.from('OggS synthetic voice'),'voice']]){
  const id=upload(f.out,data,mime,name);
  const d=await f.out.prepareMedia(group,{file_id:id,mode,user_instruction:'Prepará el archivo para el grupo'});
  assert.equal(d.recipient_type,'group');
  await f.out.send(d.draft_id,true,'Enviar este archivo al grupo exacto','media');
  const [recipient,media,options]=f.calls.at(-1);
  assert.equal(recipient,group);assert.deepEqual(Buffer.from(media.data,'base64'),data);
  assert.equal(options.sendAudioAsVoice,mode==='voice');assert.equal(options.sendSeen,false);
 }
 assert.equal(f.calls.length,5);
});
test('group unknown result is never resent; lost membership blocks a prepared media draft',async t=>{
 const f=fixture(t),id=upload(f.out,Buffer.from('OggS synthetic'),'audio/ogg','nota.ogg');
 const d=await f.out.prepareMedia(group,{file_id:id,mode:'voice',user_instruction:'Prepará la nota para el grupo'});
 f.chat.isReadOnly=true;
 await assert.rejects(f.out.send(d.draft_id,true,'Enviar nota al grupo','media'),/group_admin_required/);
 assert.equal(f.calls.length,0);f.chat.isReadOnly=false;
 let calls=0;f.client.sendMessage=async()=>{calls++;throw Error('lost acknowledgement');};
 assert.equal((await f.out.send(d.draft_id,true,'Enviar nota al grupo','media')).status,'unknown');
 await f.out.send(d.draft_id,true,'Enviar nota al grupo','media');assert.equal(calls,1);
});
test('late group voice-note ID updates only its original draft once',async t=>{
 const f=fixture(t),id=upload(f.out,Buffer.from('OggS synthetic'),'audio/ogg','nota.ogg');
 const request={file_id:id,mode:'voice',user_instruction:'Prepare test'};
 const d=await f.out.prepareMedia(group,request);
 f.out.timeoutMs=20;
 let calls=0;
 f.client.sendMessage=async()=>{
  calls++;
  await new Promise(r=>setTimeout(r,60));
  return {id:{_serialized:'late-group-voice'}};
 };
 assert.equal((await f.out.send(d.draft_id,true,'Send test','media')).status,'unknown');
 await new Promise(r=>setTimeout(r,80));
 const same=await f.out.prepareMedia(group,request);
 assert.equal(same.draft_id,d.draft_id);
 assert.equal(same.message_id,'late-group-voice');
 assert.equal(same.status,'submitted');
 assert.equal(f.out.pending().send_updates.length,1);
 assert.equal(calls,1);
});

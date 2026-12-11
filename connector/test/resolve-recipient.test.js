'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Outbound}=require('../outbound');
const {resolveRecipient}=require('../resolve-recipient');
const lid='135777000000001@lid',pn='15555550123@c.us';
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wa-resolve-'));let sends=0;
 const client={getContactLidAndPhone:async ids=>{assert.deepEqual(ids,[lid]);return [{lid,pn}];},
  getContactById:async id=>({id:{_serialized:id},name:'Synthetic',isMyContact:true,isWAContact:true}),
  sendMessage:async()=>{sends++;return{id:{_serialized:'synthetic'}};}};
 const connection={client,generation:1,state:{status:'connected'}};
 const out=new Outbound(path.join(dir,'outbound.sqlite'),connection,{canSend:()=>({enabled:true,revision:'synthetic'})});
 t.after(()=>{out.close();fs.rmSync(dir,{recursive:true});});
 return {out,client,connection,sends:()=>sends};
}
test('LID resolves through WhatsApp; reading creates no draft and sends nothing',async t=>{
 const f=fixture(t),r=await resolveRecipient(f.out,lid);
 assert.equal(r.recipient,pn);assert.equal(r.chat_id,lid);assert.equal(r.live,true);
 assert.equal(r.sent,false);assert.equal(r.prepared,false);
 assert.equal(f.out.db.prepare('select count(*) as n from outbound').get().n,0);assert.equal(f.sends(),0);
 const d=await f.out.prepare(r.recipient,'synthetic text');
 assert.equal(d.status,'prepared');assert.equal(f.sends(),0);
 await f.out.send(d.draft_id,true,'send synthetic text to synthetic recipient');
 await f.out.send(d.draft_id,true,'send synthetic text to synthetic recipient');assert.equal(f.sends(),1);
});
test('direct phone IDs need no mapping; bad IDs never reach WhatsApp',async t=>{
 const f=fixture(t);f.client.getContactLidAndPhone=()=>{throw Error('must not map');};
 assert.equal((await resolveRecipient(f.out,pn)).recipient,pn);
 for(const id of ['Synthetic Name','135777000000001','123@lid','status@broadcast','15555550123@lid@c.us',null])
  await assert.rejects(resolveRecipient(f.out,id),/recipient_id_required/);
 assert.equal(f.sends(),0);
});
test('missing, invalid and mismatched mappings fail closed',async t=>{
 const f=fixture(t);
 for(const rows of [[],null,[{lid,pn:null}],[{lid,pn:'135777000000001@lid'}],[{lid,pn},{lid,pn}]]){
  f.client.getContactLidAndPhone=async()=>rows;await assert.rejects(resolveRecipient(f.out,lid),/recipient_mapping_missing/);
 }
 f.client.getContactLidAndPhone=async()=>[{lid:'19999999999999@lid',pn}];
 await assert.rejects(resolveRecipient(f.out,lid),/recipient_mapping_mismatch/);
 f.client.getContactLidAndPhone=undefined;await assert.rejects(resolveRecipient(f.out,lid),/recipient_resolution_unavailable/);
 assert.equal(f.sends(),0);
});
test('saved-contact, self and canonical identity checks remain enforced',async t=>{
 const f=fixture(t);
 for(const flags of [{isMyContact:false},{isMe:true},{isGroup:true},{isWAContact:false},{id:{_serialized:'15555550999@c.us'}}]){
  f.client.getContactById=async()=>({id:{_serialized:pn},name:'Synthetic',isMyContact:true,isWAContact:true,...flags});
  await assert.rejects(resolveRecipient(f.out,lid),/saved_individual_contact_required|recipient_mismatch/);
 }
 assert.equal(f.sends(),0);
});
test('mapping is bounded and connection changes invalidate its result',async t=>{
 const f=fixture(t);f.client.getContactLidAndPhone=()=>new Promise(()=>{});
 await assert.rejects(resolveRecipient(f.out,lid,{timeoutMs:10}),/recipient_resolution_timeout/);
 f.client.getContactLidAndPhone=async()=>{f.connection.generation++;return[{lid,pn}];};
 await assert.rejects(resolveRecipient(f.out,lid),/connection_changed/);
 f.connection.state.status='disconnected';await assert.rejects(resolveRecipient(f.out,lid),/not_connected/);
 assert.equal(f.sends(),0);
});

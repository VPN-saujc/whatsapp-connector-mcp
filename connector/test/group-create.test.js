'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Outbound}=require('../outbound'),{handle}=require('../group-create');
const a='15555550123@c.us',b='15555550124@c.us',my='15555550199@c.us';
const input={title:'Equipo 🧭',participants:[b,a]};
const result={gid:{_serialized:'120363123456789012@g.us'},participants:{[a]:{statusCode:200},[b]:{statusCode:403}}};
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'groups-'));
 const op={calls:0,policy:{enabled:true,revision:'a'},reply:()=>result};
 const client=op.client={info:{wid:{_serialized:my}},
  getContactById:async id=>({id:{_serialized:id},name:id,isMyContact:true,isWAContact:true}),
  createGroup:async(title,ids,options)=>{
   op.calls++;
   assert.equal(title,input.title);assert.deepEqual(ids,[a,b]);assert.equal(options.autoSendInviteV4,false);
   return op.reply();
  }};
 const runtime={state:{status:'connected'},client,generation:1};
 op.open=()=>op.o=new Outbound(path.join(dir,'out.sqlite'),runtime,{canSend:()=>op.policy,timeoutMs:25});
 op.open();
 t.after(()=>{op.o.close();fs.rmSync(dir,{recursive:true,force:true});});
 op.preview=(args={})=>handle(op.o,'group-prepare',{...input,...args});
 op.create=(id,extra={})=>handle(op.o,'group-create',{draft_id:id,user_instruction:'test only',explicit_user_request:true,...extra});
 op.read=id=>handle(op.o,'group-status',{draft_id:id});
 return op;
}
test('prepare, parallel requests, no invitations, partial and repeated results',async t=>{
 const f=fixture(t);
 const [p,q]=await Promise.all([f.preview(),f.preview({participants:[a,b]})]);
 assert.equal(p.status,'prepared');assert.equal(p.draft_id,q.draft_id);assert.equal(f.calls,0);
 await Promise.all([f.create(p.draft_id),f.create(p.draft_id)]);
 assert.equal(f.calls,1);
 const r=await f.create(p.draft_id);
 assert.equal(r.status,'created');assert.deepEqual(r.results.map(x=>x.status),['added','private_invite_required']);
 assert.equal((await f.preview()).group_id,result.gid._serialized);
 assert.equal(f.calls,1);
});
test('invalid input, groups, self, blockers and unknown contacts',async t=>{
 const f=fixture(t);
 for(const participants of [[],[a,a],[a,my],[result.gid._serialized],['123@lid'],['+15555550123']])
  assert.ok((await f.preview({participants})).error);
 for(const title of ['', ' ', 'x\nz','x'.repeat(101),'\u200b'])assert.ok((await f.preview({title})).error);
 f.client.getContactById=async()=>({id:{_serialized:a},isBlocked:true,isMyContact:true,isWAContact:true});
 assert.equal((await f.preview({participants:[a]})).error,'saved_individual_contact_required');
 f.client.getContactById=async id=>({id:{_serialized:id},isMyContact:false,isWAContact:true});
 assert.equal((await f.preview({participants:[a]})).error,'saved_individual_contact_required');
 assert.equal(f.calls,0);
});
test('request, same account, revocation, expiry',async t=>{
 const f=fixture(t),d=(await f.preview()).draft_id;
 for(const x of [{explicit_user_request:false},{user_instruction:' '}])assert.equal((await f.create(d,x)).error,'explicit_user_instruction_required');
 f.client.info.wid._serialized=b;
 assert.equal((await f.create(d)).error,'group_account_changed');f.client.info.wid._serialized=my;
 f.policy.enabled=false;assert.equal((await f.create(d)).error,'read_only_mode');f.policy.enabled=true;
 f.policy.revision='b';assert.equal((await f.create(d)).status,'permission_revoked');
 const e=(await f.preview()).draft_id;
 f.o.db.prepare('UPDATE group_creations SET expires=0 WHERE id=?').run(e);
 assert.equal((await f.create(e)).status,'expired');assert.equal(f.calls,0);
});
test('changed verification, no creating for altered participants',async t=>{
 const f=fixture(t),d=(await f.preview()).draft_id;
 f.client.getContactById=async id=>({id:{_serialized:id},name:'different',isMyContact:true,isWAContact:true});
 assert.equal((await f.create(d)).error,'group_participant_changed');assert.equal(f.calls,0);
});
test('library failure, restart and deduplication',async t=>{
 const f=fixture(t);f.reply=()=> 'CreateGroupError';
 const d=(await f.preview()).draft_id;
 assert.equal((await f.create(d)).status,'unknown');
 f.o.db.exec("UPDATE group_creations SET status='creating'");
 f.o.close();f.open();
 assert.equal((await f.read(d)).status,'unknown');
 assert.equal((await f.preview()).draft_id,d);assert.equal((await f.create(d)).status,'unknown');
 assert.equal(f.calls,1);
});
test('timeout followed by late group ID',async t=>{
 const f=fixture(t);let resolve;
 f.reply=()=>new Promise(r=>{resolve=r});
 const d=(await f.preview()).draft_id;
 assert.equal((await f.create(d)).status,'unknown');
 assert.equal((await f.create(d)).status,'unknown');
 resolve(result);await new Promise(r=>setImmediate(r));
 assert.equal((await f.read(d)).group_id,result.gid._serialized);assert.equal(f.calls,1);
});

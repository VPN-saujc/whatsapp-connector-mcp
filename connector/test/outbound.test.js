'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const {Outbound} = require('../outbound');
const recipient = '15555550123@c.us';
function fixture(t,options={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sos-outbound-'));
  let sends=0, last;
  const client={getContactById:async id=>({id:{_serialized:id},isMyContact:true,isWAContact:true,name:'Test contact'}),
    sendMessage:async (...args)=>{sends++;last=args;return {id:{_serialized:'fake-message-id'}};}};
  const connection={state:{status:'connected'},client};
  const filename=path.join(dir,'outbound.sqlite');
  const out=new Outbound(filename,connection,{canSend:()=>({enabled:true,revision:'test-only'}),...options});
  t.after(()=>{out.close();fs.rmSync(dir,{recursive:true});});
  return {out,client,connection,filename,count:()=>sends,args:()=>last};
}
test('prepare never sends; explicit instruction required; immutable send deduplicates concurrent retries',async t=>{
  const f=fixture(t); const d=await f.out.prepare(recipient,'Hola de prueba simulada');
  assert.equal(f.count(),0);
  await assert.rejects(f.out.send(d.draft_id,false,'envialo'),/explicit_user/);
  await assert.rejects(f.out.send(d.draft_id,true,''),/explicit_user/);
  const [a,b]=await Promise.all([f.out.send(d.draft_id,true,'Mandá ese texto al contacto'),f.out.send(d.draft_id,true,'Mandá ese texto al contacto')]);
  assert.equal(f.count(),1); assert.equal(f.out.get(d.draft_id).status,'submitted');
  assert.equal(f.args()[1],d.text);assert.deepEqual(f.args()[2],{sendSeen:false,linkPreview:false,parseVCards:false});
  assert.equal((await f.out.prepare(recipient,d.text)).draft_id,d.draft_id);
  await f.out.send(d.draft_id,true,'Mandalo');assert.equal(f.count(),1);
});
test('reject malformed group IDs, LIDs, broadcasts, unknown contacts, self, malformed text and expired drafts',async t=>{
  const f=fixture(t);
  for(const id of ['123@g.us','123@lid','status@broadcast','x','+15555550123']) await assert.rejects(f.out.prepare(id,'hola'));
  for(const text of ['', '  ',{},'a'.repeat(4001),'a\0b']) await assert.rejects(f.out.prepare(recipient,text));
  const d=await f.out.prepare(recipient,'hello');
  f.out.db.prepare('UPDATE outbound SET expires=0 WHERE id=?').run(d.draft_id);
  assert.equal((await f.out.send(d.draft_id,true,'Mandalo')).status,'expired');
  for(const flags of [{isMyContact:false},{isGroup:true},{isMe:true},{isWAContact:false},{id:{_serialized:'19999999999@c.us'}}]) {
    f.client.getContactById=async()=>({id:{_serialized:recipient},isMyContact:true,isWAContact:true,...flags});
    await assert.rejects(f.out.prepare(recipient,'test'));
  }
  assert.equal(f.count(),0);
});
test('connection change and loss of contact validation prevent send',async t=>{
  const f=fixture(t),d=await f.out.prepare(recipient,'hello');
  f.connection.state.status='disconnected';await assert.rejects(f.out.send(d.draft_id,true,'Mandalo'));
  assert.equal(f.count(),0);assert.equal(f.out.get(d.draft_id).status,'prepared');
});
test('transport error and process restart preserve unknown without retry',async t=>{
  const f=fixture(t), d=await f.out.prepare(recipient,'hello');
  let calls=0;f.client.sendMessage=async()=>{calls++;throw new Error('network after submission');};
  assert.equal((await f.out.send(d.draft_id,true,'Mandalo')).status,'unknown');
  assert.equal(f.out.get(d.draft_id).error_code,'transport_error');
  f.out.db.prepare('UPDATE outbound SET created=0 WHERE id=?').run(d.draft_id);
  assert.equal((await f.out.prepare(recipient,'hello')).draft_id,d.draft_id);
  await f.out.send(d.draft_id,true,'Mandalo');assert.equal(calls,1);
  f.out.db.prepare("UPDATE outbound SET status='sending' WHERE id=?").run(d.draft_id);
  const recovered=new Outbound(f.filename,f.connection);
  assert.equal(recovered.get(d.draft_id).status,'unknown'); recovered.close();
});
test('timeout cannot be retried and late completion does not send twice',async t=>{
  const f=fixture(t,{timeoutMs:15}),d=await f.out.prepare(recipient,'hello');
  let calls=0;f.client.sendMessage=async()=>{calls++;await new Promise(r=>setTimeout(r,40));return{id:{_serialized:'late'}};};
  assert.equal((await f.out.send(d.draft_id,true,'Mandalo')).status,'unknown');
  await f.out.send(d.draft_id,true,'Mandalo');assert.equal(calls,1);
});

test('read-only permission fails closed before preparing or sending',async t=>{
  const f=fixture(t,{canSend:()=>({enabled:false,revision:'disabled-test'})});
  await assert.rejects(f.out.prepare(recipient,'hello'),/read_only_mode/);
  assert.equal(f.count(),0);
});

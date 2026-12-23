'use strict';
// Account-local operations. Never reuse the message draft table or send invitations.
const {createHash,randomUUID}=require('node:crypto');
const {GROUP_ID,ERRORS}=require('./outbound-recipient');
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=code=>{throw new Error(code);};
const initialized=new WeakSet();
const member=/^[1-9][0-9]{6,14}@c\.us$/;
const idOf=x=>typeof x==='string'?x:x?._serialized||x?.$1;
const validText=s=>typeof s==='string' && !!s.trim() && s===s.trim() &&
  !/[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(s);

function init(db) {
  if(initialized.has(db))return;
  db.exec("CREATE TABLE IF NOT EXISTS group_creations ("+
    "id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, title TEXT NOT NULL, people TEXT NOT NULL,"+
    "owner TEXT NOT NULL, revision TEXT NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL,"+
    "attempted INTEGER, instruction TEXT, gid TEXT, outcome TEXT);"+
    "CREATE INDEX IF NOT EXISTS group_fingerprint ON group_creations(fingerprint);"+
    "UPDATE group_creations SET status='unknown' WHERE status='creating';");
  initialized.add(db);
}
function owner(client) {
  const me=idOf(client?.info?.wid);
  if(!me)fail('group_identity_unavailable');
  return hash(me);
}
function snapshot(o) {
  const c=o.connection;
  if(c.state.status!=='connected'||!c.client)fail('not_connected');
  if(typeof c.client.createGroup!=='function')fail('group_create_unavailable');
  return {client:c.client,owner:owner(c.client),generation:c.generation};
}
function recheck(o,s,revision) {
  o.permission(revision);
  const current=snapshot(o);
  if(current.client!==s.client||current.owner!==s.owner||current.generation!==s.generation)
    fail('connection_changed');
}
async function verify(o,ids,s,revision) {
  const people=[], deadline=Date.now()+22000;
  for(let i=0;i<ids.length;i+=4) {
    if(Date.now()>deadline)fail('group_verification_timeout');
    const chunk=await Promise.all(ids.slice(i,i+4).map(async id=>{
      if(id===idOf(s.client.info.wid))fail('invalid_group_participants');
      const r=await o.contact(id,{forGroupCreation:true});
      if(r.client!==s.client)fail('connection_changed');
      return {id,name:r.name};
    }));
    people.push(...chunk);
    recheck(o,s,revision);
  }
  return people;
}
function row(o,id) {
  if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))fail('group_draft_not_found');
  const r=o.db.prepare('SELECT * FROM group_creations WHERE id=?').get(id);
  if(!r)fail('group_draft_not_found');
  if(r.owner!==owner(o.connection.client))fail('group_account_changed');
  return r;
}
function status(o,id) {
  const r=row(o,id);
  let state=r.status;
  if(state==='prepared' && Date.now()>=r.expires)state='expired';
  if(state==='prepared' && (o.canSend()?.enabled!==true||o.canSend()?.revision!==r.revision))state='permission_revoked';
  return {draft_id:id,title:r.title,participants:JSON.parse(r.people),expires_at:r.expires,
    status:state,group_id:r.gid,attempted_at:r.attempted,results:JSON.parse(r.outcome),
    automatic_private_invites:false,do_not_retry:!!r.attempted};
}
async function prepare(o,b) {
  const {title,participants:ids}=b;
  if(!validText(title)||[...title].length>100||!/[\p{L}\p{N}\p{P}\p{S}]/u.test(title))
    fail('invalid_group_title');
  if(!Array.isArray(ids)||!ids.length||ids.length>1023||
      ids.some(x=>typeof x!=='string'||!member.test(x))||new Set(ids).size!==ids.length)
    fail('invalid_group_participants');
  const rev=o.permission(), s=snapshot(o);
  const members=[...ids].sort();
  const key=hash([s.owner,title.normalize('NFC'),members]);
  const find=()=>o.db.prepare("SELECT id FROM group_creations WHERE fingerprint=? AND "+
    "(status<>'prepared' OR (revision=? AND expires>?)) ORDER BY attempted DESC LIMIT 1")
    .get(key,rev,Date.now());
  const current=find();
  if(current)return status(o,current.id);
  const people=await verify(o,members,s,rev);
  recheck(o,s,rev);
  const old=find();
  if(old)return status(o,old.id);
  const id=randomUUID();
  o.db.prepare("INSERT INTO group_creations(id,fingerprint,title,people,owner,revision,expires,status) "+
    "VALUES(?,?,?,?,?,?,?,'prepared')").run(id,key,title,JSON.stringify(people),s.owner,rev,Date.now()+900000);
  return status(o,id);
}
function finish(db,id,ids,result) {
  const gid=idOf(result?.gid) || (result?.gid?.server==='g.us' ? result.gid.user+'@g.us' : null);
  if(typeof gid!=='string'||!GROUP_ID.test(gid)){
    db.prepare("UPDATE group_creations SET status='unknown' WHERE id=? AND status='creating'").run(id);
    return;
  }
  const results=ids.map(id=>{
    const entry=result.participants?.[id];
    const code=Number(entry?.statusCode);
    return {id,status:code===200?'added':code===403?'private_invite_required':
      code===404?'not_registered':code>=400?'not_added':'unconfirmed',
      code:Number.isInteger(code)?code:null};
  });
  db.prepare("UPDATE group_creations SET status='created',gid=?,outcome=? "+
    "WHERE id=? AND status IN ('creating','unknown')").run(gid,JSON.stringify(results),id);
}
async function create(o,b) {
  const {draft_id:id,user_instruction:quote}=b;
  if(b.explicit_user_request!==true||typeof quote!=='string'||quote.trim().length<3||quote.length>2000)
    fail('explicit_user_instruction_required');
  const draft=status(o,id);
  if(draft.status!=='prepared')return draft;
  const r=row(o,id),s=snapshot(o);
  const ids=draft.participants.map(p=>p.id);
  o.permission(r.revision);
  const people=await verify(o,ids,s,r.revision);
  recheck(o,s,r.revision);
  if(JSON.stringify(people)!==r.people)fail('group_participant_changed');
  const now=Date.now();
  const changed=o.db.prepare("UPDATE group_creations SET status='creating',attempted=?,instruction=? "+
    "WHERE id=? AND status='prepared' AND expires>?").run(now,quote,id,now);
  if(!changed.changes)return status(o,id);
  // Once claimed, even a crash or an ambiguous library error must never trigger a second group.
  const task=(async()=>{
    let result;
    try {result=await s.client.createGroup(r.title,ids,{autoSendInviteV4:false});}
    catch {result=null;}
    finish(o.db,id,ids,result);
  })().catch(()=>{ /* The durable claim still blocks duplicates after shutdown. */ });
  let timer;
  try {
    await Promise.race([task,new Promise(resolve=>{timer=setTimeout(resolve,Math.min(o.timeoutMs,12000));})]);
  } finally {clearTimeout(timer);}
  o.db.prepare("UPDATE group_creations SET status='unknown' WHERE id=? AND status='creating'").run(id);
  return status(o,id);
}
const errors=new Set([...ERRORS,'read_only_mode','draft_permission_revoked','explicit_user_instruction_required',
  'saved_individual_contact_required','contact_timeout','recipient_mismatch','not_connected','connection_changed','group_account_changed',
  'group_participant_changed','group_verification_timeout','invalid_group_participants','invalid_group_title',
  'group_draft_not_found','group_identity_unavailable','group_create_unavailable']);
async function handle(o,action,b) {
  try {
    if(action!=='group-status')o.permission();
    init(o.db);
    if(action==='group-prepare')return await prepare(o,b);
    if(action==='group-create')return await create(o,b);
    if(action==='group-status')return status(o,b.draft_id);
    return {error:'unsupported_action'};
  } catch(e) {
    return {error:errors.has(e?.message)?e.message:'group_operation_unavailable',
      ...(action==='group-create'?{do_not_retry:true}:{})};
  }
}
module.exports={handle};

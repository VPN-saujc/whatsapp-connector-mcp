'use strict';
const GROUP_ID = /^[1-9][0-9]{5,20}(?:-[0-9]{5,20})?@g\.us$/;
const RECIPIENT_ID = /^(?:[1-9][0-9]{6,14}@c\.us|[1-9][0-9]{5,20}(?:-[0-9]{5,20})?@g\.us)$/;
const ERRORS = ['recipient_id_required','group_unavailable','group_metadata_unavailable',
 'group_membership_required','group_admin_required','recipient_timeout'];
const fail=code=>{throw new Error(code);};
const serialized=id=>typeof id==='string'?id:id?._serialized;
// getChatById refreshes GroupMetadata through the installed whatsapp-web.js adapter.
// Never infer membership or write access from an archived chat name.
async function groupRecipient(client,id){
 const chat=await client.getChatById(id);
 if(!chat || chat.isGroup!==true)fail('group_unavailable');
 if(serialized(chat.id)!==id)fail('recipient_mismatch');
 const members=chat.participants;
 if(!chat.groupMetadata || !Array.isArray(members) || typeof chat.isReadOnly!=='boolean')
  fail('group_metadata_unavailable');
 const self=serialized(client.info?.wid);
 if(!self || !/^[1-9][0-9]{5,20}@(c\.us|lid)$/.test(self))fail('group_membership_required');
 const identities=new Set([self]);
 let member=members.find(p=>identities.has(serialized(p.id)));
 if(!member && typeof client.getContactLidAndPhone==='function'){
  const aliases=await client.getContactLidAndPhone([self]);
  if(!Array.isArray(aliases)||aliases.length!==1)fail('group_membership_required');
  for(const alias of [aliases[0]?.pn,aliases[0]?.lid])
   if(typeof alias==='string'&&/^[1-9][0-9]{5,20}@(c\.us|lid)$/.test(alias))identities.add(alias);
  member=members.find(p=>identities.has(serialized(p.id)));
 }
 if(!member)fail('group_membership_required');
 if((chat.isReadOnly || chat.groupMetadata.announce===true) &&
     member.isAdmin!==true && member.isSuperAdmin!==true)fail('group_admin_required');
 if(typeof chat.name!=='string'||!chat.name.trim())fail('group_metadata_unavailable');
 return {client,name:chat.name};
}
module.exports={GROUP_ID,RECIPIENT_ID,ERRORS,groupRecipient};

'use strict';
const {RECIPIENT_ID}=require('./outbound-recipient');
const LID=/^[1-9][0-9]{5,20}@lid$/;
const PHONE=/^[1-9][0-9]{6,14}@c\.us$/;
const ERRORS=['recipient_resolution_unavailable','recipient_resolution_timeout',
 'recipient_mapping_missing','recipient_mapping_mismatch','contact_timeout'];
const fail=code=>{throw new Error(code);};

// Read-only: resolve through the authenticated account, never reinterpret LID digits.
async function resolveRecipient(outbound,chatId,{timeoutMs=10000}={}) {
 if(typeof chatId!=='string'||(!LID.test(chatId)&&!RECIPIENT_ID.test(chatId)))fail('recipient_id_required');
 const connection=outbound.connection,client=connection.client,generation=connection.generation;
 const check=()=>{
  if(connection.state.status!=='connected'||!client)fail('not_connected');
  if(connection.client!==client||connection.generation!==generation)fail('connection_changed');
 };
 check();
 let recipient=chatId;
 if(LID.test(chatId)) {
  if(typeof client.getContactLidAndPhone!=='function')fail('recipient_resolution_unavailable');
  let timer,aliases;
  try {
   aliases=await Promise.race([client.getContactLidAndPhone([chatId]),new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('recipient_resolution_timeout')),timeoutMs);
   })]);
  } finally {clearTimeout(timer);}
  check();
  if(!Array.isArray(aliases)||aliases.length!==1||!PHONE.test(aliases[0]?.pn||''))fail('recipient_mapping_missing');
  if(aliases[0].lid!==chatId)fail('recipient_mapping_mismatch');
  recipient=aliases[0].pn;
 }
 // Reuse the same saved-contact/self/group checks used by prepare and send.
 const verified=await outbound.contact(recipient);
 check();
 return {chat_id:chatId,recipient,name:verified.name,live:true,
  verified_at:new Date().toISOString(),prepared:false,sent:false};
}
module.exports={resolveRecipient,ERRORS};

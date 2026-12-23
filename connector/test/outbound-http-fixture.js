'use strict';
// Isolated HTTP transport fixture: fake WhatsApp client, temporary state only.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const {createApp}=require('../server'),{Outbound}=require('../outbound'),{openStore}=require('../store');
const dir=process.argv[2];
const delayed=process.argv[3]==='delayed-fixture';
let calls=0;
const connection={state:{status:'connected'},snapshot:()=>({status:'connected'}),
 client:{info:{wid:{_serialized:'15555550123@c.us'}},
 getContactLidAndPhone:async ids=>ids.map(lid=>({lid,pn:'15555550123@c.us'})),
 getChatById:async id=>({id:{_serialized:id},isGroup:true,name:'Synthetic group',isReadOnly:false,
 groupMetadata:{announce:false},participants:[{id:{_serialized:'15555550123@c.us'},isAdmin:false}]}),
 getContactById:async id=>({id:{_serialized:id},isMyContact:true,isWAContact:true,name:'Synthetic'}),
 createGroup:async(title,ids,options)=>{
  if(title!=='Test group'||ids.join(',')!=='15555550125@c.us,15555550126@c.us'||options.autoSendInviteV4!==false)
   throw Error('synthetic_contract_mismatch');
  fs.appendFileSync(path.join(dir,'groups.log'),'one\n');
  return {gid:{_serialized:'120363123456789012@g.us'},
   participants:{[ids[0]]:{statusCode:200},[ids[1]]:{statusCode:403}}};
 },
 sendMessage:async(to,media,options)=>{
  const validMedia=typeof media==='string'||(media.mimetype==='audio/ogg'&&options.sendAudioAsVoice)||(media.mimetype==='application/pdf'&&options.sendMediaAsDocument);
  if(!['15555550123@c.us','120363123456789012@g.us'].includes(to)||!validMedia)throw Error('synthetic_contract_mismatch');
  calls++;fs.writeFileSync(path.join(dir,'calls.json'),JSON.stringify({calls,bytes:typeof media==='string'?Buffer.byteLength(media):Buffer.from(media.data,'base64').length,voice:options.sendAudioAsVoice===true}));
  if(delayed && media==='late submission')await new Promise(resolve=>setTimeout(resolve,500));
  if(delayed && media==='missing ID')return {};
  return{id:{_serialized:'synthetic-only'}};}}};
const store=openStore(':memory:');
const outbound=new Outbound(path.join(dir,'outbound.sqlite'),connection,{
  timeoutMs:delayed?150:30000,canSend:()=>({enabled:true,revision:'synthetic'})});
const server=http.createServer();
server.listen(0,'127.0.0.1',()=>{
 const port=server.address().port;
 server.on('request',createApp({connection,store,outbound,key:'synthetic-key',host:'127.0.0.1',port}));
 console.log(port);
});

'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {classify}=require('../outbound-errors');
test('installed injected media sender excludes private model ID and resolves July-style message IDs',async()=>{
 const source=fs.readFileSync(require.resolve('whatsapp-web.js/src/util/Injected/Utils.js'),'utf8');
 const marker='window.WWebJS.sendMessage = ',start=source.indexOf(marker)+marker.length;
 const fn=source.slice(start,source.indexOf('window.WWebJS.editMessage =',start)).trim().replace(/;$/,'');
 const sender={id:'self',isLid:()=>false},chat={id:{isLid:()=>false,isGroup:()=>true},groupMetadata:{}};
 let payload,lookedUp;
 class MsgKey{constructor(){this.$1='synthetic-id';}static async newId(){return 'synthetic';}}
 const modules={
  WAWebChatGetters:{getIsNewsletter:()=>false,getIsBroadcast:()=>false},
  WALinkify:{findLink:()=>null},
  WAWebUserPrefsMeUser:{getMaybeMeLidUser:()=>sender,getMaybeMePnUser:()=>sender},
  WAWebMsgKey:MsgKey,WAWebWidFactory:{asUserWidOrThrow:x=>x},
  WAWebGetEphemeralFieldsMsgActionsUtils:{getEphemeralFields:()=>({})},
  WAWebSendMsgChatAction:{addAndSendMsgToChat:(_chat,message)=>{
   assert.equal(Object.hasOwn(message,'__x_id'),false,'MediaData must not overwrite Msg private identity');
   assert.equal(message.id.$1,'synthetic-id');payload=message;return[Promise.resolve(),Promise.resolve()];
  }},
  WAWebCollections:{Msg:{get:id=>{lookedUp=id;assert.equal(id,'synthetic-id');return payload;}}}
 };
 const api={processMediaData:async()=>({__x_id:'private-media-id',preview:'preview',type:'image',toJSON(){return{type:'image',caption:this.caption};}})};
 const send=vm.runInNewContext('('+fn+')',{window:{require:n=>{assert.ok(modules[n],n);return modules[n];},WWebJS:api}});
 const result=await send(chat,'',{media:{data:'synthetic'},caption:'caption',parseVCards:false,mentionedJidList:[]});
 assert.equal(result.caption,'caption');assert.equal(lookedUp,'synthetic-id');
});
test('failure diagnostics never expose raw error contents',()=>{
 assert.equal(classify(Error('Data passed to getter must include an id property')),'media_model_id_collision');
 assert.equal(classify(Error('timeout')),'transport_timeout');
 assert.equal(classify(Error('no_acknowledgement')),'message_id_missing');
 assert.equal(classify(Error('upload failed: media entry was not created')),'media_upload_failed');
 assert.equal(classify(Error('Protocol error containing SECRET https://private.example')),'browser_transport_error');
 assert.equal(classify(Error('PRIVATE MESSAGE OR FILE PATH')),'transport_error');
});

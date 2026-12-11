'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const audio=require('../outbound-audio'),{Outbound}=require('../outbound');
function wav(){
 const samples=4800,data=Buffer.alloc(44+samples*2);data.write('RIFF');data.writeUInt32LE(data.length-8,4);data.write('WAVEfmt ',8);
 data.writeUInt32LE(16,16);data.writeUInt16LE(1,20);data.writeUInt16LE(1,22);data.writeUInt32LE(16000,24);
 data.writeUInt32LE(32000,28);data.writeUInt16LE(2,32);data.writeUInt16LE(16,34);data.write('data',36);data.writeUInt32LE(samples*2,40);
 for(let i=0;i<samples;i++)data.writeInt16LE(Math.round(2000*Math.sin(i*2*Math.PI*440/16000)),44+i*2);
 return data;
}
function fixture(t,opts={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sos-audio-'));const calls=[];
 let policy={enabled:true,revision:'test'};
 const connection={state:{status:'connected'},client:{
  getContactById:async id=>({id:{_serialized:id},isMyContact:true,isWAContact:true}),
  sendMessage:async(...args)=>{calls.push(args);return{id:{_serialized:'synthetic-id'}};}
 }};
 const out=new Outbound(path.join(dir,'outbound.sqlite'),connection,{canSend:()=>policy,...opts});
 t.after(()=>{out.close();fs.rmSync(dir,{recursive:true,force:true});});
 const data=wav(),id=randomUUID();
 out.upload({action:'begin',upload_id:id,filename:'test.wav',mime:'audio/wav',size:data.length,sha256:createHash('sha256').update(data).digest('hex'),user_instruction:'Prueba sintética'});
 out.upload({action:'append',upload_id:id,offset:0,data_base64:data.toString('base64')});out.upload({action:'finish',upload_id:id});
 return{out,id,calls,data,setPolicy:p=>{policy=p;}};
}
test('valid WAV converts to OGG/Opus with bounded size; documents preserve bytes',async()=>{
 const result=await audio.normalize(wav());
 assert.equal(result.subarray(0,4).toString(),'OggS');assert.ok(result.subarray(0,512).includes(Buffer.from('OpusHead')));
 assert.equal(audio.conversion({mime:'audio/wav',filename:'audio.wav',mode:'document'}),null);
 assert.deepEqual(audio.conversion({mime:'audio/mpeg',filename:'audio.mp3',mode:'voice'}),{mime:'audio/ogg',filename:'audio.ogg',codec:'opus'});
 await assert.rejects(audio.normalize(wav(),{maxBytes:32}),/audio_conversion_too_large/);
 await assert.rejects(audio.normalize(Buffer.from('not audio')),/audio_conversion_failed/);
});
test('WAV voice draft keeps source hash, announces conversion, and sends converted bytes exactly once',async t=>{
 const f=fixture(t),d=await f.out.prepareMedia('15555550123@c.us',{file_id:f.id,mode:'voice',user_instruction:'Prepará esta nota'});
 assert.equal(d.media.sha256,createHash('sha256').update(f.data).digest('hex'));
 assert.equal(d.media.audio_conversion.codec,'opus');
 const sent=await f.out.send(d.draft_id,true,'Mandá esta nota','media');
 assert.equal(sent.status,'submitted');assert.equal(f.calls.length,1);
 const [,media,options]=f.calls[0];
 assert.equal(media.mimetype,'audio/ogg');assert.equal(media.filename,'test.ogg');assert.equal(options.sendAudioAsVoice,true);
 assert.ok(Buffer.from(media.data,'base64').subarray(0,512).includes(Buffer.from('OpusHead')));
 await f.out.send(d.draft_id,true,'Mandá esta nota','media');assert.equal(f.calls.length,1);
});
test('permission revoked during conversion cannot publish',async t=>{
 const f=fixture(t),d=await f.out.prepareMedia('15555550123@c.us',{file_id:f.id,mode:'voice',user_instruction:'Prepará esta nota'});
 t.mock.method(audio,'normalize',async()=>{f.setPolicy({enabled:false,revision:'revoked'});return Buffer.from('OggS OpusHead synthetic');});
 assert.equal((await f.out.send(d.draft_id,true,'Mandá esta nota','media')).status,'unknown');assert.equal(f.calls.length,0);
});
test('conversion finishing after request deadline never dispatches a late message',async t=>{
 const f=fixture(t,{timeoutMs:10}),d=await f.out.prepareMedia('15555550123@c.us',{file_id:f.id,mode:'voice',user_instruction:'Prepará esta nota'});
 t.mock.method(audio,'normalize',async()=>{await new Promise(r=>setTimeout(r,35));return Buffer.from('OggS OpusHead synthetic');});
 assert.equal((await f.out.send(d.draft_id,true,'Mandá esta nota','media')).status,'unknown');
 await new Promise(r=>setTimeout(r,50));
 assert.equal(f.calls.length,0);assert.equal(f.out.mediaBusy,false);
 assert.equal(f.out.get(d.draft_id).error_code,'transport_timeout');
});

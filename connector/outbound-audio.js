'use strict';
const {spawn}=require('node:child_process');
const {MAX_FILE}=require('./outbound-media');
function conversion(media){
 if(media.mode==='document'||!media.mime.startsWith('audio/'))return null;
 if((media.mode==='voice'&&media.mime!=='audio/ogg')||
    ['audio/wav','audio/x-wav','audio/flac','audio/aac','audio/webm'].includes(media.mime))
  return {mime:'audio/ogg',filename:media.filename.replace(/\.[^.]+$/,'.ogg'),codec:'opus'};
 return null;
}
async function normalize(data,{timeoutMs=15000,maxBytes=MAX_FILE}={}){
 return new Promise((resolve,reject)=>{
  const process=spawn('ffmpeg',['-nostdin','-hide_banner','-loglevel','error',
   '-protocol_whitelist','pipe','-i','pipe:0','-map','0:a:0','-vn','-c:a','libopus',
   '-b:a','32k','-vbr','off','-ac','1','-ar','48000','-threads','1','-f','ogg','pipe:1'],
   {stdio:['pipe','pipe','ignore']});
  let chunks=[],size=0,failure=null;
  const stop=code=>{if(!failure)failure=code;process.kill('SIGKILL');};
  const timer=setTimeout(()=>stop('audio_conversion_timeout'),timeoutMs);timer.unref();
  process.stdout.on('data',chunk=>{
   size+=chunk.length;if(size>maxBytes){chunks=[];stop('audio_conversion_too_large');}
   else if(!failure)chunks.push(chunk);
  });
  process.stdin.on('error',()=>{}); // ffmpeg exit/close owns the final result.
  process.once('error',()=>{clearTimeout(timer);reject(Error('audio_conversion_unavailable'));});
  process.once('close',code=>{
   clearTimeout(timer);
   if(failure||code!==0)return reject(Error(failure||'audio_conversion_failed'));
   const output=Buffer.concat(chunks);chunks=[];
   if(output.subarray(0,4).toString()!=='OggS'||!output.subarray(0,512).includes(Buffer.from('OpusHead')))
    return reject(Error('audio_conversion_failed'));
   resolve(output);
  });
  process.stdin.end(data);
 });
}
module.exports={conversion,normalize};

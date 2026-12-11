'use strict';
const fs = require('node:fs'), path = require('node:path');
const {createHash} = require('node:crypto');
const {TextDecoder} = require('node:util');
const {imageSignature, videoSignature} = require('./media');
const MAX_FILE = 20 * 1024 * 1024, CHUNK = 192 * 1024, QUOTA = 100 * 1024 * 1024;
const TTL = 30 * 60000;
const TYPES = {
 'image/jpeg':['jpg','jpeg'], 'image/png':['png'], 'image/webp':['webp'], 'image/gif':['gif'],
 'video/mp4':['mp4'], 'video/webm':['webm'], 'video/quicktime':['mov'], 'video/3gpp':['3gp'],
 'audio/ogg':['ogg','opus'], 'audio/mpeg':['mp3'], 'audio/mp4':['m4a'],
 'audio/aac':['aac'], 'audio/wav':['wav'], 'audio/x-wav':['wav'], 'audio/webm':['webm'], 'audio/flac':['flac'],
 'application/pdf':['pdf'], 'text/plain':['txt'], 'text/csv':['csv'], 'application/csv':['csv'],
 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':['docx'],
 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':['xlsx']
};
const ERRORS = ['invalid_upload','upload_not_found','upload_expired','invalid_file_metadata',
 'unsupported_media','media_too_large','media_capacity','invalid_chunk','chunk_conflict',
 'invalid_offset','upload_incomplete','media_hash_mismatch','media_content_mismatch',
 'media_unavailable','invalid_media_mode','invalid_caption','media_busy','draft_kind_mismatch','media_source_unavailable'];
const fail = code => { throw new Error(code); };
function validId(id) {
 if(typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) fail('invalid_upload');
 return id;
}
function filename(name,mime) {
 if(typeof name!=='string' || name.length>120 || !/^[\p{L}\p{N}][\p{L}\p{N} ._()-]*$/u.test(name) ||
    !TYPES[mime]?.includes(name.split('.').pop().toLowerCase())) fail('invalid_file_metadata');
 return name;
}
function signature(data,mime) {
 if(mime.startsWith('image/')) return imageSignature(data,mime);
 if(mime.startsWith('video/')) return videoSignature(data,mime);
 if(mime==='audio/ogg') return data.subarray(0,4).toString()==='OggS';
 if(mime==='audio/mpeg') return data.subarray(0,3).toString()==='ID3' || (data[0]===255 && (data[1]&0xe0)===0xe0);
 if(mime==='audio/aac') return data[0]===255 && (data[1]&0xf6)===0xf0;
 if(mime==='audio/mp4') return videoSignature(data,'video/mp4');
 if(mime==='audio/webm') return videoSignature(data,'video/webm');
 if(['audio/wav','audio/x-wav'].includes(mime)) return data.subarray(0,4).toString()==='RIFF' && data.subarray(8,12).toString()==='WAVE';
 if(mime==='audio/flac') return data.subarray(0,4).toString()==='fLaC';
 if(mime==='application/pdf') return data.subarray(0,5).toString()==='%PDF-';
 if(mime.includes('openxmlformats')) return data.subarray(0,4).toString('hex')==='504b0304';
 if(['text/plain','text/csv','application/csv'].includes(mime)) {
  try { new TextDecoder('utf-8',{fatal:true}).decode(data); return !data.includes(0); } catch { return false; }
 }
 return false;
}
class OutboundMedia {
 constructor(db,dir,{now=()=>Date.now()}={}) {
  this.db=db;this.dir=dir;this.now=now;
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  if(fs.lstatSync(dir).isSymbolicLink()) fail('media_unavailable');
  db.exec(`CREATE TABLE IF NOT EXISTS outbound_uploads (
   id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
   sha256 TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0,
   expires INTEGER NOT NULL, source_message_id TEXT, request TEXT NOT NULL);`);
  this.cleanup();
  this.timer=setInterval(()=>{try{this.cleanup();}catch{}},60000);this.timer.unref();
 }
 close(){clearInterval(this.timer);}
 file(id){return path.join(this.dir,validId(id)+'.bin');}
 cleanup(){
  for(const row of this.db.prepare('SELECT id FROM outbound_uploads WHERE expires<=?').all(this.now())){
   // Delete only the opaque staging path owned by this table, never archive originals.
   try{fs.unlinkSync(this.file(row.id));}catch(e){if(e.code!=='ENOENT')throw e;}
   this.db.prepare('DELETE FROM outbound_uploads WHERE id=?').run(row.id);
  }
 }
 row(id){
  validId(id);
  const row=this.db.prepare('SELECT * FROM outbound_uploads WHERE id=?').get(id);
  if(!row)fail('upload_not_found');
  if(row.expires<=this.now())fail('upload_expired');
  return row;
 }
 status(id){
  const r=this.row(id);
  return {file_id:r.id,filename:r.filename,mime:r.mime,size:r.size,sha256:r.sha256,
   received:r.received,status:r.complete?'ready':'uploading',expires_at:r.expires,
   source_message_id:r.source_message_id||null,chunk_bytes:CHUNK};
 }
 begin(id,name,mime,size,sha,request){
  validId(id);this.cleanup();
  if(!TYPES[mime])fail('unsupported_media');
  filename(name,mime);
  if(!Number.isSafeInteger(size)||size<1||size>MAX_FILE)fail('media_too_large');
  if(typeof sha!=='string'||!/^[a-f0-9]{64}$/.test(sha) ||
     typeof request!=='string'||request.trim().length<3||request.length>2000)fail('invalid_file_metadata');
  const old=this.db.prepare('SELECT * FROM outbound_uploads WHERE id=?').get(id);
  if(old){
   if(old.filename!==name||old.mime!==mime||old.size!==size||old.sha256!==sha)fail('chunk_conflict');
   return this.status(id);
  }
  const used=this.db.prepare('SELECT count(*) n, coalesce(sum(size),0) bytes FROM outbound_uploads').get();
  if(used.n>=32||used.bytes+size>QUOTA)fail('media_capacity');
  const disk=fs.statfsSync(this.dir);
  if(disk.bavail*disk.bsize<size+128*1024*1024)fail('media_capacity');
  this.db.prepare('INSERT INTO outbound_uploads(id,filename,mime,size,sha256,expires,request) VALUES(?,?,?,?,?,?,?)')
   .run(id,name,mime,size,sha,this.now()+TTL,request);
  try {
   const fd=fs.openSync(this.file(id),'wx',0o600);fs.closeSync(fd);
  }catch(e){this.db.prepare('DELETE FROM outbound_uploads WHERE id=?').run(id);throw e;}
  return this.status(id);
 }
 append(id,offset,base64){
  const r=this.row(id);
  if(typeof base64!=='string'||base64.length<4||base64.length>Math.ceil(CHUNK/3)*4||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)||base64.length%4)fail('invalid_chunk');
  const data=Buffer.from(base64,'base64');
  if(data.toString('base64')!==base64||!data.length||data.length>CHUNK)fail('invalid_chunk');
  if(!Number.isSafeInteger(offset)||offset<0||offset>r.received||offset+data.length>r.size)fail('invalid_offset');
  const fd=fs.openSync(this.file(id),fs.constants.O_RDWR|fs.constants.O_NOFOLLOW|
   (r.received===0&&!r.complete?fs.constants.O_CREAT:0),0o600);
  try{
   const stat=fs.fstatSync(fd);
   if(!stat.isFile()||stat.size<r.received)fail('media_unavailable');
   if(offset<r.received || r.complete){
    if(offset+data.length>r.received)fail('chunk_conflict');
    const saved=Buffer.alloc(data.length);fs.readSync(fd,saved,0,saved.length,offset);
    if(!saved.equals(data))fail('chunk_conflict');
    return this.status(id);
   }
   // Discard only an uncommitted tail after a process crash; DB offset is durable.
   if(stat.size!==r.received)fs.ftruncateSync(fd,r.received);
   let written=0;
   while(written<data.length){
    const n=fs.writeSync(fd,data,written,data.length-written,offset+written);
    if(n<=0)fail('media_unavailable');written+=n;
   }
   fs.fsyncSync(fd);
   this.db.prepare('UPDATE outbound_uploads SET received=? WHERE id=?').run(offset+data.length,id);
  }finally{fs.closeSync(fd);}
  return this.status(id);
 }
 bytes(id,requireComplete=true){
  const r=this.row(id);
  if((requireComplete&&!r.complete)||r.received!==r.size)fail('upload_incomplete');
  let fd;
  try{
   fd=fs.openSync(this.file(id),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
   const stat=fs.fstatSync(fd);
   if(!stat.isFile()||stat.size!==r.size||stat.size>MAX_FILE)fail('media_unavailable');
   const data=fs.readFileSync(fd);
   if(createHash('sha256').update(data).digest('hex')!==r.sha256)fail('media_hash_mismatch');
   if(!signature(data,r.mime))fail('media_content_mismatch');
   return data;
  }finally{if(fd!==undefined)fs.closeSync(fd);}
 }
 finish(id){
  this.bytes(id,false);
  this.db.prepare('UPDATE outbound_uploads SET complete=1 WHERE id=?').run(id);
  return this.status(id);
 }
 retain(id,until){
  this.row(id);
  this.db.prepare('UPDATE outbound_uploads SET expires=max(expires,?) WHERE id=?').run(until,id);
 }
 cancel(id){
  this.row(id);
  if(this.db.prepare("SELECT 1 FROM outbound WHERE file_id=? AND (status='sending' OR (status='prepared' AND expires>?))").get(id,this.now()))fail('media_busy');
  fs.unlinkSync(this.file(id));this.db.prepare('DELETE FROM outbound_uploads WHERE id=?').run(id);
  return {file_id:id,status:'cancelled'};
 }
}
module.exports={OutboundMedia,MAX_FILE,CHUNK,TYPES,ERRORS,filename,signature};

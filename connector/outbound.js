'use strict';
const { DatabaseSync } = require('node:sqlite');
const fs=require('node:fs'),path=require('node:path');
const {OutboundMedia,MAX_FILE,CHUNK,TYPES}=require('./outbound-media');
const { randomUUID, createHash } = require('node:crypto');
const {GROUP_ID,RECIPIENT_ID,groupRecipient}=require('./outbound-recipient');
const fail = code => { throw new Error(code); };
class Outbound {
  constructor(filename, connection, {timeoutMs = 30000, canSend = () => ({enabled:false,revision:null}), actor = 'owner', mediaArchive=null} = {}) {
    this.connection = connection; this.timeoutMs = timeoutMs; this.canSend = canSend; this.actor = actor;
    this.archive=mediaArchive;this.mediaBusy=false;
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS outbound (
        id TEXT PRIMARY KEY, recipient TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL,
        fingerprint TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        status TEXT NOT NULL, requested_by TEXT, instruction TEXT, attempted INTEGER,
        message_id TEXT, finished INTEGER);
      CREATE INDEX IF NOT EXISTS outbound_fingerprint ON outbound(fingerprint,created);`);
    if (!this.db.prepare('PRAGMA table_info(outbound)').all().some(column=>column.name==='permission_revision'))
      this.db.exec('ALTER TABLE outbound ADD COLUMN permission_revision TEXT');
    for(const [name,type] of [['kind',"TEXT NOT NULL DEFAULT 'text'"],['file_id','TEXT'],['media_json','TEXT'],['error_code','TEXT'],
      ['closed_at','INTEGER'],['late_at','INTEGER'],['ack_at','INTEGER']])
      if(!this.db.prepare('PRAGMA table_info(outbound)').all().some(c=>c.name===name))
        this.db.exec('ALTER TABLE outbound ADD COLUMN '+name+' '+type);
    this.media=new OutboundMedia(this.db,path.join(path.dirname(filename),'outbound-media'));
    // A crash during sending cannot prove non-delivery. Never retry automatically.
    this.db.exec(`UPDATE outbound SET status='unknown' WHERE status='sending';
      CREATE INDEX IF NOT EXISTS pending_late ON outbound(late_at,id)
        WHERE late_at IS NOT NULL AND ack_at IS NULL;
      CREATE INDEX IF NOT EXISTS pending_review ON outbound(attempted,id)
        WHERE status='unknown' AND closed_at IS NULL;
      CREATE VIEW IF NOT EXISTS send_updates AS
        SELECT id AS draft_id, kind, late_at AS submitted_at FROM outbound
        WHERE late_at IS NOT NULL AND ack_at IS NULL;`);
  }
  close() {
    if (this.closed) return;
    this.closed=true;
    this.media.close();
    this.db.close();
  }
  // An exact transport result can arrive after the caller's deadline. This
  // closure belongs to one claimed attempt. Never infer success from chat text.
  lateResult(id, message) {
    if (this.closed) return;
    try {
      const messageId = transportId(message);
      if (!messageId) return;
      const now = Date.now();
      this.db.prepare(`UPDATE outbound SET status='submitted', message_id=?, finished=?,
        late_at=?, error_code=NULL WHERE id=? AND status='unknown' AND message_id IS NULL`)
        .run(messageId, now, now, id);
    } catch {
      console.error(JSON.stringify({event:'late_confirmation_unavailable',draft_id:id}));
    }
  }
  pending() {
    return {
      send_updates: this.db.prepare('SELECT * FROM send_updates ORDER BY submitted_at,draft_id LIMIT 10').all(),
      uncertain_sends: this.db.prepare(`SELECT id AS draft_id, kind, attempted AS attempted_at FROM outbound
        WHERE status='unknown' AND closed_at IS NULL ORDER BY attempted,id LIMIT 10`).all()
    };
  }
  review(id, action, explicit, instruction) {
    if (explicit !== true || typeof instruction !== 'string' ||
        instruction.trim().length < 3 || instruction.length > 2000) fail('explicit_user_instruction_required');
    const draft = this.get(id);
    if (action === 'close_unknown' && draft.status === 'unknown') {
      this.db.prepare("UPDATE outbound SET closed_at=? WHERE id=? AND status='unknown' AND closed_at IS NULL")
        .run(Date.now(),id);
    } else if (action === 'acknowledge' && draft.late_at) {
      this.db.prepare('UPDATE outbound SET ack_at=? WHERE id=? AND late_at IS NOT NULL AND ack_at IS NULL')
        .run(Date.now(),id);
    } else fail('review_state_mismatch');
    return this.get(id);
  }
  duplicate(fingerprint, revision) {
    // Closing a case never resets the original draft or shortens the safety window.
    return this.db.prepare(`SELECT id FROM outbound WHERE fingerprint=? AND
      (status='sending' OR (status='unknown' AND closed_at IS NULL) OR
       (max(created,coalesce(attempted,0),coalesce(late_at,0))>?
        AND (status!='prepared' OR permission_revision=?)))
      ORDER BY created DESC LIMIT 1`).get(fingerprint, Date.now()-15*60000, revision);
  }
  permission(revision) {
    const policy = this.canSend();
    if (policy?.enabled !== true || typeof policy.revision !== 'string') fail('read_only_mode');
    if (revision !== undefined && revision !== policy.revision) fail('draft_permission_revoked');
    return policy.revision;
  }
  get(id) {
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) fail('invalid_draft');
    const row = this.db.prepare('SELECT * FROM outbound WHERE id=?').get(id);
    if (!row) fail('draft_not_found');
    const policy = this.canSend();
    const revoked = row.status === 'prepared' && (policy?.enabled !== true || row.permission_revision !== policy.revision);
    return {draft_id:row.id, recipient:row.recipient, name:row.name, text:row.text,
      recipient_type:GROUP_ID.test(row.recipient)?'group':'individual', kind:row.kind, ...(row.kind==='media'?{caption:row.text,media:JSON.parse(row.media_json)}:{}),
      status:row.status === 'prepared' && row.expires < Date.now() ? 'expired' : revoked ? 'permission_revoked' : row.status,
      expires_at:row.expires, attempted_at:row.attempted, message_id:row.message_id,
      closed_at:row.closed_at, late_at:row.late_at, acknowledged_at:row.ack_at,
      ...(row.status==='unknown' ? {review_required:row.closed_at===null,
        new_request_after:row.closed_at===null ? null : Math.max(row.created,row.attempted||0)+15*60000} : {}),
      error_code:row.error_code||null, delivery_confirmed:false};
  }
  async contact(recipient, {forGroupCreation=false} = {}) {
    if (typeof recipient !== 'string' || !RECIPIENT_ID.test(recipient)) fail('recipient_id_required');
    const c = this.connection;
    if (c.state.status !== 'connected' || !c.client) fail('not_connected');
    const client = c.client;
    if(GROUP_ID.test(recipient)){
      let timer;
      const verified=await Promise.race([groupRecipient(client,recipient),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('recipient_timeout')),10000);timer.unref();
      })]).finally(()=>clearTimeout(timer));
      if(c.state.status!=='connected'||c.client!==client)fail('connection_changed');
      return verified;
    }
    let timer;
    const contact = await Promise.race([client.getContactById(recipient),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('contact_timeout')),10000); timer.unref();
    })]).finally(()=>clearTimeout(timer));
    if (!contact || contact.isGroup || contact.isMe || !contact.isMyContact || !contact.isWAContact ||
        (forGroupCreation && contact.isBlocked))
      fail('saved_individual_contact_required');
    if ((contact.id?._serialized || contact.id?.$1) !== recipient) fail('recipient_mismatch');
    if (c.state.status !== 'connected' || c.client !== client) fail('connection_changed');
    return {client, name:contact.name || contact.shortName || contact.number || recipient};
  }
  async prepare(recipient, text) {
    const revision = this.permission();
    if (typeof text !== 'string' || !text.trim() || text.length > 4000 || text.includes('\0')) fail('invalid_text');
    const {name} = await this.contact(recipient);
    this.permission(revision);
    const fingerprint = createHash('sha256').update(JSON.stringify([recipient,text])).digest('hex');
    const old = this.duplicate(fingerprint,revision);
    if (old) return this.get(old.id);
    const id = randomUUID(), now = Date.now();
    this.db.prepare("INSERT INTO outbound(id,recipient,name,text,fingerprint,created,expires,status,permission_revision) VALUES(?,?,?,?,?,?,?,'prepared',?)")
      .run(id,recipient,name,text,fingerprint,now,now+15*60*1000,revision);
    return this.get(id);
  }
  capabilities() {
    return {enabled:this.canSend()?.enabled===true,recipient_types:['individual','group'],explicit_request_required:true,media_send_busy:this.mediaBusy,max_file_bytes:MAX_FILE,chunk_bytes:CHUNK,
      formats:Object.keys(TYPES),modes:['auto','document','voice'],upload_ttl_minutes:30,draft_ttl_minutes:15};
  }
  upload(b) {
    this.permission();
    if(b.action==='begin') return this.media.begin(b.upload_id,b.filename,b.mime,b.size,b.sha256,b.user_instruction);
    if(b.action==='append') return this.media.append(b.upload_id,b.offset,b.data_base64);
    if(b.action==='finish') return this.media.finish(b.upload_id);
    if(b.action==='status') return this.media.status(b.upload_id);
    if(b.action==='cancel') return this.media.cancel(b.upload_id);
    fail('invalid_upload');
  }
  async prepareMedia(recipient,{file_id,message_id,filename:rename,caption='',mode='auto',user_instruction}={}) {
    const revision=this.permission();
    if(typeof user_instruction!=='string'||user_instruction.trim().length<3||user_instruction.length>2000)fail('explicit_user_instruction_required');
    if(Boolean(file_id)===Boolean(message_id))fail('invalid_upload');
    if(!['auto','document','voice'].includes(mode))fail('invalid_media_mode');
    if(typeof caption!=='string'||caption.length>1024||caption.includes('\0'))fail('invalid_caption');
    const {name}=await this.contact(recipient);
    let imported=false;
    if(message_id){
      if(typeof message_id!=='string'||message_id.length>250||!this.archive)fail('media_source_unavailable');
      let source,fd,data;
      try{
        await this.archive.prepare(message_id,{original:true});
        this.archive.message(message_id);
        if(this.archive.store.media(message_id)?.purged_at)fail('media_source_unavailable');
        source=this.archive.file(message_id);
        if(!TYPES[source.mime])fail('unsupported_media');
        fd=fs.openSync(source.filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
        const stat=fs.fstatSync(fd);
        if(!stat.isFile()||stat.size>MAX_FILE||!stat.size)fail('media_too_large');
        data=fs.readFileSync(fd);
      }catch(e){
        if(['media_too_large','unsupported_media'].includes(e.message))throw e;
        fail('media_source_unavailable');
      }finally{if(fd!==undefined)fs.closeSync(fd);}
      this.permission(revision);
      file_id=randomUUID();imported=true;
      this.media.begin(file_id,rename||('archivo.'+TYPES[source.mime][0]),source.mime,data.length,
        createHash('sha256').update(data).digest('hex'),user_instruction);
      try{
        for(let offset=0;offset<data.length;offset+=CHUNK)
          this.media.append(file_id,offset,data.subarray(offset,offset+CHUNK).toString('base64'));
        this.media.finish(file_id);
        this.db.prepare('UPDATE outbound_uploads SET source_message_id=? WHERE id=?').run(message_id,file_id);
      }catch(e){this.media.cancel(file_id);throw e;}
    }
    try {
      this.media.bytes(file_id);
      const file=this.media.status(file_id);
      if(rename && rename!==file.filename)fail('invalid_file_metadata');
      if(mode==='voice'&&!file.mime.startsWith('audio/'))fail('invalid_media_mode');
      if(file.mime.startsWith('audio/')&&mode!=='document'&&caption)fail('invalid_caption');
      this.permission(revision);
      const fingerprint=createHash('sha256').update(JSON.stringify(
        ['media',recipient,file.sha256,file.filename,file.mime,mode,caption])).digest('hex');
      const old=this.duplicate(fingerprint,revision);
      if(old){if(imported)this.media.cancel(file_id);return this.get(old.id);}
      const id=randomUUID(),now=Date.now(),expires=now+15*60000;
      this.media.retain(file_id,expires);
      this.db.prepare("INSERT INTO outbound(id,recipient,name,text,fingerprint,created,expires,status,permission_revision,kind,file_id,media_json) VALUES(?,?,?,?,?,?,?,'prepared',?,'media',?,?)")
        .run(id,recipient,name,caption,fingerprint,now,expires,revision,file_id,JSON.stringify({
          file_id,filename:file.filename,mime:file.mime,size:file.size,sha256:file.sha256,mode,
          source_message_id:file.source_message_id, audio_conversion:require('./outbound-audio').conversion({...file,mode})}));
      return this.get(id);
    }catch(e){if(imported){try{this.media.cancel(file_id);}catch{}}throw e;}
  }

  async send(id, explicit, instruction, kind='text') {
    this.permission();
    if (explicit !== true || typeof instruction !== 'string' || instruction.trim().length < 3 || instruction.length > 2000)
      fail('explicit_user_instruction_required');
    const draft = this.get(id);
    if(draft.kind!==kind)fail('draft_kind_mismatch');
    if (draft.status !== 'prepared') return draft;
    const revision = this.db.prepare('SELECT permission_revision FROM outbound WHERE id=?').get(id).permission_revision;
    this.permission(revision);
    const {client} = await this.contact(draft.recipient);
    this.permission(revision);
    if(this.get(id).status!=='prepared')return this.get(id);
    let content=draft.text, audioSource=null;
    const options={sendSeen:false,linkPreview:false,parseVCards:false};
    if(kind==='media'){
      if(this.mediaBusy)fail('media_busy');
      if(draft.media.source_message_id){
        try{this.archive.message(draft.media.source_message_id);}catch{fail('media_source_unavailable');}
      }
      const data=this.media.bytes(draft.media.file_id);
      if(createHash('sha256').update(data).digest('hex')!==draft.media.sha256)fail('media_hash_mismatch');
      const {MessageMedia}=require('whatsapp-web.js');
      if(require('./outbound-audio').conversion(draft.media)){audioSource=data;content=null;}
      else content=new MessageMedia(draft.media.mime,data.toString('base64'),draft.media.filename,draft.media.size);
      Object.assign(options,{caption:draft.caption,sendAudioAsVoice:draft.media.mode==='voice',
        sendMediaAsDocument:draft.media.mode==='document'||!(/^(image|audio|video)\//.test(draft.media.mime))});
    }
    this.permission(revision);
    const claimed = this.db.prepare("UPDATE outbound SET status='sending', requested_by=?, instruction=?, attempted=? WHERE id=? AND status='prepared' AND expires>=?")
      .run(this.actor,instruction,Date.now(),id,Date.now());
    if (claimed.changes !== 1) return this.get(id);
    let timer, sending, timedOut=false;
    if(kind==='media')this.mediaBusy=true;
    try {
      // Hold the media slot until the actual transport settles, including after timeout.
      const deadline=Date.now()+this.timeoutMs;
      sending=Promise.resolve().then(async()=>{
        if(audioSource){
          const converted=await require('./outbound-audio').normalize(audioSource);audioSource=null;
          if(Date.now()>=deadline)fail('timeout');
          this.permission(revision);
          const verified=await this.contact(draft.recipient);
          if(verified.client!==client)fail('connection_changed');
          if(Date.now()>=deadline)fail('timeout');
          this.permission(revision);
          const target=require('./outbound-audio').conversion(draft.media);
          content=new (require('whatsapp-web.js').MessageMedia)(target.mime,converted.toString('base64'),target.filename,converted.length);
        }
        return client.sendMessage(draft.recipient,content,options);
      });
      if(kind==='media')sending.then(()=>{this.mediaBusy=false;},()=>{this.mediaBusy=false;});
      const message = await Promise.race([
        sending,
        new Promise((_,reject) => {timer=setTimeout(()=>{
          timedOut=true;
          reject(new Error('timeout'));
        },this.timeoutMs);timer.unref();})]);
      const messageId = transportId(message);
      if (!messageId) fail('no_acknowledgement');
      this.db.prepare("UPDATE outbound SET status='submitted', message_id=?, finished=? WHERE id=?")
        .run(messageId,Date.now(),id);
    } catch (error) {
      const code=require('./outbound-errors').classify(error);
      this.db.prepare("UPDATE outbound SET status='unknown', finished=?, error_code=? WHERE id=?").run(Date.now(),code,id);
      if (timedOut) sending.then(message=>this.lateResult(id,message),()=>{});
      // Only bounded categories and our opaque draft ID. Never log upstream messages,
      // payloads, recipients, keys, file paths or URLs.
      console.error(JSON.stringify({event:'outbound_attempt_failed',draft_id:id,kind,code}));
    } finally {clearTimeout(timer);}
    return this.get(id);
  }
}
function transportId(message) {
  const id = message?.id?._serialized || message?.id?.$1;
  return typeof id === 'string' && id.trim() ? id : null;
}
module.exports = {Outbound};

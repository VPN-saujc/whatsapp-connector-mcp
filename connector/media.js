'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { retentionPlan, runRetention } = require('./retention');
const { downloadMedia, downloadMediaInPage, readTransferChunk, releaseTransfer } = require('./download-media');

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_ARCHIVE = 20 * 1024 * 1024 * 1024;
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/3gpp': '3gp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv', 'application/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/webm': 'webm', 'audio/flac': 'flac' };
const ERRORS = {
  missing: [404, 'No encontramos este adjunto en el archivo.'],
  unavailable: [410, 'WhatsApp ya no ofrece este adjunto. Puede haber vencido o sido eliminado.'],
  disconnected: [409, 'WhatsApp debe estar conectado para descargar este adjunto.'],
  busy: [409, 'Hay otro adjunto en proceso. Volvé a intentar cuando termine.'],
  too_large: [413, 'El límite es de 100 MiB para videos y 20 MiB para otros adjuntos.'],
  unsupported: [415, 'Formato no disponible. Videos MP4/WebM/MOV/3GP hasta 100 MiB; imágenes, audios, PDF, DOCX, XLSX, CSV y TXT hasta 20 MiB.'],
  capacity: [507, 'No hay espacio suficiente para archivar más adjuntos.'],
  timeout: [504, 'La descarga tardó demasiado. Podés volver a intentar.'],
  failed: [502, 'No se pudo procesar el adjunto. Podés volver a intentar.']
};
function fail(code) { const error = new Error(code); error.mediaCode = code; return error; }
// Container header checks only, not a decoder or a guarantee of playable/safe content.
function videoSignature(data, mime) {
  if (mime === 'video/webm') return data.length >= 8 && data.subarray(0, 4).toString('hex') === '1a45dfa3';
  if (!['video/mp4', 'video/quicktime', 'video/3gpp'].includes(mime) || data.length < 16) return false;
  const size = data.readUInt32BE(0);
  return data.subarray(4, 8).toString() === 'ftyp' && size >= 16 && size <= data.length;
}
function imageSignature(data, mime) {
  if (mime === 'image/jpeg') return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (mime === 'image/png') return data.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (mime === 'image/gif') return /^GIF8[79]a$/.test(data.subarray(0, 6).toString());
  if (mime === 'image/webp') return data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP';
  return false;
}
function remoteWorker(filename, stateDir, request) {
  return new Promise((resolve, reject) => {
    // Dedicated key has a forced command on the media worker. No message data enters shell arguments.
    if (!process.env.WA_MEDIA_SSH_TARGET) return reject(fail('unsupported'));
    const child = spawn('/usr/bin/ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-o', 'IdentitiesOnly=yes',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${path.join(stateDir, 'media-known-hosts')}`,
      '-i', path.join(stateDir, 'media-worker-key'), process.env.WA_MEDIA_SSH_TARGET], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', exceeded = false;
    const timer = setTimeout(() => child.kill('SIGKILL'), 15 * 60 * 1000);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      if (output.length > 2 * 1024 * 1024) { exceeded = true; child.kill('SIGKILL'); }
    });
    child.stderr.resume(); // Never log text, account data, model output or paths from the worker.
    const input = fs.createReadStream(filename);
    child.stdin.on('error', () => {});
    input.on('error', () => child.kill('SIGKILL'));
    child.stdin.write(JSON.stringify(request) + '\n');
    input.pipe(child.stdin);
    child.once('error', () => { clearTimeout(timer); input.destroy(); reject(fail('failed')); });
    child.once('close', code => {
      clearTimeout(timer); input.destroy();
      if (code !== 0 || exceeded) return reject(fail('failed'));
      try {
        const result = JSON.parse(output);
        if (request.operation === 'preview') {
          if (result.mime !== 'image/webp' || typeof result.data !== 'string' || result.data.length > 210000)
            throw new Error('invalid_preview');
        } else if (typeof result.text !== 'string' || !Array.isArray(result.segments) || result.model !== 'faster-whisper-small-int8')
          throw new Error('invalid_result');
        resolve(result);
      } catch { reject(fail('failed')); }
    });
  });
}
class MediaArchive {
  constructor(stateDir, store, connection, options = {}) {
    this.stateDir = stateDir; this.dir = options.mediaDir || process.env.WA_MEDIA_DIR || path.join(stateDir, 'media');
    this.store = store; this.connection = connection;
    this.transcribe = options.transcribe || ((file, language) => remoteWorker(file, stateDir, { language }));
    this.makePreview = options.makePreview || (file => remoteWorker(file, stateDir, { operation: 'preview' }));
    this.minFreeBytes = options.minFreeBytes ?? 2 * 1024 ** 3;
    this.pending = null; this.job = null; this.closed = false;
    this.retiring = new Set(); this.cleaning = false; this.retentionDays = 90;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  message(id) {
    const message = typeof id === 'string' && id.length <= 250 ? this.store.message(id) : null;
    if (!message || message.revoked || !message.has_media) throw fail('missing');
    if (!['image', 'audio', 'ptt', 'document', 'video'].includes(message.type)) throw fail('unsupported');
    if (this.retiring.has(id)) throw fail('busy');
    return message;
  }
  info(id) {
    this.message(id);
    const saved = this.store.media(id);
    if (!saved) return { status: 'not_downloaded' };
    return { original_name: saved.original_name, sha256: saved.sha256, document: saved.document_json ? JSON.parse(saved.document_json) : null, status: saved.status, mime: saved.mime, bytes: saved.bytes, transcript: saved.transcript,
      transcription: saved.transcript_json ? JSON.parse(saved.transcript_json) : null,
      pinned: !!saved.pinned, last_accessed_at: saved.last_accessed_at, purged_at: saved.purged_at,
      original_available: saved.purged_at === null, preview_available: !!saved.preview_filename,
      description: saved.description, description_source: saved.description_source,
      error: saved.error ? 'No se pudo transcribir. Podés volver a intentar.' : null };
  }
  file(id) {
    this.message(id);
    const record = this.store.media(id);
    const name = record && (record.purged_at ? record.preview_filename : record.filename);
    if (!name || !/^[a-f0-9]{64}(?:\.preview)?\.[a-z0-9]+$/.test(name)) throw fail('missing');
    const filename = path.join(this.dir, name);
    try {
      const stat = fs.lstatSync(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(filename) !== path.join(fs.realpathSync(this.dir), name)) throw fail('missing');
    } catch { throw fail('missing'); }
    this.store.touchMedia(id);
    return { filename, mime: record.purged_at ? 'image/webp' : record.mime };
  }
  async prepare(id, { original = false } = {}) {
    this.message(id);
    if (this.closed) throw fail('busy');
    if (!(original && this.store.media(id)?.purged_at)) {
      try { this.file(id); return this.info(id); } catch (error) { if (error.mediaCode !== 'missing') throw error; }
    }
    if (this.pending) {
      if (this.pending.id !== id) throw fail('busy');
      return this.wait(this.pending.promise);
    }
    const promise = this.download(id);
    this.pending = { id, promise };
    promise.finally(() => { this.pending = null; }).catch(() => {});
    return this.wait(promise);
  }
  async wait(promise) {
    let timer;
    try { return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail('timeout')), 90000);
    })]); } finally { clearTimeout(timer); }
  }
  async download(id) {
    if (this.connection.state.status !== 'connected' || !this.connection.client) throw fail('disconnected');
    const client = this.connection.client;
    const message = await client.getMessageById(id);
    if (!message || !message.hasMedia) throw fail('unavailable');
    if (message._data?.isViewOnce) throw fail('unavailable');
    const declaredVideo = message.type === 'video' || (message.type === 'document' &&
      String(message._data?.mimetype || '').toLowerCase().startsWith('video/'));
    const maxBytes = declaredVideo ? MAX_VIDEO_BYTES : MAX_BYTES;
    const stat = await fs.promises.statfs(this.dir);
    if (stat.bavail * stat.bsize < this.minFreeBytes || this.store.mediaBytes() + maxBytes > MAX_ARCHIVE) throw fail('capacity');
    if (Number(message._data?.size) > maxBytes) throw fail('too_large');
    if (declaredVideo && client.pupPage) return this.downloadVideo(id, client, message, maxBytes);
    let media;
    try { media = await downloadMedia(client, message, maxBytes); }
    catch { throw fail('failed'); }
    if (media?.error) throw fail(media.error === 'too_large' ? 'too_large' : 'failed');
    if (!media?.data) throw fail('unavailable');
    if (media.data.length > Math.ceil(maxBytes / 3) * 4) throw fail('too_large');
    const mime = (media.mimetype || '').split(';')[0].trim().toLowerCase();
    const ext = MIME_EXT[mime];
    const documentMime = ['pdf', 'docx', 'xlsx', 'csv', 'txt'].includes(ext);
    const videoMime = mime.startsWith('video/');
    if (!ext || (message.type === 'document' ? !(documentMime || videoMime) :
        message.type === 'video' ? !videoMime :
        message.type === 'image' ? !mime.startsWith('image/') : !mime.startsWith('audio/'))) throw fail('unsupported');
    const data = Buffer.from(media.data, 'base64');
    if (!data.length || data.length > (videoMime ? MAX_VIDEO_BYTES : MAX_BYTES)) throw fail('too_large');
    if (mime.startsWith('image/') && !imageSignature(data, mime)) throw fail('unsupported');
    if (videoMime && !videoSignature(data, mime)) throw fail('unsupported');
    if (message.type === 'document') {
      if (ext === 'pdf' && data.subarray(0, 5).toString() !== '%PDF-') throw fail('unsupported');
      if (['docx', 'xlsx'].includes(ext) && data.subarray(0, 4).toString('hex') !== '504b0304') throw fail('unsupported');
      if (['txt', 'csv'].includes(ext) && (data.includes(0) || data.subarray(0, 2).toString() === 'MZ' || data[0] === 0x7f)) throw fail('unsupported');
    }
    this.message(id); // A revocation can arrive while downloading.
    if (this.closed) throw fail('busy');
    const filename = crypto.createHash('sha256').update(id).digest('hex') + '.' + ext;
    const target = path.join(this.dir, filename);
    await fs.promises.writeFile(target + '.tmp', data, { mode: 0o600 });
    await fs.promises.rename(target + '.tmp', target);
    this.message(id);
    if (this.closed) throw fail('busy');
    this.store.saveMedia(id, { filename, mime, original_name: path.basename(String(media.filename || message._data?.filename || '')).replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 180), bytes: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') });
    return this.info(id);
  }
  async downloadVideo(id, client, message, maxBytes) {
    const token = crypto.randomBytes(16).toString('hex');
    let file, target, temp, renamed = false, committed = false;
    try {
      const media = await client.pupPage.evaluate(downloadMediaInPage, message.id._serialized, maxBytes, token);
      if (media?.error) throw fail(media.error === 'too_large' ? 'too_large' : 'failed');
      if (!media) throw fail('unavailable');
      const mime = String(media.mimetype || '').split(';')[0].trim().toLowerCase();
      if (!mime.startsWith('video/') || !MIME_EXT[mime]) throw fail('unsupported');
      if (!Number.isSafeInteger(media.filesize) || media.filesize < 1 || media.filesize > maxBytes) throw fail('too_large');
      const filename = crypto.createHash('sha256').update(id).digest('hex') + '.' + MIME_EXT[mime];
      target = path.join(this.dir, filename); temp = target + '.tmp';
      file = await fs.promises.open(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o600);
      const hash = crypto.createHash('sha256'); let offset = 0;
      while (offset < media.filesize) {
        this.message(id);
        if (this.closed || this.connection.client !== client) throw fail('disconnected');
        const part = await client.pupPage.evaluate(readTransferChunk, token, offset);
        if (part?.error || typeof part?.data !== 'string' || part.data.length > Math.ceil(1024 * 1024 / 3) * 4) throw fail('failed');
        const data = Buffer.from(part.data, 'base64');
        if (!data.length || data.length > 1024 * 1024 || part.offset !== offset ||
            part.next_offset !== offset + data.length || part.next_offset > media.filesize ||
            part.eof !== (part.next_offset === media.filesize)) throw fail('failed');
        if (offset === 0 && !videoSignature(data, mime)) throw fail('unsupported');
        hash.update(data);
        for (let written = 0; written < data.length;) {
          const result = await file.write(data, written, data.length - written);
          if (!result.bytesWritten) throw fail('failed');
          written += result.bytesWritten;
        }
        offset = part.next_offset;
      }
      await file.close(); file = null;
      this.message(id);
      if (this.closed || this.connection.client !== client) throw fail('disconnected');
      await fs.promises.rename(temp, target); renamed = true;
      this.message(id);
      this.store.saveMedia(id, {filename, mime, bytes:offset, sha256:hash.digest('hex'),
        original_name:path.basename(String(media.filename || message._data?.filename || '')).replace(/[\x00-\x1f\x7f/\\]/g,'_').slice(0,180)});
      committed = true;
      return this.info(id);
    } catch (error) { throw error.mediaCode ? error : fail('failed'); }
    finally {
      if (file) await file.close().catch(() => {});
      if (!committed && temp) await fs.promises.unlink(renamed ? target : temp).catch(() => {});
      await client.pupPage.evaluate(releaseTransfer, token).catch(() => {});
    }
  }
  async image(id) {
    if (this.message(id).type !== 'image') throw fail('unsupported');
    if (this.job || this.cleaning || this.closed) throw fail('busy');
    const file = this.file(id);
    const promise = this.makePreview(file.filename);
    this.job = {id, promise};
    try {
      const result = await promise;
      this.message(id);
      if (this.closed) throw fail('busy');
      return result;
    } finally { this.job = null; }
  }
  async document(id) {
    const message = this.message(id);
    if (message.type !== 'document') throw fail('unsupported');
    const saved = this.store.media(id);
    if (saved?.document_json) { this.store.touchMedia(id); return JSON.parse(saved.document_json); }
    if (this.job || this.cleaning || this.closed) throw fail('busy');
    await this.prepare(id, { original: true });
    if (this.job || this.cleaning || this.closed) throw fail('busy');
    const promise = new Promise((resolve, reject) => {
      const file = this.file(id);
      const child = spawn(process.env.WA_DOCUMENT_PYTHON || 'python3',
        ['-I', '-B', path.join(__dirname, 'documents.py'), file.filename, file.mime], {stdio:['ignore','pipe','ignore']});
      let output = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 25000);
      child.stdout.on('data', chunk => { output += chunk.toString(); if (output.length > 1000000) child.kill('SIGKILL'); });
      child.once('error', () => { clearTimeout(timer); reject(fail('failed')); });
      child.once('close', code => {
        clearTimeout(timer);
        if (code !== 0) return resolve({error:'extraction_limit',text:'',warning:'Original remains downloadable; extraction exceeded safety limits.'});
        try { resolve(JSON.parse(output)); } catch { reject(fail('failed')); }
      });
    });
    this.job = {id, promise};
    try {
      const result = await promise;
      this.message(id);
      if (this.closed) throw fail('busy');
      if (!result.error) this.store.saveDocument(id, result);
      return result;
    } finally { this.job = null; }
  }
  async startTranscription(id, language = 'es') {
    if (!['es', 'en', 'auto'].includes(language)) throw fail('unsupported');
    const message = this.message(id);
    if (!['audio', 'ptt'].includes(message.type)) throw fail('unsupported');
    if (this.closed) throw fail('busy');
    if (this.job) { if (this.job.id === id) return this.info(id); throw fail('busy'); }
    const saved = this.info(id);
    if (saved.status === 'transcribed' && saved.transcription?.requested_language === language) {
      this.store.touchMedia(id); return saved;
    }
    if (this.cleaning) throw fail('busy');
    await this.prepare(id);
    // Recheck after await so concurrent requests cannot start parallel inference.
    if (this.job) { if (this.job.id === id) return this.info(id); throw fail('busy'); }
    this.store.mediaState(id, 'processing');
    const promise = Promise.resolve().then(() => this.transcribe(this.file(id).filename, language)).then(result => {
      this.message(id);
      if (!this.closed) this.store.saveTranscript(id, result);
    }).catch(() => { if (!this.closed) this.store.mediaState(id, 'error', 'transcription_failed'); })
      .finally(() => { this.job = null; });
    this.job = { id, promise };
    return this.info(id);
  }
  async setPinned(id, pinned) {
    this.message(id);
    if (pinned) await this.prepare(id, { original: true });
    this.message(id);
    this.store.pinMedia(id, pinned);
    return this.info(id);
  }
  async describe(id, text, source) {
    this.message(id);
    if (!this.store.media(id)) await this.prepare(id);
    this.store.describeMedia(id, text, source);
    return this.info(id);
  }
  retentionStatus() { return { ...this.store.retentionStats(), days: this.retentionDays, limit_bytes: MAX_ARCHIVE,
    plan: retentionPlan(this), last_run: this.lastRetention || null, running: this.cleaning }; }
  cleanup(options) { return runRetention(this, options); }
  startRetention() {
    const run = () => this.cleanup({ dryRun: false }).then(result => {
      this.lastRetention = { ...result, at: Date.now() };
      console.log(JSON.stringify({ event: 'media_retention', ...result }));
    }).catch(() => console.error(JSON.stringify({ event: 'media_retention_failed' })));
    this.retentionStart = setTimeout(run, 60000); this.retentionStart.unref();
    this.retentionTimer = setInterval(run, 6 * 60 * 60 * 1000); this.retentionTimer.unref();
  }
  close() { this.closed = true; clearTimeout(this.retentionStart); clearInterval(this.retentionTimer); }
}
module.exports = { MediaArchive, ERRORS, MAX_BYTES, MAX_VIDEO_BYTES, imageSignature, videoSignature };

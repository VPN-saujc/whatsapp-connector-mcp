'use strict';
process.umask(0o077);
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { openStore } = require('./store');
const { Connection } = require('./connection');
const { LoginAttempts } = require('./login-attempts');
const { MediaArchive, ERRORS, MAX_BYTES, MAX_VIDEO_BYTES } = require('./media');

function createApp({ connection, store, media, outbound, key, host, port }) {
  const app = express();
  app.disable('x-powered-by');
  const sessions = new Map();
  const temporarySessions = new Map();
  const attempts = new LoginAttempts();
  const hash = text => crypto.createHash('sha256').update(text).digest();
  const expectedKey = hash(key);
  const allowedHosts = new Set([`${host}:${port}`, `127.0.0.1:${port}`, `localhost:${port}`]);
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    if (!allowedHosts.has(req.headers.host)) return res.status(403).json({ error: 'Acceso no permitido.' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.headers.origin !== `http://${req.headers.host}` || req.headers['x-sos-request'] !== '1')
        return res.status(403).json({ error: 'Volvé a abrir la página para continuar.' });
    }
    next();
  });
  app.use('/api/outbound/media-upload',express.json({limit:'300kb'}));
  app.use(express.json({ limit: '32kb' }));
  app.post('/api/login', (req, res) => {
    const now = Date.now();
    const ip = req.socket.remoteAddress;
    if (!attempts.allow(ip)) return res.status(429).json({ error: 'Demasiados intentos. Esperá 10 minutos.' });
    const candidate = typeof req.body?.key === 'string' ? req.body.key : '';
    if (!crypto.timingSafeEqual(expectedKey, hash(candidate)))
      return res.status(401).json({ error: 'La clave no es correcta.' });
    attempts.delete(ip);
    const temporary = req.body?.temporary === true;
    const pool = temporary ? temporarySessions : sessions;
    const maxAge = temporary ? 15 * 60000 : 30 * 86400000;
    for (const [token, expires] of pool) if (expires <= now) pool.delete(token);
    if (pool.size >= 100) pool.delete(pool.keys().next().value);
    const token = crypto.randomBytes(32).toString('hex');
    pool.set(token, now + maxAge);
    res.cookie('sos_wa', token, { httpOnly: true, sameSite: 'strict', maxAge, path: '/' });
    res.json({ ok: true });
  });
  app.use('/api', (req, res, next) => {
    const token = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('sos_wa='))?.slice(7);
    if (!token || (sessions.get(token) || temporarySessions.get(token) || 0) <= Date.now()) return res.status(401).json({ error: 'Ingresá tu clave para abrir el panel.' });
    next();
  });
  app.get('/api/status', (_req, res) => res.json({
    ...connection.snapshot(), account_id:outbound?.actor, ...outbound?.pending?.()
  }));
  app.get('/api/health', async (_req, res) => {
    const health = await require('./health').probe(connection);
    res.json({ ...health, memory: process.memoryUsage(),
      authCache: { sessions: sessions.size, temporarySessions: temporarySessions.size, attempts: attempts.size } });
  });
  // Same authenticated, origin-checked boundary as the panel. No generic send API.
  app.post('/api/outbound/:action', async (req, res) => {
    if (!outbound) return res.status(503).json({error:'outbound_unavailable'});
    try {
      const b = req.body || {};
      if(['group-prepare','group-create','group-status'].includes(req.params.action))
        return res.json(await require('./group-create').handle(outbound,req.params.action,b));
      if(req.params.action==='resolve')return res.json(await require('./resolve-recipient').resolveRecipient(outbound,b.chat_id));
      if(req.params.action==='capabilities')return res.json(outbound.capabilities());
      if(req.params.action==='media-upload')return res.json(outbound.upload(b));
      if(req.params.action==='prepare-media')return res.json(await outbound.prepareMedia(b.recipient,b));
      if(req.params.action==='send-media')return res.json(await outbound.send(b.draft_id,b.explicit_user_request,b.user_instruction,'media'));
      if (req.params.action === 'prepare') return res.json(await outbound.prepare(b.recipient,b.text));
      if (req.params.action === 'send') return res.json(await outbound.send(b.draft_id,b.explicit_user_request,b.user_instruction));
      if (req.params.action === 'status') return res.json(outbound.get(b.draft_id));
      if (req.params.action === 'review') return res.json(outbound.review(
        b.draft_id,b.action,b.explicit_user_request,b.user_instruction));
      return res.status(404).json({error:'unknown_action'});
    } catch (error) {
      const codes = [...require('./resolve-recipient').ERRORS,'invalid_draft','draft_not_found','review_state_mismatch','individual_phone_id_required','not_connected',
        'saved_individual_contact_required','recipient_mismatch','connection_changed','invalid_text','explicit_user_instruction_required','read_only_mode','draft_permission_revoked',...require('./outbound-media').ERRORS,...require('./outbound-recipient').ERRORS];
      res.status(error.message === 'read_only_mode' ? 403 : 400).json({error:codes.includes(error.message) ? error.message : 'outbound_unavailable'});
    }
  });
  app.post('/api/refresh', async (req, res) => {
    const { chatIds = [], since = null } = req.body || {};
    if (!Array.isArray(chatIds) || chatIds.length > 16 ||
        chatIds.some(id => typeof id !== 'string' || !/^[0-9-]+@(lid|c\.us|g\.us)$/.test(id)) ||
        (!chatIds.length && (!Number.isSafeInteger(since) || since < Date.now()/1000 - 7*86400 || since > Date.now()/1000)))
      return res.status(400).json({ error: 'invalid_refresh_scope' });
    try { res.json(await require('./live').refresh(connection, { chatIds, since })); }
    catch (error) { res.status(503).json({ error: 'live_refresh_failed', reason: error.message, live: false }); }
  });
  app.post('/api/connect', (_req, res) => {
    if (connection.busy || ['starting', 'authenticated'].includes(connection.state.status))
      return res.status(409).json({ error: 'La conexión ya está en proceso.' });
    if (connection.state.status === 'connected') return res.json({ ok: true });
    void connection.start();
    res.status(202).json({ ok: true });
  });
  app.post('/api/qr', async (_req, res) => {
    if (connection.busy || ['starting', 'authenticated', 'connected'].includes(connection.state.status))
      return res.status(409).json({ error: 'La conexión está activa o en proceso. Esperá a que termine.' });
    try { await connection.requestQr(); res.status(202).json({ ok: true }); }
    catch { res.status(503).json({ error: 'No se pudo renovar el QR. Reintentá en unos segundos.' }); }
  });
  app.post('/api/logout', (req, res) => {
    const token = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith('sos_wa='))?.slice(7);
    sessions.delete(token);
    temporarySessions.delete(token);
    res.clearCookie('sos_wa', { path: '/' });
    res.json({ ok: true });
  });
  app.get('/api/search', (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (query.length < 2 || query.length > 200) return res.status(400).json({ error: 'Escribí entre 2 y 200 caracteres.' });
    res.json({ messages: store.search(query) });
  });
  app.get('/api/context', (req, res) => {
    const timestamp = Number(req.query.timestamp);
    if (typeof req.query.chat !== 'string' || req.query.chat.length > 100 || !Number.isFinite(timestamp))
      return res.status(400).json({ error: 'Conversación inválida.' });
    res.json({ messages: store.context(req.query.chat, timestamp) });
  });
  app.get('/api/attachments', (req, res) => {
    const { type = '', chat = '', before } = req.query;
    if (typeof type !== 'string' || !['', 'image', 'audio', 'ptt', 'document', 'video'].includes(type) ||
        typeof chat !== 'string' || chat.length > 100 ||
        (before !== undefined && (!Number.isSafeInteger(Number(before)) || Number(before) <= 0)))
      return res.status(400).json({ error: 'Filtro de adjuntos inválido.' });
    const messages = store.attachments({ type, chat, ...(before === undefined ? {} : { before: Number(before) }) });
    res.json({ messages, next: messages.length === 50 ? messages.at(-1).cursor : null });
  });
  app.use('/api/media', (_req, res, next) => {
    if (!media) return res.status(503).json({ error: 'Los adjuntos todavía no están disponibles.' });
    next();
  });
  app.get('/api/media/retention', (_req, res) => res.json(media.retentionStatus()));
  app.post('/api/media/retention/preview', async (_req, res) => res.json(await media.cleanup({ dryRun: true })));
  app.get('/api/media/:id', (req, res) => res.json(media.info(req.params.id)));
  app.post('/api/media/:id/prepare', async (req, res) => res.json(await media.prepare(req.params.id)));
  app.post('/api/media/:id/restore', async (req, res) => res.json(await media.prepare(req.params.id, { original: true })));
  app.post('/api/media/:id/pin', async (req, res) => {
    if (typeof req.body?.pinned !== 'boolean') return res.status(400).json({ error: 'Indicá si querés conservar el original.' });
    res.json(await media.setPinned(req.params.id, req.body.pinned));
  });
  app.post('/api/media/:id/reference', async (req, res) => {
    const { description, source = 'user' } = req.body || {};
    if (typeof description !== 'string' || description.length > 2000 || !['user', 'assistant'].includes(source))
      return res.status(400).json({ error: 'La referencia debe tener hasta 2000 caracteres.' });
    res.json(await media.describe(req.params.id, description.trim(), source));
  });
  app.post('/api/media/:id/transcribe', async (req, res) => {
    const result = await media.startTranscription(req.params.id, req.body?.language || 'es');
    res.status(result.status === 'processing' ? 202 : 200).json(result);
  });
  // Private file operations; no arbitrary paths, URLs, uploads or sending.
  app.post('/api/media/:id/image', async (req, res) => res.json(await media.image(req.params.id)));
  app.post('/api/media/:id/document', async (req, res) => res.json(await media.document(req.params.id)));
  app.get('/api/media/:id/reference', (req, res) => {
    media.message(req.params.id);
    const info = media.info(req.params.id);
    for (const field of ['document', 'transcript', 'transcription']) delete info[field];
    res.json({message: store.fileReference(req.params.id), media: info});
  });
  app.get('/api/media/:id/chunk', (req, res) => {
    const offset = Number(req.query.offset || 0);
    const limit = req.query.limit === undefined ? 192 * 1024 : Number(req.query.limit);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_VIDEO_BYTES)
      return res.status(400).json({error:'invalid_offset'});
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 192 * 1024)
      return res.status(400).json({error:'invalid_chunk_limit'});
    const info = media.info(req.params.id);
    const file = media.file(req.params.id);
    const fd = fs.openSync(file.filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const total = fs.fstatSync(fd).size;
      if (total > (file.mime.startsWith('video/') ? MAX_VIDEO_BYTES : MAX_BYTES) || offset > total)
        return res.status(400).json({error:'invalid_file_size_or_offset'});
      const bytes = Buffer.alloc(Math.min(limit, total - offset));
      const count = fs.readSync(fd, bytes, 0, bytes.length, offset);
      res.json({offset, next_offset:offset+count, total_bytes:total, eof:offset+count===total,
        encoding:'base64', data:bytes.subarray(0,count).toString('base64'), mime:file.mime,
        original_name: info.original_name, sha256:info.original_available ? info.sha256 : null,
        original_available:info.original_available, purged_at:info.purged_at});
    } finally { fs.closeSync(fd); }
  });
  app.get('/api/media/:id/file', (req, res) => {
    const file = media.file(req.params.id);
    res.set({ 'Content-Type': file.mime, 'Content-Disposition': 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox" });
    res.sendFile(file.filename);
  });
  app.use(express.static(path.join(__dirname, 'public'), { etag: false, maxAge: 0 }));
  app.use((error, _req, res, _next) => {
    if (error.mediaCode && ERRORS[error.mediaCode]) {
      const [status, message] = ERRORS[error.mediaCode];
      return res.status(status).json({ error: message });
    }
    console.error(JSON.stringify({ event: 'request_failed', name: error.name }));
    res.status(error.type === 'entity.too.large' ? 413 : 500).json({ error: 'No se pudo completar la operación.' });
  });
  return app;
}

if (require.main === module) {
  const stateDir = process.env.WA_STATE_DIR || path.join(require('node:os').homedir(), '.local/share/whatsapp-connector');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const keyFile = path.join(stateDir, 'access-key');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(24).toString('base64url'), { mode: 0o600 });
  const store = openStore(path.join(stateDir, 'messages.sqlite'));
  const connection = new Connection(stateDir, store);
  const media = new MediaArchive(stateDir, store, connection);
  const outbound = new (require('./outbound').Outbound)(path.join(stateDir,'outbound.sqlite'), connection,
    {canSend:()=>require('./send-policy').readPolicy(process.env.WA_ACCOUNT_ID || 'personal', path.join(stateDir,'permissions')),actor:process.env.WA_ACCOUNT_ID || 'personal',mediaArchive:media});
  const host = process.env.WA_HOST || '127.0.0.1';
  const port = Number(process.env.WA_PORT || 5056);
  const app = createApp({ connection, store, media, outbound, key: fs.readFileSync(keyFile, 'utf8').trim(), host, port });
  const server = app.listen(port, host, () => {
    console.log(JSON.stringify({ event: 'listening', host, port }));
    if (connection.desired) void connection.start();
    media.startRetention();
  });
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    const deadline = setTimeout(() => process.exit(1), 18000);
    deadline.unref();
    server.close();
    media.close();
    await connection.stop();
    outbound.close();
    store.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
module.exports = { createApp };

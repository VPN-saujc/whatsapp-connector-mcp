'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('../store');
const { MediaArchive, MAX_BYTES } = require('../media');
const { createApp } = require('../server');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-media-test-'));
  const store = openStore(path.join(root, 'test.sqlite'));
  const records = new Map();
  let downloads = 0;
  const connection = { state: { status: 'connected' }, client: { getMessageById: async id => records.get(id) } };
  const media = new MediaArchive(root, store, connection, { minFreeBytes: 1024 * 1024, transcribe: async () => ({
    text: 'Reunión mañana a las cinco', segments: [{ start: 0, end: 3, text: 'Reunión mañana a las cinco' }],
    model: 'faster-whisper-small-int8', automatic: true
  }) });
  function add(id, type, mime, data, extras = {}) {
    store.messages([{ id: { _serialized: id }, from: 'test@c.us', timestamp: 10, type, hasMedia: true, body: '' }]);
    records.set(id, { type, hasMedia: true, _data: { size: data.length, ...extras }, downloadMedia: async () => {
      downloads++; return { mimetype: mime, data: data.toString('base64') };
    } });
  }
  t.after(() => { media.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, media, connection, records, add, downloads: () => downloads };
}

test('media caches safe images, rejects oversized/view-once/spoofed images and protects revoked files', async t => {
  const f = fixture(t);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9d8AAAAASUVORK5CYII=', 'base64');
  f.add('photo', 'image', 'image/png', png);
  await Promise.all([f.media.prepare('photo'), f.media.prepare('photo')]);
  assert.equal(f.downloads(), 1);
  assert.deepEqual(fs.readFileSync(f.media.file('photo').filename), png);
  assert.equal(fs.statSync(f.media.file('photo').filename).mode & 0o777, 0o600);
  f.connection.state.status = 'disconnected';
  await f.media.prepare('photo');
  assert.equal(f.downloads(), 1, 'cached images remain available offline');
  f.connection.state.status = 'connected';
  f.add('big', 'image', 'image/png', png, { size: MAX_BYTES + 1 });
  await assert.rejects(f.media.prepare('big'), /too_large/);
  f.add('once', 'image', 'image/png', png, { isViewOnce: true });
  await assert.rejects(f.media.prepare('once'), /unavailable/);
  f.add('spoof', 'image', 'image/png', Buffer.from('<script>bad</script>'));
  await assert.rejects(f.media.prepare('spoof'), /unsupported/);
  f.store.revoke('photo');
  assert.throws(() => f.media.file('photo'), /missing/);
  await assert.rejects(f.media.prepare('../access-key'), /missing/);
});

test('audio transcription is serial, searchable, preserves the original body and suppresses revoked text', async t => {
  const f = fixture(t);
  f.add('audio1', 'ptt', 'audio/ogg; codecs=opus', Buffer.from('OggStest'));
  f.add('audio2', 'audio', 'audio/mpeg', Buffer.from('ID3test'));
  let finish;
  f.media.transcribe = () => new Promise(resolve => { finish = resolve; });
  assert.equal((await f.media.startTranscription('audio1')).status, 'processing');
  await tick();
  await assert.rejects(f.media.startTranscription('audio2'), /busy/);
  finish({ text: 'Reunión mañana a las cinco', segments: [], model: 'faster-whisper-small-int8' });
  await f.media.job.promise;
  assert.equal(f.store.message('audio1').body, '');
  assert.equal(f.store.search('reunion')[0].transcript, 'Reunión mañana a las cinco');
  assert.equal(f.store.attachments({ type: 'audio' }).length, 2);
  assert.equal(f.store.attachments({ type: 'image' }).length, 0);
  const listed = f.store.attachments();
  assert.equal(f.store.attachments({ before: listed[0].cursor }).length, 1);
  f.store.revoke('audio1');
  assert.equal(f.store.search('reunion').length, 0);
  assert.equal(f.store.context('test@c.us', 10).find(m => m.id === 'audio1').transcript, null);
  assert.throws(() => f.media.info('audio1'), /missing/);
});

test('failed transcription is retryable and restarting storage recovers interrupted jobs', async t => {
  const f = fixture(t);
  f.add('audio', 'ptt', 'audio/ogg', Buffer.from('OggStest'));
  f.media.transcribe = async () => { throw new Error('private decoder error'); };
  await f.media.startTranscription('audio');
  await f.media.job?.promise;
  assert.equal(f.media.info('audio').status, 'error');
  assert.doesNotMatch(f.media.info('audio').error, /private/);
  f.store.mediaState('audio', 'processing');
  const reopened = openStore(path.join(f.root, 'test.sqlite'));
  assert.equal(reopened.media('audio').status, 'ready');
  reopened.close();
});

test('attachment APIs require login and origin, and never expose local filenames', async t => {
  const f = fixture(t);
  f.add('audio', 'ptt', 'audio/ogg', Buffer.from('OggStest'));
  const app = createApp({ store: f.store, media: f.media, connection: f.connection,
    key: 'test-only', host: '127.0.0.1', port: 5056 });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (url, options = {}) => new Promise((resolve, reject) => {
    const req = require('node:http').request({ host: '127.0.0.1', port: server.address().port, path: url,
      method: options.method || 'GET', headers: { Host: '127.0.0.1:5056', Origin: 'http://127.0.0.1:5056',
        'X-SOS-Request': '1', 'Content-Type': 'application/json', ...options.headers } }, res => {
      let data = ''; res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, data }));
    });
    req.on('error', reject); req.end(options.body);
  });
  assert.equal((await request('/api/attachments')).status, 401);
  assert.equal((await request('/api/media/retention')).status, 401);
  assert.equal((await request('/api/media/audio/file')).status, 401);
  assert.equal((await request('/api/media/audio/prepare', { method: 'POST', body: '{}' })).status, 401);
  const login = await request('/api/login', { method: 'POST', body: '{"key":"test-only"}' });
  const headers = { Cookie: login.headers['set-cookie'][0].split(';')[0] };
  assert.equal((await request('/api/media/audio/prepare', { method: 'POST', headers: { ...headers, Origin: 'http://evil.test' }, body: '{}' })).status, 403);
  const prepared = await request('/api/media/audio/prepare', { method: 'POST', headers, body: '{}' });
  assert.equal(prepared.status, 200);
  assert.doesNotMatch(prepared.data, /filename|stateDir/);
  assert.match(JSON.parse(prepared.data).sha256, /^[a-f0-9]{64}$/);
  const file = await request('/api/media/audio/file', { headers });
  assert.equal(file.status, 200);
  assert.equal(file.data, 'OggStest');
  assert.match(file.headers['cache-control'], /no-store/);
  assert.equal((await request('/api/attachments?type=executable', { headers })).status, 400);
  assert.equal((await request('/api/media/audio/pin', { method: 'POST', headers, body: '{"pinned":"yes"}' })).status, 400);
  const pin = await request('/api/media/audio/pin', { method: 'POST', headers, body: '{"pinned":true}' });
  assert.equal(JSON.parse(pin.data).pinned, true);
  const note = await request('/api/media/audio/reference', { method: 'POST', headers,
    body: JSON.stringify({ description: 'Repuesto de bicicleta', source: 'user' }) });
  assert.equal(note.status, 200);
  assert.equal(f.store.search('bicicleta')[0].id, 'audio');
  const retention = await request('/api/media/retention', { headers });
  assert.equal(JSON.parse(retention.data).pinned, 1);
  const preview = await request('/api/media/retention/preview', { method: 'POST', headers, body: '{}' });
  assert.equal(JSON.parse(preview.data).dry_run, true);
});

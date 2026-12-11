'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { openStore } = require('../store');
const { MediaArchive } = require('../media');
const DAY = 86400000;
const webp = Buffer.from('RIFFxxxxWEBPpreview');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-retention-'));
  const store = openStore(path.join(root, 'test.sqlite'));
  const archive = new MediaArchive(root, store, { state: { status: 'disconnected' } }, {
    minFreeBytes: 0, makePreview: async () => ({ mime: 'image/webp', data: webp.toString('base64') }) });
  const now = Date.now() + 91 * DAY;
  function add(id, type, transcript = '') {
    store.messages([{ id: { _serialized: id }, from: 'test@c.us', timestamp: 123, type, hasMedia: true }]);
    const name = crypto.createHash('sha256').update(id).digest('hex') + (type === 'image' ? '.jpg' : '.ogg');
    const file = path.join(archive.dir, name);
    fs.writeFileSync(file, Buffer.alloc(10000), { mode: 0o600 });
    store.saveMedia(id, { filename: name, mime: type === 'image' ? 'image/jpeg' : 'audio/ogg', bytes: 10000, sha256: 'test' });
    if (transcript) store.saveTranscript(id, { text: transcript, segments: [], requested_language: 'es' });
    return file;
  }
  t.after(() => { archive.close(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store, archive, now, add };
}

test('dry run does not touch files; expiry preserves pins, recent files and untranscribed audio', async t => {
  const f = fixture(t);
  const old = f.add('old', 'ptt', 'Cita mañana a las cinco');
  const pinned = f.add('pinned', 'ptt', 'Conservar esta nota');
  const recent = f.add('recent', 'ptt', 'Audio reciente');
  const pending = f.add('pending', 'ptt');
  f.store.pinMedia('pinned', true);
  f.store.touchMedia('recent', f.now);
  const dry = await f.archive.cleanup({ now: f.now });
  assert.equal(dry.candidates, 1); assert.equal(dry.awaiting_transcript, 1);
  assert.ok(fs.existsSync(old));
  const result = await f.archive.cleanup({ dryRun: false, now: f.now });
  assert.equal(result.retired, 1); assert.equal(result.failed, 0);
  assert.equal(fs.existsSync(old), false);
  for (const file of [pinned, recent, pending]) assert.ok(fs.existsSync(file));
  assert.equal(f.store.search('cita')[0].id, 'old');
  assert.equal(f.store.context('test@c.us', 123).find(m => m.id === 'old').transcript, 'Cita mañana a las cinco');
  assert.equal(f.store.retentionStats().bytes, 30000);
  assert.equal((await f.archive.startTranscription('old', 'es')).status, 'transcribed', 'saved transcript does not require redownload');
});

test('image retirement writes preview first, preserves searchable descriptions and exposes reduced file', async t => {
  const f = fixture(t);
  const original = f.add('photo', 'image');
  f.store.describeMedia('photo', 'Factura del repuesto de la bicicleta', 'assistant');
  const result = await f.archive.cleanup({ dryRun: false, now: f.now });
  assert.equal(result.retired, 1); assert.equal(result.failed, 0);
  assert.equal(fs.existsSync(original), false);
  const info = f.archive.info('photo');
  assert.equal(info.original_available, false); assert.equal(info.preview_available, true);
  assert.equal(f.store.search('bicicleta')[0].description_source, 'assistant');
  const reduced = f.archive.file('photo');
  assert.equal(reduced.mime, 'image/webp'); assert.deepEqual(fs.readFileSync(reduced.filename), webp);
  assert.equal(f.store.mediaBytes(), webp.length);
  assert.equal((await f.archive.prepare('photo')).original_available, false, 'preview works without WhatsApp');
});

test('preview errors and symlinks never cause original or external file deletion', async t => {
  const f = fixture(t);
  const image = f.add('photo', 'image');
  f.archive.makePreview = async () => { throw new Error('worker unavailable'); };
  let result = await f.archive.cleanup({ dryRun: false, now: f.now });
  assert.equal(result.retired, 0); assert.equal(result.failed, 1); assert.ok(fs.existsSync(image));
  const audio = f.add('audio', 'ptt', 'Texto guardado');
  const external = path.join(f.root, 'external'); fs.writeFileSync(external, 'safe');
  fs.unlinkSync(audio); fs.symlinkSync(external, audio);
  result = await f.archive.cleanup({ dryRun: false, now: f.now });
  assert.equal(result.retired, 0); assert.equal(fs.readFileSync(external, 'utf8'), 'safe');
});

test('access or pinning while a preview is generated prevents retirement', async t => {
  const f = fixture(t);
  const touched = f.add('touched', 'image');
  const pinned = f.add('pinned', 'image');
  f.archive.makePreview = async file => {
    if (file === touched) f.store.touchMedia('touched', f.now);
    if (file === pinned) f.store.pinMedia('pinned', true);
    return { mime: 'image/webp', data: webp.toString('base64') };
  };
  const result = await f.archive.cleanup({ dryRun: false, now: f.now });
  assert.equal(result.retired, 0); assert.equal(result.skipped, 2);
  assert.ok(fs.existsSync(touched)); assert.ok(fs.existsSync(pinned));
});

test('reference-only records survive reopening and a failed restore; notes cannot revive revoked content', async t => {
  const f = fixture(t);
  f.add('audio', 'ptt', 'Entrega el viernes');
  f.store.describeMedia('audio', 'Acuerdo de entrega', 'user');
  await f.archive.cleanup({ dryRun: false, now: f.now });
  await assert.rejects(f.archive.prepare('audio'), /disconnected/);
  assert.equal(f.archive.info('audio').transcript, 'Entrega el viernes');
  const reopened = openStore(path.join(f.root, 'test.sqlite'));
  assert.equal(reopened.search('acuerdo')[0].id, 'audio'); reopened.close();
  f.store.revoke('audio');
  assert.equal(f.store.search('acuerdo').length, 0);
  assert.equal(f.store.context('test@c.us', 123)[0].description, null);
});

test('active jobs skip cleanup; cutoff is based on last access instead of message age', async t => {
  const f = fixture(t);
  const file = f.add('audio', 'ptt', 'Nota');
  assert.equal((await f.archive.cleanup({ now: Date.now() })).candidates, 0);
  f.archive.job = { id: 'audio' };
  assert.equal((await f.archive.cleanup({ dryRun: false, now: f.now })).skipped_busy, true);
  assert.ok(fs.existsSync(file)); f.archive.job = null;
});

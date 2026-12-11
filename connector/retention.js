'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const DAY = 86400000;
const MAX_PREVIEW = 150 * 1024;
function canRetire(record) {
  return record.mime.startsWith('image/') || record.mime.startsWith('video/') || ['application/pdf', 'text/plain', 'text/csv', 'application/csv',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'].includes(record.mime) || (record.mime.startsWith('audio/') &&
    record.status === 'transcribed' && record.transcript.trim().length > 0);
}
function retentionPlan(archive, now = Date.now()) {
  return archive.store.retentionSummary(now - archive.retentionDays * DAY);
}
async function safeFile(root, name, { allowMissing = false } = {}) {
  if (!/^[a-f0-9]{64}(?:\.preview)?\.[a-z0-9]+$/.test(name || '')) throw new Error('unsafe_filename');
  const target = path.resolve(root, name);
  if (path.dirname(target) !== root) throw new Error('unsafe_path');
  try {
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || await fs.realpath(target) !== target) throw new Error('unsafe_file');
  } catch (error) { if (!allowMissing || error.code !== 'ENOENT') throw error; }
  return target;
}
async function runRetention(archive, { dryRun = true, now = Date.now(), limit = 25 } = {}) {
  const plan = retentionPlan(archive, now);
  if (dryRun) return { dry_run: true, ...plan };
  if (archive.closed || archive.cleaning || archive.pending || archive.job) return { skipped_busy: true, retired: 0 };
  archive.cleaning = true;
  const report = { dry_run: false, retired: 0, freed_bytes: 0, skipped: 0, failed: 0 };
  try {
    const root = await fs.realpath(archive.dir);
    const cutoff = now - archive.retentionDays * DAY;
    for (const candidate of archive.store.retentionCandidates(cutoff, limit)) {
      if (archive.closed || archive.job || archive.pending) break;
      try {
        let record = archive.store.media(candidate.message_id);
        const expectedHash = crypto.createHash('sha256').update(candidate.message_id).digest('hex');
        if (!record.filename.startsWith(expectedHash + '.')) throw new Error('filename_mismatch');
        const eligible = r => r && !r.pinned && !r.purged_at && r.last_accessed_at <= cutoff && canRetire(r);
        if (!eligible(record)) { report.skipped++; continue; }
        const original = await safeFile(root, record.filename, { allowMissing: true });
        let previewAdded = 0;
        if (record.mime.startsWith('image/')) {
          let validPreview = false;
          if (record.preview_filename) {
            if (record.preview_filename !== expectedHash + '.preview.webp') throw new Error('preview_mismatch');
            const previous = await safeFile(root, record.preview_filename, { allowMissing: true });
            try {
              const data = await fs.readFile(previous);
              validPreview = data.length === record.preview_bytes && data.length > 12 && data.length <= MAX_PREVIEW &&
                data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP';
            } catch {}
          }
          if (!validPreview) {
            // This uses the same worker lock as transcription. Never delete before it succeeds.
            const result = await archive.makePreview(original);
            const data = Buffer.from(result.data, 'base64');
            if (data.length === 0 || data.length > MAX_PREVIEW || data.subarray(0, 4).toString() !== 'RIFF' ||
                data.subarray(8, 12).toString() !== 'WEBP') throw new Error('invalid_preview');
            if (archive.closed) break;
            const previewName = record.filename.split('.')[0] + '.preview.webp';
            const preview = await safeFile(root, previewName, { allowMissing: true });
            await fs.writeFile(preview + '.tmp', data, { mode: 0o600, flag: 'w' });
            await fs.rename(preview + '.tmp', preview);
            archive.store.savePreview(record.message_id, previewName, data.length);
            previewAdded = data.length;
          }
        }
        record = archive.store.media(candidate.message_id);
        if (!eligible(record) || archive.closed || archive.job || archive.pending) { report.skipped++; continue; }
        // Serialize file opening/pinning with unlink, and recheck eligibility after slow work.
        archive.retiring.add(record.message_id);
        try {
          await fs.unlink(await safeFile(root, record.filename, { allowMissing: true })).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (!archive.closed) archive.store.purgeMedia(record.message_id, now);
          report.retired++; report.freed_bytes += Math.max(0, record.bytes - previewAdded);
        } finally { archive.retiring.delete(record.message_id); }
      } catch { report.failed++; }
    }
  } finally { archive.cleaning = false; }
  return report;
}
module.exports = { retentionPlan, runRetention, safeFile, MAX_PREVIEW };

'use strict';
const { DatabaseSync } = require('node:sqlite');

function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, is_group INTEGER NOT NULL DEFAULT 0,
      synced_at INTEGER, sync_error INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, author TEXT, from_me INTEGER NOT NULL,
      timestamp INTEGER NOT NULL, type TEXT, body TEXT NOT NULL, has_media INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS messages_chat_time ON messages(chat_id, timestamp);
    CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(
      body, content='messages', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO message_search(rowid,body) VALUES(new.rowid,new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO message_search(message_search,rowid,body) VALUES('delete',old.rowid,old.body);
      INSERT INTO message_search(rowid,body) VALUES(new.rowid,new.body);
    END;
    CREATE TABLE IF NOT EXISTS media (
      message_id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime TEXT NOT NULL,
      bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, stored_at INTEGER NOT NULL,
      transcript TEXT NOT NULL DEFAULT '', transcript_json TEXT,
      status TEXT NOT NULL DEFAULT 'ready', error TEXT
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS media_search USING fts5(
      transcript, content='media', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
    );
    CREATE TRIGGER IF NOT EXISTS media_ai AFTER INSERT ON media BEGIN
      INSERT INTO media_search(rowid,transcript) VALUES(new.rowid,new.transcript);
    END;
    CREATE TRIGGER IF NOT EXISTS media_au AFTER UPDATE ON media BEGIN
      INSERT INTO media_search(media_search,rowid,transcript) VALUES('delete',old.rowid,old.transcript);
      INSERT INTO media_search(rowid,transcript) VALUES(new.rowid,new.transcript);
    END;
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(media)').all().map(c => c.name));
  for (const [name, type] of Object.entries({ last_accessed_at: 'INTEGER', pinned: 'INTEGER NOT NULL DEFAULT 0',
    purged_at: 'INTEGER', preview_filename: 'TEXT', preview_bytes: 'INTEGER NOT NULL DEFAULT 0',
    description: "TEXT NOT NULL DEFAULT ''", description_source: 'TEXT', original_name: "TEXT NOT NULL DEFAULT ''", document_json: 'TEXT' })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE media ADD COLUMN ${name} ${type}`);
  }
  db.exec(`UPDATE media SET last_accessed_at=stored_at WHERE last_accessed_at IS NULL;
    CREATE INDEX IF NOT EXISTS media_retention ON media(pinned,purged_at,last_accessed_at);
    DROP TRIGGER IF EXISTS media_au;
    CREATE TRIGGER media_au AFTER UPDATE OF transcript ON media BEGIN
      INSERT INTO media_search(media_search,rowid,transcript) VALUES('delete',old.rowid,old.transcript);
      INSERT INTO media_search(rowid,transcript) VALUES(new.rowid,new.transcript);
    END;
    CREATE VIRTUAL TABLE IF NOT EXISTS media_reference_search USING fts5(
      description, content='media', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2');
    CREATE TRIGGER IF NOT EXISTS media_reference_ai AFTER INSERT ON media BEGIN
      INSERT INTO media_reference_search(rowid,description) VALUES(new.rowid,new.description);
    END;
    CREATE TRIGGER IF NOT EXISTS media_reference_au AFTER UPDATE OF description ON media BEGIN
      INSERT INTO media_reference_search(media_reference_search,rowid,description) VALUES('delete',old.rowid,old.description);
      INSERT INTO media_reference_search(rowid,description) VALUES(new.rowid,new.description);
    END;`);
  if (!columns.has('description')) db.exec("INSERT INTO media_reference_search(media_reference_search) VALUES('rebuild')");
  // A terminated job can be retried; never leave an attachment stuck in processing.
  db.prepare("UPDATE media SET status='ready',error='interrupted' WHERE status='processing'").run();
  const mediaFields = 'a.transcript,a.status AS media_status,a.mime AS media_mime,a.pinned,a.purged_at,a.description,a.description_source,a.original_name';
  const saveChat = db.prepare(`INSERT INTO chats(id,name,is_group) VALUES(?,?,?)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,is_group=excluded.is_group`);
  const saveMessage = db.prepare(`INSERT INTO messages
    (id,chat_id,author,from_me,timestamp,type,body,has_media) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET body=CASE WHEN messages.revoked=1 THEN '' ELSE excluded.body END,
      type=excluded.type,has_media=excluded.has_media`);
  const saveBatch = messages => {
    db.exec('BEGIN IMMEDIATE');
    try {
    for (const m of messages) {
      if (!m.id?._serialized || m.isStatus || m.from === 'status@broadcast') continue;
      const chatId = m.fromMe ? m.to : m.from;
      if (!chatId || chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast')) continue;
      saveMessage.run(m.id._serialized, chatId, m.author || m.from || '', +!!m.fromMe,
        m.timestamp || 0, m.type || 'unknown', m.body || '', +!!m.hasMedia);
    }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return {
    chat(c) { saveChat.run(c.id._serialized, c.name || c.id._serialized, +!!c.isGroup); },
    messages: saveBatch,
    edit(id, body) { db.prepare('UPDATE messages SET body=? WHERE id=? AND revoked=0').run(body || '', id); },
    revoke(id) { db.prepare("UPDATE messages SET body='',revoked=1 WHERE id=?").run(id); },
    synced(id, failed = false) {
      db.prepare('UPDATE chats SET synced_at=?,sync_error=? WHERE id=?').run(Date.now(), +failed, id);
    },
    stats() {
      return {
        ...db.prepare('SELECT count(*) AS messages,max(timestamp) AS lastMessage FROM messages').get(),
        ...db.prepare('SELECT count(*) AS chats,coalesce(sum(is_group),0) AS groups FROM chats').get()
      };
    },
    message(id) { return db.prepare('SELECT * FROM messages WHERE id=?').get(id); },
    media(id) { return db.prepare('SELECT * FROM media WHERE message_id=?').get(id); },
    saveMedia(id, file) {
      const now = Date.now();
      db.prepare(`INSERT INTO media(message_id,filename,mime,bytes,sha256,stored_at,last_accessed_at,original_name) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(message_id) DO UPDATE SET filename=excluded.filename,mime=excluded.mime,
        bytes=excluded.bytes,sha256=excluded.sha256,stored_at=excluded.stored_at,
        document_json=CASE WHEN media.sha256=excluded.sha256 THEN media.document_json ELSE NULL END,
        last_accessed_at=excluded.last_accessed_at,original_name=excluded.original_name,purged_at=NULL`).run(
        id, file.filename, file.mime, file.bytes, file.sha256, now, now, file.original_name || '');
    },
    saveDocument(id, result) {
      db.prepare('UPDATE media SET document_json=? WHERE message_id=?').run(JSON.stringify(result), id);
    },
    fileReference(id) {
      return db.prepare(`SELECT m.id,m.chat_id,coalesce(c.name,m.chat_id) AS chat_name,m.author,
        m.from_me,m.timestamp,m.type,m.body,m.revoked FROM messages m LEFT JOIN chats c ON c.id=m.chat_id WHERE m.id=?`).get(id);
    },
    mediaState(id, status, error = null) {
      db.prepare('UPDATE media SET status=?,error=? WHERE message_id=?').run(status, error, id);
    },
    saveTranscript(id, result) {
      db.prepare("UPDATE media SET transcript=?,transcript_json=?,status='transcribed',error=NULL WHERE message_id=?")
        .run(result.text, JSON.stringify(result), id);
    },
    touchMedia(id, now = Date.now()) {
      db.prepare('UPDATE media SET last_accessed_at=? WHERE message_id=? AND last_accessed_at<?').run(now, id, now - 60000);
    },
    pinMedia(id, pinned) { db.prepare('UPDATE media SET pinned=? WHERE message_id=?').run(+pinned, id); },
    describeMedia(id, text, source) {
      db.prepare('UPDATE media SET description=?,description_source=? WHERE message_id=?').run(text, source, id);
    },
    savePreview(id, filename, bytes) {
      db.prepare('UPDATE media SET preview_filename=?,preview_bytes=? WHERE message_id=?').run(filename, bytes, id);
    },
    purgeMedia(id, now) { db.prepare('UPDATE media SET purged_at=? WHERE message_id=?').run(now, id); },
    retentionCandidates(cutoff, limit = 25) {
      return db.prepare(`SELECT a.message_id FROM media a JOIN messages m ON m.id=a.message_id
        WHERE a.pinned=0 AND a.purged_at IS NULL AND a.last_accessed_at<=?
        AND a.status!='processing' AND m.revoked=0
        AND (a.mime LIKE 'image/%' OR a.mime LIKE 'video/%' OR m.type='document' OR (a.mime LIKE 'audio/%' AND a.status='transcribed' AND length(trim(a.transcript))>0))
        ORDER BY a.last_accessed_at LIMIT ?`).all(cutoff, limit);
    },
    retentionSummary(cutoff) {
      return db.prepare(`WITH expired AS (
        SELECT a.bytes,a.preview_filename,a.mime,
          (a.mime LIKE 'image/%' OR a.mime LIKE 'video/%' OR m.type='document' OR (a.mime LIKE 'audio/%' AND a.status='transcribed' AND length(trim(a.transcript))>0)) AS eligible
        FROM media a JOIN messages m ON m.id=a.message_id
        WHERE a.pinned=0 AND a.purged_at IS NULL AND a.last_accessed_at<=? AND a.status!='processing' AND m.revoked=0
      ) SELECT coalesce(sum(eligible),0) AS candidates,
        coalesce(sum(CASE WHEN eligible THEN bytes ELSE 0 END),0) AS original_bytes,
        coalesce(sum(NOT eligible),0) AS awaiting_transcript,
        coalesce(sum(eligible AND mime LIKE 'image/%' AND preview_filename IS NULL),0) AS images_needing_preview FROM expired`).get(cutoff);
    },
    retentionStats() {
      return db.prepare(`SELECT count(*) AS "references",coalesce(sum(pinned),0) AS pinned,
        coalesce(sum(purged_at IS NOT NULL),0) AS retired_originals,
        coalesce(sum(CASE WHEN purged_at IS NULL THEN bytes ELSE 0 END + preview_bytes),0) AS bytes
        FROM media`).get();
    },
    mediaBytes() { return this.retentionStats().bytes; },
    attachments({ type = '', chat = '', before = Number.MAX_SAFE_INTEGER } = {}) {
      if (!['', 'image', 'audio', 'ptt', 'document', 'video'].includes(type)) return [];
      return db.prepare(`SELECT m.*,m.rowid AS cursor,coalesce(c.name,m.chat_id) AS chat_name,${mediaFields}
        FROM messages m LEFT JOIN chats c ON c.id=m.chat_id LEFT JOIN media a ON a.message_id=m.id
        WHERE m.rowid<? AND m.revoked=0 AND m.has_media=1 AND m.type IN ('image','audio','ptt','document','video')
        AND (?='' OR m.type=? OR (?='audio' AND m.type='ptt') OR (?='video' AND a.mime LIKE 'video/%')) AND (?='' OR m.chat_id=?)
        ORDER BY m.rowid DESC LIMIT 50`).all(before, type, type, type, type, chat, chat);
    },
    search(query) {
      const terms = query.match(/[\p{L}\p{N}]+/gu) || [];
      if (!terms.length) return [];
      const match = terms.slice(0, 12).map(t => '"' + t + '"').join(' AND ');
      return db.prepare(`WITH matches AS (
        SELECT rowid AS message_rowid FROM message_search WHERE message_search MATCH ?
        UNION SELECT m.rowid FROM media_search s JOIN media a ON a.rowid=s.rowid
          JOIN messages m ON m.id=a.message_id WHERE media_search MATCH ?
        UNION SELECT m.rowid FROM media_reference_search s JOIN media a ON a.rowid=s.rowid
          JOIN messages m ON m.id=a.message_id WHERE media_reference_search MATCH ?
      ) SELECT m.*,coalesce(c.name,m.chat_id) AS chat_name,${mediaFields}
        FROM matches s JOIN messages m ON m.rowid=s.message_rowid LEFT JOIN chats c ON c.id=m.chat_id
        LEFT JOIN media a ON a.message_id=m.id
        WHERE m.revoked=0 ORDER BY m.timestamp DESC LIMIT 50`).all(match, match, match);
    },
    context(chatId, timestamp) {
      const fields = `m.*,CASE WHEN m.revoked=0 THEN a.transcript END AS transcript,
        CASE WHEN m.revoked=0 THEN a.description END AS description,
        a.description_source,a.pinned,a.purged_at,a.status AS media_status,a.mime AS media_mime`;
      const before = db.prepare(`SELECT ${fields} FROM messages m LEFT JOIN media a ON a.message_id=m.id
        WHERE chat_id=? AND timestamp<=? ORDER BY timestamp DESC LIMIT 15`).all(chatId, timestamp).reverse();
      const after = db.prepare(`SELECT ${fields} FROM messages m LEFT JOIN media a ON a.message_id=m.id
        WHERE chat_id=? AND timestamp>? ORDER BY timestamp LIMIT 15`).all(chatId, timestamp);
      return [...before, ...after];
    },
    close() { db.close(); }
  };
}
module.exports = { openStore };

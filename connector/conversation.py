"""Read-only conversation retrieval joining phone and LID identities using message evidence."""
from datetime import datetime
import re
from zoneinfo import ZoneInfo

CHAT_ID = re.compile(r'^[0-9-]+@(lid|c\.us|g\.us)$')
REMOTE_ID = re.compile(r'^(?:true|false)_([0-9-]+@(lid|c\.us|g\.us))_')


def related_chat_ids(db, chat_id):
    """Only join identities observed together in a stored message, never by contact name."""
    related = {chat_id}
    pending = [chat_id]
    while pending:
        current = pending.pop()
        discovered = set()
        if CHAT_ID.fullmatch(current):
            # Prefix GLOB on the message primary key avoids scanning all conversation text.
            discovered.update(row['chat_id'] for row in db.execute(
                'SELECT DISTINCT chat_id FROM messages WHERE id GLOB ? OR id GLOB ?',
                ('true_' + current + '_*', 'false_' + current + '_*')))
        # This lookup uses messages_chat_time and inspects identifiers only.
        for row in db.execute('SELECT id FROM messages WHERE chat_id=?', (current,)):
            match = REMOTE_ID.match(row['id'])
            if match:
                discovered.add(match.group(1))
        for alias in discovered - related:
            if not CHAT_ID.fullmatch(alias):
                continue
            if len(related) >= 16:
                raise ValueError('too_many_chat_aliases')
            related.add(alias)
            pending.append(alias)
    return sorted(related)


def find_chat(db, value):
    rows = [dict(row) for row in db.execute('SELECT id,name,is_group FROM chats')]
    exact = [row for row in rows if row['id'] == value or row['name'].casefold() == value.casefold()]
    candidates = exact or [row for row in rows if value.casefold() in row['name'].casefold()]
    if len(candidates) != 1:
        return {'error': 'ambiguous_chat' if candidates else 'chat_not_found', 'candidates': candidates[:50]}
    return candidates[0]


def conversation_messages(db, chat_id, *, limit=25, anchor=None):
    if not 1 <= limit <= 100:
        raise ValueError('invalid_limit')
    family = related_chat_ids(db, chat_id)
    placeholders = ','.join('?' for _ in family)
    fields = """m.*,CASE WHEN m.revoked=0 THEN a.transcript END AS transcript,
        CASE WHEN m.revoked=0 THEN a.description END AS description,
        a.description_source,a.status AS media_status,a.pinned,a.purged_at"""
    base = 'SELECT ' + fields + ' FROM messages m LEFT JOIN media a ON a.message_id=m.id WHERE m.chat_id IN (' + placeholders + ')'
    if anchor is None:
        rows = list(reversed(db.execute(base + ' ORDER BY m.timestamp DESC,m.rowid DESC LIMIT ?', (*family, limit)).fetchall()))
    else:
        # rowid makes equal-timestamp ordering deterministic and retains the anchor.
        timestamp, rowid = anchor
        rows = list(reversed(db.execute(base + ' AND (m.timestamp<? OR (m.timestamp=? AND m.rowid<=?))'
            ' ORDER BY m.timestamp DESC,m.rowid DESC LIMIT ?', (*family, timestamp, timestamp, rowid, limit)).fetchall()))
        rows += db.execute(base + ' AND (m.timestamp>? OR (m.timestamp=? AND m.rowid>?))'
            ' ORDER BY m.timestamp,m.rowid LIMIT ?', (*family, timestamp, timestamp, rowid, limit)).fetchall()
    messages = []
    for row in rows:
        item = dict(row)
        item['date_guatemala'] = datetime.fromtimestamp(item['timestamp'], ZoneInfo('America/Guatemala')).isoformat()
        messages.append(item)
    total = db.execute('SELECT count(*) FROM messages WHERE chat_id IN (' + placeholders + ')', family).fetchone()[0]
    return {'chat_ids': family, 'saved_messages_in_conversation': total, 'messages': messages,
            'coverage': 'Available archive only; omitted messages, quoted replies or media may change interpretation.'}


def recent_conversation(db, value, limit=25):
    chat = find_chat(db, value)
    if 'error' in chat:
        return chat
    return {'chat': chat, **conversation_messages(db, chat['id'], limit=limit)}


def message_context(db, message_id, limit=15):
    message = db.execute('SELECT rowid,chat_id,timestamp FROM messages WHERE id=?', (message_id,)).fetchone()
    if message is None:
        return {'error': 'message_missing'}
    return conversation_messages(db, message['chat_id'], limit=limit, anchor=(message['timestamp'], message['rowid']))

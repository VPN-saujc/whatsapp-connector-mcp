"""Local assistant CLI; never prints the access key or executes message content.

Examples: media-tool.py chats 'Nombre'; media-tool.py list --chat CHAT_ID --type audio
          media-tool.py fetch MESSAGE_ID; media-tool.py transcribe MESSAGE_ID
          media-tool.py info MESSAGE_ID; media-tool.py context MESSAGE_ID
"""
import argparse
import atexit
import http.cookiejar
import json
import os
from pathlib import Path
import sqlite3
import sys
import urllib.error
import urllib.parse
import urllib.request
from conversation import recent_conversation, message_context, related_chat_ids
from datetime import datetime
from zoneinfo import ZoneInfo
import time

ROOT = Path(os.environ.get('WA_STATE_DIR', Path.home() / '.local/share/whatsapp-connector'))
BASE = os.environ.get('WA_PANEL_URL', 'http://127.0.0.1:5056')


def main():
    parser = argparse.ArgumentParser(description='Consultar adjuntos personales de WhatsApp a pedido.')
    parser.add_argument('command', choices=['chats', 'list', 'fetch', 'transcribe', 'info', 'context', 'search',
                                           'pin', 'unpin', 'reference', 'retention', 'restore', 'recent', 'inbox'])
    parser.add_argument('value', nargs='?', default='')
    parser.add_argument('--chat', default='')
    parser.add_argument('--type', choices=['audio', 'image', 'ptt', ''], default='')
    parser.add_argument('--before', type=int)
    parser.add_argument('--language', choices=['es', 'en', 'auto'], default='es')
    parser.add_argument('--note-file', help='UTF-8 description file; avoids putting private text in shell arguments')
    parser.add_argument('--limit', type=int, default=25)
    parser.add_argument('--cached', action='store_true', help='Explicit historical/offline query; never current evidence')
    parser.add_argument('--hours', type=float, default=24)
    args = parser.parse_args()
    if not 0 < args.hours <= 168:
        raise ValueError('invalid_hours')
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def request(url, body=None, timeout=100):
        req = urllib.request.Request(BASE + url, data=None if body is None else json.dumps(body).encode(),
            headers={'Content-Type': 'application/json', 'Origin': BASE, 'X-SOS-Request': '1'})
        with opener.open(req, timeout=timeout) as response:
            return json.load(response)
    def refresh_scope(scope):
        return request('/api/refresh', scope)

    def login():
        request('/api/login', {'temporary': True, 'key': (ROOT / 'access-key').read_text().strip()}, timeout=15)
        def logout():
            try:
                request('/api/logout', {}, timeout=3)
            except (OSError, ValueError):
                pass
        atexit.register(logout)

    with sqlite3.connect('file:' + str(ROOT / 'messages.sqlite') + '?mode=ro', uri=True) as db:
        db.row_factory = sqlite3.Row
        if args.command in ('recent', 'context', 'inbox'):
            since = int(time.time() - args.hours * 3600)
            if args.command == 'inbox':
                scope = {'since': since}
            else:
                result = recent_conversation(db, args.value, args.limit) if args.command == 'recent' else message_context(db, args.value, min(args.limit, 50))
                if 'error' in result:
                    print(json.dumps(result, ensure_ascii=False))
                    return
                scope = {'chatIds': result['chat_ids']}
            if not args.cached:
                login()
            freshness = {'live': False, 'mode': 'explicit_cache'} if args.cached else refresh_scope(scope)
            if args.command == 'inbox':
                rows = db.execute('SELECT m.*,c.name AS chat_name FROM messages m LEFT JOIN chats c ON c.id=m.chat_id WHERE m.timestamp>=? ORDER BY m.timestamp,m.rowid', (since,)).fetchall()
                messages = []
                for row in rows:
                    item = dict(row)
                    if item['type'] == 'location':
                        item['body'] = '[location]'
                    if item['revoked']:
                        item['body'] = '[revoked]'
                    if not item['chat_name']:
                        ids = related_chat_ids(db, item['chat_id'])
                        names = db.execute('SELECT name FROM chats WHERE id IN (' + ','.join('?' for _ in ids) + ')', ids).fetchall()
                        item['chat_name'] = names[0][0] if names else item['chat_id']
                    item['date_guatemala'] = datetime.fromtimestamp(item['timestamp'], ZoneInfo('America/Guatemala')).isoformat()
                    messages.append(item)
                result = {'since': since, 'messages': messages}
            else:
                result = recent_conversation(db, args.value, args.limit) if args.command == 'recent' else message_context(db, args.value, min(args.limit, 50))
            result['freshness'] = freshness
            print(json.dumps(result, ensure_ascii=False))
            return
        if args.command == 'chats':
            rows = db.execute('SELECT id,name,is_group FROM chats WHERE instr(lower(name),lower(?))>0 LIMIT 50', (args.value,))
            print(json.dumps({'chats': [dict(row) for row in rows]}, ensure_ascii=False))
            return
        login()
        endpoint = '/api/media/' + urllib.parse.quote(args.value, safe='')
        if args.command == 'retention':
            result = request('/api/media/retention')
        elif args.command in ('pin', 'unpin'):
            result = request(endpoint + '/pin', {'pinned': args.command == 'pin'})
        elif args.command == 'reference':
            if not args.note_file:
                raise ValueError('note_file_required')
            result = request(endpoint + '/reference', {'description': Path(args.note_file).read_text(encoding='utf-8'), 'source': 'assistant'})
        elif args.command == 'restore':
            result = request(endpoint + '/restore', {})
        elif args.command == 'list':
            query = {'chat': args.chat, 'type': args.type}
            if args.before is not None:
                query['before'] = args.before
            result = request('/api/attachments?' + urllib.parse.urlencode(query))
        elif args.command == 'search':
            freshness = {'live': False, 'mode': 'explicit_cache'} if args.cached else refresh_scope({'since': int(time.time() - args.hours * 3600)})
            result = request('/api/search?' + urllib.parse.urlencode({'q': args.value}))
            result['freshness'] = freshness
        elif args.command == 'fetch':
            result = request(endpoint + '/prepare', {})
            record = db.execute('SELECT filename,preview_filename,purged_at FROM media WHERE message_id=?', (args.value,)).fetchone()
            directory = Path(os.environ.get('WA_MEDIA_DIR', str(ROOT / 'media')))
            result['path'] = str(directory / (record['preview_filename'] if record['purged_at'] else record['filename']))
        elif args.command == 'transcribe':
            result = request(endpoint + '/transcribe', {'language': args.language})
        else:
            result = request(endpoint)
        print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except urllib.error.HTTPError as error:
        print(json.dumps({'error': 'live_query_unavailable' if error.code == 503 else 'request_failed', 'status': error.code, 'live': False}))
        sys.exit(1)
    except Exception:
        print('{"error":"operation_failed"}')
        sys.exit(1)

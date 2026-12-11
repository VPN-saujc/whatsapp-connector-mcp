import os
import asyncio
import sqlite3
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch
import settings


class SettingsTests(unittest.TestCase):
    def test_client_profiles_are_explicit_and_fail_closed(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(settings.oauth_redirect_uris(), [settings.CLIENT_REDIRECTS['chatgpt']])
        for value, names in [('claude', ['claude']), ('chatgpt, claude,chatgpt', ['chatgpt','claude'])]:
            with patch.dict(os.environ, {'WA_MCP_CLIENTS':value}):
                self.assertEqual(settings.oauth_redirect_uris(), [settings.CLIENT_REDIRECTS[n] for n in names])
        for value in ('', '*', 'claude,', 'ChatGPT', 'http://localhost/callback', 'chatgpt,unknown'):
            with self.subTest(value=value), patch.dict(os.environ, {'WA_MCP_CLIENTS':value}):
                with self.assertRaises(ValueError):
                    settings.oauth_redirect_uris()

    def test_placeholders_never_start_production(self):
        with patch.object(settings, 'ORIGIN', 'https://mcp.example.invalid'):
            with self.assertRaises(ValueError):
                settings.validate_settings()

    def test_owner_origin_and_account_boundaries(self):
        with patch.object(settings, 'ORIGIN', 'https://mcp.example.test'), patch.object(settings, 'OWNER', 'owner@example.test'):
            settings.validate_settings()
            with patch.object(settings, 'BASE', 'http://external.example.test:5056'):
                with self.assertRaises(ValueError):
                    settings.validate_settings()
            with patch.dict(os.environ, {'WA_WORK_ENABLED':'1'}), patch.object(settings, 'WORK_ROOT', settings.ROOT):
                with self.assertRaises(ValueError):
                    settings.validate_settings()

    def test_archive_cli_respects_explicit_account_state(self):
        from server import Backend
        with tempfile.TemporaryDirectory() as directory:
            backends=[]
            for account in ('personal','work'):
                root=Path(directory)/account
                root.mkdir()
                with sqlite3.connect(root/'messages.sqlite') as db:
                    db.execute('CREATE TABLE chats(id TEXT,name TEXT,is_group INTEGER)')
                    db.execute('INSERT INTO chats VALUES(?,?,0)',('15555550123@c.us',account+'-synthetic'))
                backends.append(Backend(root=root,base='http://127.0.0.1:1'))
            for account,backend in zip(('personal','work'),backends):
                result=asyncio.run(backend.query('chats','synthetic',cached=True))
                self.assertEqual(result['chats'][0]['name'],account+'-synthetic')

import asyncio
import json
import tempfile
from pathlib import Path
from unittest import IsolatedAsyncioTestCase, TestCase, main
from unittest.mock import AsyncMock, patch

import httpx2 as httpx
from cryptography.fernet import Fernet
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from server import (Backend, create_server, clean_message, bound_result, owner_claims,
                    production_auth, create_app, OWNER, ORIGIN, AUTH_URL)


class UnitTests(TestCase):
    def test_only_verified_owner(self):
        for claims in ({}, {'email': OWNER}, {'email': 'other2@example.invalid', 'email_verified': True},
                       {'email': 'other@example.invalid', 'email_verified': True},
                       {'email': OWNER, 'email_verified': False}):
            self.assertFalse(owner_claims(claims))
        self.assertTrue(owner_claims({'email': OWNER, 'email_verified': True}))

    def test_revoked_and_private_fields(self):
        m = clean_message({'revoked': 1, 'body': 'removed', 'transcript': 'removed',
                           'description': 'removed', 'path': '/private', 'qr': 'secret'})
        self.assertEqual(m['body'], '[revoked]')
        self.assertIsNone(m['transcript'])
        self.assertNotIn('path', m)
        self.assertNotIn('qr', m)

    def test_size_caps_are_disclosed(self):
        result = bound_result({'messages': [{'body': 'x'*15000} for _ in range(100)],
                               'freshness': {'live': True}})
        self.assertLess(len(json.dumps(result).encode()), 192000)
        self.assertTrue(result['response_truncated'])
        self.assertTrue(result['messages'][0]['text_truncated'])


class AsyncTests(IsolatedAsyncioTestCase):
    async def test_no_mutation_or_option_injection(self):
        b = Backend()
        for cmd, val in [('fetch', 'x'), ('recent', '--cached'), ('recent', '')]:
            with self.assertRaises(ValueError):
                await b.query(cmd, val)

    async def test_live_failure_never_returns_cached_messages(self):
        p = AsyncMock()
        p.returncode = 0
        p.communicate.return_value = (b'{"messages":[{"body":"old"}]}', b'')
        with patch('server.asyncio.create_subprocess_exec', return_value=p):
            result = await Backend().query('recent', 'Person')
        self.assertFalse(result['live'])
        self.assertNotIn('messages', result)

    async def test_busy_does_not_spawn(self):
        b = Backend()
        async with b.lock:
            result = await b.query('recent', 'Person')
        self.assertEqual(result['error'], 'query_busy')

    async def test_shell_is_not_used_and_cache_is_explicit(self):
        p = AsyncMock()
        p.returncode = 0
        p.communicate.return_value = (b'{"messages":[],"freshness":{"live":false,"mode":"explicit_cache"}}', b'')
        with patch('server.asyncio.create_subprocess_exec', return_value=p) as spawn:
            result = await Backend().query('search', '$(touch /tmp/bad)', cached=True)
        self.assertIn('$(touch /tmp/bad)', spawn.call_args.args)
        self.assertIn('--cached', spawn.call_args.args)
        self.assertFalse(result['freshness']['live'])

    async def test_http_identity_and_read_only_catalog(self):
        owner = 'owner-test-token-012345678901234567890123456789'
        other = 'other-test-token-012345678901234567890123456789'
        auth = StaticTokenVerifier(tokens={
            owner: dict(client_id='test', scopes=['read'], email=OWNER, email_verified=True),
            other: dict(client_id='test-other', scopes=['read'], email='other2@example.invalid', email_verified=True)})
        backend = Backend()
        backend.status = AsyncMock(return_value={'status': 'connected'})
        mcp = create_server(backend, auth)
        app = mcp.http_app(path='/whatsapp', stateless_http=True, json_response=True)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as c:
                headers = {'Accept': 'application/json, text/event-stream'}
                msg = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'}
                self.assertEqual((await c.post('/whatsapp', json=msg, headers=headers)).status_code, 401)
                headers['Authorization'] = 'Bearer invalid'
                self.assertEqual((await c.post('/whatsapp', json=msg, headers=headers)).status_code, 401)
                headers['Authorization'] = 'Bearer '+owner
                r = await c.post('/whatsapp', json=msg, headers=headers)
                tools = r.json()['result']['tools']
                self.assertEqual(len(tools), 21)
                catalog = {t['name']:t for t in tools}
                send = catalog['whatsapp_send_text']['annotations']
                self.assertFalse(send['readOnlyHint'])
                self.assertTrue(send['destructiveHint'])
                self.assertTrue(send['openWorldHint'])
                self.assertTrue(send['idempotentHint'])
                self.assertTrue(catalog['whatsapp_send_status']['annotations']['readOnlyHint'])
                backend.outbound = AsyncMock(return_value={'status':'submitted'})
                call = {'jsonrpc':'2.0','id':8,'method':'tools/call','params':{'name':'whatsapp_send_text','arguments':{
                    'draft_id':'00000000-0000-0000-0000-000000000000','explicit_user_request':False,'user_instruction':'test'}}}
                r = await c.post('/whatsapp',json=call,headers=headers)
                self.assertIn('explicit_user_instruction_required',r.text)
                backend.outbound.assert_not_called()
                call['params']['arguments']['explicit_user_request']=True
                r = await c.post('/whatsapp',json=call,headers=headers)
                backend.outbound.assert_awaited_once()
                backend.outbound.reset_mock()
                headers['Authorization'] = 'Bearer '+other
                await c.post('/whatsapp',json=call,headers=headers)
                backend.outbound.assert_not_called()
                r = await c.post('/whatsapp', json=msg, headers=headers)
                self.assertEqual(r.json()['result']['tools'], [])
                r = await c.post('/whatsapp', json={'jsonrpc':'2.0','id':2,'method':'tools/call',
                    'params':{'name':'whatsapp_status','arguments':{}}}, headers=headers)
                self.assertTrue('error' in r.json() or r.json().get('result',{}).get('isError'))
                backend.status.assert_not_called()

    async def test_oauth_paths_and_isolation(self):
        with tempfile.TemporaryDirectory() as d:
            secret = Path(d)/'secrets.json'
            secret.write_text(json.dumps({'client_id': 'test.apps.googleusercontent.com',
                'client_secret': 'test-only-secret', 'jwt_signing_key': Fernet.generate_key().decode(),
                'storage_encryption_key': Fernet.generate_key().decode()}))
            secret.chmod(0o600)
            auth = production_auth({'secrets_file': str(secret), 'auth_storage': d+'/oauth'})
            app = create_app(create_server(Backend(), auth), auth)
            async with app.router.lifespan_context(app):
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN) as c:
                    r = await c.get('/.well-known/oauth-protected-resource/whatsapp')
                    self.assertEqual(r.status_code, 200)
                    self.assertEqual(r.json()['resource'], ORIGIN+'/whatsapp')
                    self.assertEqual(r.json()['authorization_servers'], [AUTH_URL])
                    r = await c.get('/.well-known/oauth-authorization-server/whatsapp-auth')
                    self.assertEqual(r.status_code, 200)
                    meta = r.json()
                    self.assertEqual(meta['issuer'], AUTH_URL)
                    self.assertEqual(meta['token_endpoint'], AUTH_URL+'/token')
                    self.assertTrue(meta['authorization_response_iss_parameter_supported'])
                    r = await c.post('/register', json={'redirect_uris': ['https://evil.example/callback'],
                        'token_endpoint_auth_method': 'none', 'grant_types': ['authorization_code'],
                        'response_types': ['code']})
                    self.assertEqual(r.status_code, 400)


if __name__ == '__main__':
    main()

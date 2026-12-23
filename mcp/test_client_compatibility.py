"""Hosted-client OAuth contracts over ASGI; fake identity, no WhatsApp or internet.

This is not a test inside ChatGPT/Claude. Only the upstream Google sign-in is
substituted: downstream registration, consent, PKCE, tokens and MCP are real.
"""
import base64
import hashlib
from functools import wraps
import json
import os
from pathlib import Path
import secrets
import tempfile
import time
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
from urllib.parse import urlsplit

import httpx2 as httpx
from cryptography.fernet import Fernet
from fastmcp.server.auth.oauth_proxy.models import ClientCode
from fastmcp.server.auth.providers.google import GoogleProvider

from server import Backend, OWNER, ORIGIN, SCOPES, create_app, create_server, production_auth
from settings import CLIENT_REDIRECTS


def running_server(test):
    @wraps(test)
    async def run(self):
        # AnyIO task groups must enter and exit within the same test task.
        async with self.app.router.lifespan_context(self.app):
            await test(self)
    return run


class ClientCompatibilityTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.owner = OWNER
        self.verified = True
        self.audience = 'synthetic.apps.googleusercontent.com'

        def identity(request):
            if request.url.path == '/tokeninfo':
                return httpx.Response(200, json={'aud': self.audience, 'sub': 'synthetic',
                    'email': self.owner, 'email_verified': self.verified,
                    'scope': ' '.join(SCOPES), 'expires_in': 3600})
            if request.url.host == 'www.googleapis.com':
                return httpx.Response(200, json={'email': self.owner, 'verified_email': self.verified})
            raise AssertionError('Unexpected identity request in isolated test')

        self.validation = httpx.AsyncClient(transport=httpx.MockTransport(identity))
        self.addAsyncCleanup(self.validation.aclose)
        secret = Path(self.tmp.name) / 'secrets.json'
        secret.write_text(json.dumps({'client_id': self.audience, 'client_secret': 'synthetic',
            'jwt_signing_key': Fernet.generate_key().decode(),
            'storage_encryption_key': Fernet.generate_key().decode()}))
        secret.chmod(0o600)
        self.config = {'secrets_file': str(secret), 'auth_storage': self.tmp.name + '/oauth'}
        with patch.dict(os.environ, {'WA_MCP_CLIENTS': 'chatgpt,claude'}), \
                patch('server.validation_client', return_value=self.validation):
            self.auth = production_auth(self.config)
        self.backend = Backend(root=Path(self.tmp.name) / 'unused', base='http://127.0.0.1:1')
        self.backend.status = AsyncMock(return_value={'status': 'synthetic'})
        self.backend.outbound = AsyncMock(return_value={'status': 'synthetic'})
        self.app = create_app(create_server(self.backend, self.auth), self.auth)
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN)
        self.addAsyncCleanup(self.http.aclose)

    async def register(self, redirect):
        return await self.http.post('/register', json={'client_name': 'Synthetic hosted client',
            'redirect_uris': [redirect], 'token_endpoint_auth_method': 'none',
            'grant_types': ['authorization_code', 'refresh_token'],
            'response_types': ['code'], 'scope': ' '.join(SCOPES)})

    async def client(self, name):
        response = await self.register(CLIENT_REDIRECTS[name])
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()['client_id']

    async def code(self, client_id, name):
        verifier = secrets.token_urlsafe(48)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
        code = secrets.token_urlsafe(32)
        now = time.time()
        # Substitute a completed upstream sign-in, without opening Google or
        # accessing a real identity. All subsequent requests use real handlers.
        await self.auth._code_store.put(key=code, value=ClientCode(
            code=code, client_id=client_id, redirect_uri=CLIENT_REDIRECTS[name],
            code_challenge=challenge, code_challenge_method='S256', scopes=SCOPES,
            idp_tokens={'access_token': 'synthetic-upstream', 'refresh_token': 'synthetic-refresh',
                        'expires_in': 3600, 'scope': ' '.join(SCOPES), 'token_type': 'Bearer'},
            created_at=now, expires_at=now + 300))
        return {'grant_type': 'authorization_code', 'client_id': client_id, 'code': code,
                'redirect_uri': CLIENT_REDIRECTS[name], 'code_verifier': verifier}

    async def rpc(self, token=None, method='tools/list', params=None):
        headers = {'Accept': 'application/json, text/event-stream'}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        body = {'jsonrpc': '2.0', 'id': 1, 'method': method}
        if params is not None:
            body['params'] = params
        return await self.http.post('/whatsapp', headers=headers, json=body)

    @running_server
    async def test_discovery_and_consent_for_both_hosted_clients(self):
        denied = await self.rpc()
        self.assertEqual(denied.status_code, 401)
        self.assertIn('resource_metadata=', denied.headers['www-authenticate'])
        resource = (await self.http.get('/.well-known/oauth-protected-resource/whatsapp')).json()
        self.assertEqual(resource['resource'], ORIGIN + '/whatsapp')
        self.assertEqual(resource['authorization_servers'], [ORIGIN + '/whatsapp-auth'])
        meta = (await self.http.get('/.well-known/oauth-authorization-server/whatsapp-auth')).json()
        self.assertEqual(meta['registration_endpoint'], ORIGIN + '/whatsapp-auth/register')
        self.assertIn('refresh_token', meta['grant_types_supported'])
        self.assertIn('S256', meta['code_challenge_methods_supported'])
        self.assertFalse(meta.get('client_id_metadata_document_supported', False))
        for name in CLIENT_REDIRECTS:
            with self.subTest(client=name):
                client_id = await self.client(name)
                params = {'response_type': 'code', 'client_id': client_id,
                    'redirect_uri': CLIENT_REDIRECTS[name], 'scope': ' '.join(SCOPES),
                    'state': 'synthetic-state', 'resource': ORIGIN + '/whatsapp',
                    'code_challenge': 'A' * 43, 'code_challenge_method': 'S256'}
                response = await self.http.get('/authorize', params=params)
                self.assertEqual(response.status_code, 302)
                location = urlsplit(response.headers['location'])
                self.assertEqual(location.path, '/whatsapp-auth/consent')
                consent = await self.http.get('/consent?' + location.query)
                self.assertEqual(consent.status_code, 200)
                self.assertIn(urlsplit(CLIENT_REDIRECTS[name]).hostname, consent.text)

    @running_server
    async def test_registration_rejects_foreign_or_lookalike_callbacks(self):
        for uri in ('https://claude.ai.evil.test/api/mcp/auth_callback',
                    'https://claude.ai/api/mcp/auth_callback/extra',
                    'http://claude.ai/api/mcp/auth_callback',
                    'http://localhost:12345/callback', 'https://evil.test/callback'):
            with self.subTest(uri=uri):
                self.assertEqual((await self.register(uri)).status_code, 400)

    @running_server
    async def test_chatgpt_default_still_rejects_claude(self):
        with patch.dict(os.environ, {'WA_MCP_CLIENTS': 'chatgpt'}), \
                patch('server.validation_client', return_value=self.validation):
            auth = production_auth({**self.config, 'auth_storage': self.tmp.name + '/default'})
        app = create_app(create_server(self.backend, auth), auth)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN) as client:
                result = await client.post('/register', json={
                    'redirect_uris': [CLIENT_REDIRECTS['claude']], 'token_endpoint_auth_method': 'none'})
                self.assertEqual(result.status_code, 400)

    @running_server
    async def test_code_pkce_refresh_rotation_and_tools_for_both_clients(self):
        for name in CLIENT_REDIRECTS:
            with self.subTest(client=name):
                client_id = await self.client(name)
                form = await self.code(client_id, name)
                exchanged = await self.http.post('/token', data=form)
                self.assertEqual(exchanged.status_code, 200, exchanged.text)
                tokens = exchanged.json()
                self.assertIn('refresh_token', tokens)
                self.assertNotEqual(tokens['access_token'], 'synthetic-upstream')
                initialized = await self.rpc(tokens['access_token'], 'initialize', {
                    'protocolVersion': '2025-11-25', 'capabilities': {},
                    'clientInfo': {'name': 'synthetic-' + name, 'version': '1'}})
                self.assertEqual(initialized.status_code, 200)
                self.assertIn('serverInfo', initialized.json()['result'])
                catalog = (await self.rpc(tokens['access_token'])).json()['result']['tools']
                self.assertEqual(len(catalog), 25)
                by_name = {tool['name']: tool for tool in catalog}
                self.assertIn('whatsapp_prepare_group_creation', by_name)
                self.assertTrue(by_name['whatsapp_create_group']['annotations']['destructiveHint'])
                self.assertTrue(by_name['whatsapp_group_creation_status']['annotations']['readOnlyHint'])
                status = await self.rpc(tokens['access_token'], 'tools/call',
                    {'name': 'whatsapp_status', 'arguments': {}})
                self.assertIn('synthetic', status.text)
                self.assertIn((await self.http.post('/token', data=form)).status_code, (400, 401))
                factory = GoogleProvider._create_upstream_oauth_client.__globals__['AsyncOAuth2Client']
                oauth = factory(client_id=self.audience, client_secret='synthetic')
                await oauth._client.aclose()
                oauth._client = httpx.AsyncClient(transport=httpx.MockTransport(lambda request:
                    httpx.Response(200, json={'access_token': 'synthetic-refreshed',
                        'expires_in': 3600, 'token_type': 'Bearer', 'scope': ' '.join(SCOPES)})))
                self.auth._create_upstream_oauth_client = lambda: oauth
                refresh = {'grant_type': 'refresh_token', 'client_id': client_id,
                           'refresh_token': tokens['refresh_token']}
                refreshed = await self.http.post('/token', data=refresh)
                self.assertEqual(refreshed.status_code, 200, refreshed.text)
                self.assertNotEqual(refreshed.json()['refresh_token'], tokens['refresh_token'])
                self.assertEqual((await self.rpc(refreshed.json()['access_token'])).status_code, 200)
                replay = await self.http.post('/token', data=refresh)
                self.assertEqual(replay.json()['error'], 'invalid_grant')

    @running_server
    async def test_code_bound_to_client_redirect_and_verifier(self):
        claude = await self.client('claude')
        chatgpt = await self.client('chatgpt')
        for replacement in ({'client_id': chatgpt}, {'code_verifier': 'B' * 64},
                            {'redirect_uri': CLIENT_REDIRECTS['chatgpt']}):
            form = await self.code(claude, 'claude')
            rejected = await self.http.post('/token', data={**form, **replacement})
            self.assertIn(rejected.status_code, (400, 401))
            self.assertNotIn('access_token', rejected.json())

    @running_server
    async def test_claude_token_does_not_bypass_owner_or_send_authorization(self):
        client_id = await self.client('claude')
        tokens = (await self.http.post('/token', data=await self.code(client_id, 'claude'))).json()
        send = {'name': 'whatsapp_send_text', 'arguments': {
            'draft_id': '00000000-0000-0000-0000-000000000000',
            'explicit_user_request': False, 'user_instruction': 'synthetic draft only'}}
        response = await self.rpc(tokens['access_token'], 'tools/call', send)
        self.assertIn('explicit_user_instruction_required', response.text)
        self.backend.outbound.assert_not_called()
        self.owner = 'different@example.test'
        self.assertEqual((await self.rpc(tokens['access_token'])).status_code, 401)
        self.owner, self.verified = OWNER, False
        self.assertEqual((await self.rpc(tokens['access_token'])).status_code, 401)

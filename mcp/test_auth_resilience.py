"""Isolated OAuth regression tests. Only synthetic credentials and mock HTTP."""
import asyncio
import json
from pathlib import Path
import tempfile
import time
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

import httpx2 as httpx
from cryptography.fernet import Fernet
from fastmcp.server.auth.providers.google import GoogleProvider
from fastmcp.server.auth.oauth_proxy.models import UpstreamTokenSet, JTIMapping
from auth_resilience import ValidationTransport, attempt
from server import production_auth, create_app, create_server, Backend, OWNER, ORIGIN, SCOPES


class StabilityTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.mode = 'ok'
        self.calls = 0
        self.post_calls = 0
        self.retry_once = False
        self.owner = OWNER
        self.verified = True
        self.audience = 'synthetic.apps.googleusercontent.com'
        def handle(request):
            if request.url.path == '/tokeninfo':
                self.calls += 1
                if self.mode == 'timeout' or (self.retry_once and self.calls == 1):
                    raise httpx.ReadTimeout('synthetic timeout', request=request)
                if self.mode == 'unavailable':
                    return httpx.Response(503, json={'error': 'server_error'})
                if self.mode == 'rate_limit':
                    return httpx.Response(429, json={'error': 'rate_limited'})
                if self.mode == 'revoked':
                    return httpx.Response(400, json={'error': 'invalid_token'})
                return httpx.Response(200, json={'aud':self.audience, 'sub':'synthetic-sub',
                    'email':self.owner, 'email_verified':self.verified,
                    'scope':' '.join(SCOPES), 'expires_in':3600})
            return httpx.Response(200, json={'email':self.owner, 'verified_email':self.verified})
        self.client = httpx.AsyncClient(transport=ValidationTransport(
            httpx.MockTransport(handle), retry_delay=0))
        secret = Path(self.tmp.name)/'secrets.json'
        secret.write_text(json.dumps({'client_id': self.audience,
            'client_secret':'synthetic-secret', 'jwt_signing_key':Fernet.generate_key().decode(),
            'storage_encryption_key':Fernet.generate_key().decode()}))
        secret.chmod(0o600)
        with patch('server.validation_client', return_value=self.client):
            self.auth = production_auth({'secrets_file':str(secret), 'auth_storage':self.tmp.name+'/oauth'})
        self.app = create_app(create_server(Backend(), self.auth), self.auth)
        self.ready, self.stop = asyncio.Event(), asyncio.Event()
        async def serve():
            async with self.app.router.lifespan_context(self.app):
                self.ready.set()
                await self.stop.wait()
        self.life_task = asyncio.create_task(serve())
        await self.ready.wait()
        self.addAsyncCleanup(self.close_app)
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url=ORIGIN)
        self.addAsyncCleanup(self.http.aclose)
        now=time.time()
        self.upstream = UpstreamTokenSet(upstream_token_id='synthetic-upstream', access_token='synthetic-access',
            refresh_token='synthetic-refresh', refresh_token_expires_at=now+86400,
            expires_at=now+3600, token_type='Bearer', scope=' '.join(SCOPES),
            client_id='synthetic-client', created_at=now)
        await self.auth._upstream_token_store.put(key='synthetic-upstream', value=self.upstream)
        await self.auth._jti_mapping_store.put(key='synthetic-jti', value=JTIMapping(
            jti='synthetic-jti', upstream_token_id='synthetic-upstream', created_at=now))
        self.token=self.auth.jwt_issuer.issue_access_token(
            client_id='synthetic-client', scopes=SCOPES, jti='synthetic-jti', expires_in=3600)

    async def call(self, token=None):
        return await self.http.post('/whatsapp', headers={
            'Authorization':'Bearer '+(token or self.token),
            'Accept':'application/json, text/event-stream'},
            json={'jsonrpc':'2.0','id':1,'method':'tools/list'})

    async def test_valid_owner(self):
        response=await self.call()
        self.assertEqual(response.status_code,200)
        self.assertEqual(len(response.json()['result']['tools']),21)
        self.assertIsNone(attempt.get())

    async def test_transient_timeout_is_503_without_auth_challenge(self):
        self.mode='timeout'
        response=await self.call()
        self.assertEqual(response.status_code,503)
        self.assertEqual(response.json()['error'],'temporarily_unavailable')
        self.assertNotIn('www-authenticate',response.headers)
        self.assertEqual(response.headers['retry-after'],'5')
        self.assertEqual(self.calls,2)

    async def test_google_503_is_not_invalid_token(self):
        self.mode='unavailable'
        self.assertEqual((await self.call()).status_code,503)
        self.assertEqual(self.calls,2)

    async def test_google_429_is_not_invalid_token(self):
        self.mode='rate_limit'
        self.assertEqual((await self.call()).status_code,503)

    async def test_single_read_retry_recovers(self):
        self.retry_once=True
        self.assertEqual((await self.call()).status_code,200)
        self.assertEqual(self.calls,2)

    async def test_real_revocation_stays_401_without_retry(self):
        self.mode='revoked'
        self.assertEqual((await self.call()).status_code,401)
        self.assertEqual(self.calls,1)

    async def test_invalid_signature_never_contacts_google(self):
        self.assertEqual((await self.call('synthetic-invalid-jwt')).status_code,401)
        self.assertEqual(self.calls,0)

    async def test_other_owner_rejected(self):
        self.owner='someone-else@example.test'
        self.assertEqual((await self.call()).status_code,401)

    async def test_unverified_owner_rejected(self):
        self.verified=False
        self.assertEqual((await self.call()).status_code,401)

    async def test_wrong_google_audience_rejected(self):
        self.audience='wrong-client'
        self.assertEqual((await self.call()).status_code,401)

    async def test_failure_context_does_not_leak_between_requests(self):
        self.mode='timeout'
        network,invalid=await asyncio.gather(self.call(),self.call('bad-token'))
        self.assertEqual(network.status_code,503)
        self.assertEqual(invalid.status_code,401)
        self.mode='ok'
        self.assertEqual((await self.call()).status_code,200)

    async def setup_refresh(self, status):
        self.upstream.expires_at=time.time()-1
        await self.auth._upstream_token_store.put(key='synthetic-upstream',value=self.upstream)
        def respond(request):
            self.post_calls+=1
            if status==0:
                raise httpx.ReadTimeout('synthetic refresh timeout',request=request)
            return httpx.Response(status,json=(
                {'access_token':'synthetic-new','token_type':'Bearer','expires_in':3600}
                if status==200 else {'error':'server_error' if status==503 else 'invalid_grant'}))
        factory=GoogleProvider._create_upstream_oauth_client.__globals__['AsyncOAuth2Client']
        oauth=factory(client_id='synthetic-client',client_secret='synthetic-secret')
        await oauth._client.aclose()
        oauth._client=httpx.AsyncClient(transport=httpx.MockTransport(respond))
        self.auth._create_upstream_oauth_client=lambda:oauth
        # An expired Google access token is invalid until refresh succeeds.
        async def validate(token):
            from mcp.server.auth.provider import AccessToken
            if token=='synthetic-new':
                return AccessToken(token=token,client_id='synthetic-client',scopes=SCOPES,
                    expires_at=int(time.time()+3600),claims={'email':OWNER,'email_verified':True})
            return None
        self.auth._token_validator.verify_token=validate

    async def test_refresh_server_failure_returns_503_and_does_not_repeat_post(self):
        await self.setup_refresh(503)
        self.assertEqual((await self.call()).status_code,503)
        self.assertEqual(self.post_calls,1)
        saved=await self.auth._upstream_token_store.get(key='synthetic-upstream')
        self.assertEqual(saved.refresh_token,'synthetic-refresh')

    async def test_refresh_timeout_returns_503(self):
        await self.setup_refresh(0)
        self.assertEqual((await self.call()).status_code,503)
        self.assertEqual(self.post_calls,1)

    async def test_revoked_refresh_remains_401(self):
        await self.setup_refresh(400)
        self.assertEqual((await self.call()).status_code,401)
        self.assertEqual(self.post_calls,1)

    async def test_refresh_success_keeps_session(self):
        await self.setup_refresh(200)
        self.assertEqual((await self.call()).status_code,200)
        self.assertEqual(self.post_calls,1)

    async def close_app(self):
        self.stop.set()
        await self.life_task
        self.assertTrue(self.client.is_closed)

    async def test_lifespan_closes_validation_pool(self):
        await self.close_app()

    async def token_request(self):
        from mcp.shared.auth import OAuthClientInformationFull
        from fastmcp.server.auth.oauth_proxy.models import RefreshTokenMetadata, _hash_token
        await self.auth.register_client(OAuthClientInformationFull(
            client_id='synthetic-client', application_type='web',
            redirect_uris=['https://chatgpt.com/connector_platform_oauth_redirect'],
            token_endpoint_auth_method='none', grant_types=['authorization_code','refresh_token'],
            response_types=['code'], scope=' '.join(SCOPES)))
        refresh=self.auth.jwt_issuer.issue_refresh_token(client_id='synthetic-client',
            scopes=SCOPES,jti='synthetic-jti',expires_in=3600)
        await self.auth._refresh_token_store.put(key=_hash_token(refresh),
            value=RefreshTokenMetadata(client_id='synthetic-client',scopes=SCOPES,
                created_at=time.time(),expires_at=int(time.time()+3600)))
        return await self.http.post('/token',data={'grant_type':'refresh_token',
            'client_id':'synthetic-client','refresh_token':refresh})

    async def test_token_endpoint_outage_does_not_return_invalid_grant(self):
        await self.setup_refresh(503)
        response=await self.token_request()
        self.assertEqual(response.status_code,503)
        self.assertEqual(response.json()['error'],'temporarily_unavailable')
        self.assertEqual(self.post_calls,1)

    async def test_token_endpoint_revocation_still_returns_invalid_grant(self):
        await self.setup_refresh(400)
        response=await self.token_request()
        self.assertEqual(response.status_code,401)
        self.assertEqual(response.json()['error'],'invalid_grant')

    async def test_token_endpoint_success(self):
        await self.setup_refresh(200)
        response=await self.token_request()
        self.assertEqual(response.status_code,200)
        self.assertIn('access_token',response.json())
        self.assertIn('refresh_token',response.json())

    async def test_renews_before_expiry(self):
        await self.setup_refresh(200)
        self.upstream.expires_at=time.time()+30
        await self.auth._upstream_token_store.put(key='synthetic-upstream',value=self.upstream)
        async def valid(token):
            from mcp.server.auth.provider import AccessToken
            return AccessToken(token=token,client_id='synthetic-client',scopes=SCOPES,
                expires_at=int(time.time()+3600),claims={'email':OWNER,'email_verified':True})
        self.auth._token_validator.verify_token=valid
        self.assertEqual((await self.call()).status_code,200)
        self.assertEqual(self.post_calls,1)

    async def test_token_endpoint_timeout_is_recoverable(self):
        await self.setup_refresh(0)
        response=await self.token_request()
        self.assertEqual(response.status_code,503)
        self.assertEqual(response.json()['error'],'temporarily_unavailable')
        self.assertEqual(self.post_calls,1)

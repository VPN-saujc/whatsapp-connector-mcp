import asyncio
import base64
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import httpx2 as httpx
from cryptography.fernet import Fernet
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from starlette.applications import Starlette
from starlette.routing import Route
from bridge import Bridge, Vault, Source, DisabledBridge, ACCOUNT, API, UPLOAD, CALLBACK, CallbackDispatch, allowed_upload
from server import Backend, OWNER, create_server

SLACK = 'https://files.slack.com/upload/v1/ABC123xyz'
JID = '11111111-1111-1111-1111-111111111111'
JID2 = '22222222-2222-2222-2222-222222222222'
FID = 'F123ABC456'
CHANNEL = 'C123ABC456'
DATA = b'fictional WhatsApp test file\n' * 50000


class FakeSource:
    def __init__(self, data=DATA):
        self.data = data
    async def reference(self, mid):
        return {'original_available':True}
    async def verify(self, mid):
        return dict(size=len(self.data),sha256=hashlib.sha256(self.data).hexdigest(),
                    md5=hashlib.md5(self.data).hexdigest(), mime='video/mp4',name='synthetic.mp4')
    async def stream(self, mid):
        for i in range(0, len(self.data), 256*1024):
            yield self.data[i:i+256*1024]


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name)/'state.enc'
        self.key = Fernet.generate_key().decode()
        self.vault = Vault(self.path,self.key)
        self.calls = []
        self.uploaded = bytearray()
        self.source = FakeSource()
        self.files = AsyncMock()
        self.files.download.return_value = {'media':{'original_available':True}}
        self.response_mode = ''
        self.bridge = Bridge(self.vault, {'client_id':'fake-client','client_secret':'fake-secret'}, self.files,
            cloud_factory=lambda:httpx.AsyncClient(transport=httpx.MockTransport(self.handler), follow_redirects=False),
            source_factory=lambda c:self.source)

    async def handler(self, req):
        self.calls.append((req.method, str(req.url)))
        if req.url.host == 'files.slack.com':
            self.uploaded.extend(await req.aread())
            if self.response_mode == 'timeout':
                raise httpx.ReadTimeout('do not reveal https://secret')
            if self.response_mode == 'redirect':
                return httpx.Response(302,headers={'Location':'http://127.0.0.1/private'})
            return httpx.Response(200, text='OK')
        if req.url.path == '/token':
            return httpx.Response(200,json={'access_token':'fake-access','refresh_token':'fake-refresh',
                'scope':'openid email https://www.googleapis.com/auth/drive.file'})
        if req.url.path == '/v1/userinfo':
            return httpx.Response(200,json={'email': 'other@example.invalid' if self.response_mode=='wrong-account' else ACCOUNT,'email_verified':True})
        if req.url.path == '/drive/v3/files/generateIds':
            return httpx.Response(200,json={'ids':['generated123']})
        if req.url.path == '/drive/v3/files/folder123':
            if self.response_mode == 'folder-not-visible':
                return httpx.Response(404,json={})
            return httpx.Response(200,json={'id':'folder123','mimeType':'application/vnd.google-apps.folder','capabilities':{'canAddChildren':True}})
        if req.url.path == '/upload/drive/v3/files':
            if req.method == 'POST':
                return httpx.Response(200,headers={'Location':UPLOAD+'?uploadType=resumable&upload_id=synthetic'})
            data = await req.aread()
            self.assertLessEqual(len(data),1048576)
            self.uploaded.extend(data)
            if len(self.uploaded) < len(self.source.data):
                self.assertEqual(len(data)%262144,0)
                return httpx.Response(308,headers={'Range':f'bytes=0-{len(self.uploaded)-1}'})
            return httpx.Response(200,json={'id':'generated123'})
        if req.url.path == '/drive/v3/files/generated123':
            return httpx.Response(200,json={'id':'generated123','size':str(len(self.source.data)),
                'md5Checksum': 'wrong' if self.response_mode=='checksum' else hashlib.md5(self.source.data).hexdigest(),
                'parents':['actualRootId'] if self.response_mode=='folder-not-visible' else ['folder123'],
                'webViewLink':'https://drive.google.com/file/d/generated123/view'})
        raise AssertionError('unexpected external request')

    async def finish(self):
        await asyncio.gather(*list(self.bridge.tasks))
        return await self.bridge.status(JID)

    async def slack(self, **kw):
        args = dict(transfer_id=JID,message_id='synthetic',destination='slack',user_request='Subí este archivo al canal indicado',
            explicit_user_request=True,slack_upload_url=SLACK,slack_file_id=FID,channel_id=CHANNEL)
        args.update(kw)
        return await self.bridge.start(**args)

    async def drive(self, **kw):
        self.vault.data['drive'] = {'refresh_token':'fake-refresh','account':ACCOUNT}
        args = dict(transfer_id=JID,message_id='synthetic',destination='drive',user_request='Subí este archivo a esa carpeta',
                    explicit_user_request=True,folder_id='folder123')
        args.update(kw)
        return await self.bridge.start(**args)

    async def test_slack_stream_hash_and_only_bytes_receipt(self):
        self.assertEqual((await self.slack())['status'],'queued')
        out = await self.finish()
        self.assertEqual(self.uploaded,DATA)
        self.assertEqual(out['sha256'],hashlib.sha256(DATA).hexdigest())
        self.assertEqual(out['status'],'bytes_uploaded_awaiting_slack_finalize')
        self.assertEqual(out['channel_id'],CHANNEL)
        self.assertNotIn('upload_url',json.dumps(out))
        self.assertNotIn('completeUpload',json.dumps(self.calls))

    async def test_drive_chunks_and_verified_receipt(self):
        await self.drive()
        out = await self.finish()
        self.assertEqual(self.uploaded,DATA)
        self.assertEqual(out['status'],'uploaded')
        self.assertIn('webViewLink',out['receipt'])

    async def test_existing_folder_uses_private_staging_and_requires_move(self):
        self.response_mode = 'folder-not-visible'
        await self.drive()
        out = await self.finish()
        self.assertEqual(out['status'],'uploaded_awaiting_drive_move')
        self.assertEqual(out['folder_id'],'folder123')
        self.assertEqual(out['receipt']['parents'],['actualRootId'])

    async def test_drive_bad_readback_never_success(self):
        self.response_mode='checksum'
        await self.drive()
        out = await self.finish()
        self.assertEqual(out['status'],'unknown')
        self.assertEqual(out['error'],'drive_receipt_not_verified')

    async def test_explicit_permission_and_target_required(self):
        for kw in ({'explicit_user_request':False},{'channel_id':''},{'slack_file_id':''},{'slack_upload_url':'http://127.0.0.1/private'}):
            self.assertIn('error',await self.slack(**kw))
        self.assertIn('error',await self.drive(folder_id=''))
        self.assertFalse(self.calls)
        self.files.download.assert_not_awaited()

    async def test_transfer_idempotency_conflict_and_no_reused_slack_file(self):
        await self.slack()
        await self.finish()
        n=len(self.calls)
        self.assertEqual((await self.slack())['status'],'bytes_uploaded_awaiting_slack_finalize')
        self.assertEqual(len(self.calls),n)
        self.assertEqual((await self.slack(message_id='other'))['error'],'transfer_id_conflict')
        self.assertIn('error',await self.slack(transfer_id=JID2))

    async def test_timeout_and_redirect_no_retry_or_credential_leak(self):
        for mode in ('timeout','redirect'):
            self.vault.data['jobs'].clear()
            self.response_mode=mode
            await self.slack()
            out=await self.finish()
            self.assertEqual(out['status'],'unknown')
            self.assertNotIn('https://secret',json.dumps(out))
            self.assertFalse(any('127.0.0.1' in x[1] for x in self.calls))

    async def test_unavailable_original_prevents_external_request(self):
        self.files.download.return_value={'error':'revoked'}
        await self.slack()
        out=await self.finish()
        self.assertEqual(out['status'],'failed')
        self.assertFalse(self.calls)

    async def test_status_does_not_touch_retention(self):
        await self.bridge.status()
        self.files.download.assert_not_awaited()
        self.files.reference.assert_not_awaited()

    async def test_encrypted_ledger_restart_marks_unknown(self):
        self.vault.data['jobs'][JID]={'status':'running','secret':'test-private'}
        self.vault.save()
        self.assertNotIn(b'test-private',self.path.read_bytes())
        v=Vault(self.path,self.key)
        self.assertEqual(v.data['jobs'][JID]['status'],'unknown')
        self.assertEqual(self.path.stat().st_mode & 0o077,0)

    async def test_oauth_cookie_pkce_state_replay_and_account(self):
        link=await self.bridge.connect_drive()
        self.assertIn('authorization_url',link)
        from starlette.requests import Request
        def request(path, query, cookie=''):
            return Request({'type':'http','method':'GET','scheme':'https','path':path,'query_string':query.encode(),
                'headers':[(b'cookie',cookie.encode())], 'server':('mcp.example.invalid',443)})
        pending=dict(self.vault.data['pending'])
        r=await self.bridge.connect_page(request('/connect','state='+pending['state']))
        self.assertIn('code_challenge_method=S256',r.headers['location'])
        self.assertIn('HttpOnly',r.headers['set-cookie'])
        self.assertIn('Secure',r.headers['set-cookie'])
        r=await self.bridge.callback(request('/callback','state='+pending['state']+'&code=synthetic'))
        self.assertEqual(r.status_code,400)
        self.assertFalse(self.calls)
        self.response_mode='wrong-account'
        r=await self.bridge.callback(request('/callback','state='+pending['state']+'&code=synthetic','sos_drive_csrf='+pending['cookie']))
        self.assertEqual(r.status_code,400)
        self.assertFalse(self.vault.data['drive'])
        self.response_mode=''
        await self.bridge.connect_drive()
        pending=dict(self.vault.data['pending'])
        req=request('/callback','state='+pending['state']+'&code=synthetic','sos_drive_csrf='+pending['cookie'])
        self.assertEqual((await self.bridge.callback(req)).status_code,200)
        self.assertEqual(self.vault.data['drive']['account'],ACCOUNT)
        self.assertEqual((await self.bridge.callback(req)).status_code,400)

    async def test_original_oauth_callback_passes_through(self):
        called=[]
        async def app(scope,receive,send):
            called.append(scope['query_string'])
        wrapped=CallbackDispatch(app,self.bridge)
        for path in ('/whatsapp-auth/auth/callback','/auth/callback'):
            await wrapped({'type':'http','path':path,'query_string':b'state=original-oauth-state','headers':[]},None,None)
        self.assertEqual(called,[b'state=original-oauth-state']*2)

    async def test_public_proxy_stripped_callback_dispatch(self):
        async def unrelated(scope,receive,send):
            raise AssertionError('bridge callback must not reach primary provider')
        app=CallbackDispatch(unrelated,self.bridge)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='https://mcp.example.invalid') as c:
            r=await c.get('/auth/callback?state=sosdrive_expired&code=synthetic')
            self.assertEqual(r.status_code,400)
            self.assertIn('No se pudo validar',r.text)

    async def test_user_connection_page_csrf_and_independent_states(self):
        app=Starlette(routes=[Route('/bridge',self.bridge.landing),
            Route('/bridge/start',self.bridge.browser_start,methods=['POST'])])
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='https://mcp.example.invalid',follow_redirects=False) as c:
            r=await c.get('/bridge')
            self.assertIn('Conectar mi Drive personal',r.text)
            self.assertIn("form-action 'self'",r.headers['content-security-policy'])
            nonce=c.cookies.get('sos_drive_start')
            r=await c.post('/bridge/start',data={'csrf':nonce},headers={'Origin':'https://evil.test'})
            self.assertEqual(r.status_code,400)
            # Real proxy preserves external cookie path; emulate that request explicitly.
            headers={'Origin':'https://mcp.example.invalid','Cookie':'sos_drive_start='+nonce}
            r=await c.post('/bridge/start',data={'csrf':nonce},headers=headers)
            self.assertEqual(r.status_code,303)
            self.assertIn('accounts.google.com',r.headers['location'])
            state=next(iter(self.vault.data['browser_pending']))
            self.assertIsNotNone(self.bridge.valid_pending(state))
            await self.bridge.connect_drive()
            self.assertIsNotNone(self.bridge.valid_pending(state))
            r=await c.post('/bridge/start',content=b'x'*5000,headers={**headers,'Content-Type':'application/x-www-form-urlencoded'})
            self.assertEqual(r.status_code,400)
            for site, status in (('same-origin',303),('cross-site',400),('none',400)):
                r=await c.post('/bridge/start',data={'csrf':nonce},headers={**headers,'Origin':'null','Sec-Fetch-Site':site})
                self.assertEqual(r.status_code,status)

    async def test_disabled_optional_bridge_never_uploads_and_keeps_catalog(self):
        disabled=DisabledBridge()
        self.assertIn('error',await disabled.start())
        self.assertIn('error',await disabled.connect_drive())
        self.assertEqual((await disabled.callback(None)).status_code,503)
        self.assertFalse(self.calls)

    async def test_owner_isolation_and_new_catalog(self):
        auth=StaticTokenVerifier(tokens={
            'owner':dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True),
            'other':dict(client_id='other',scopes=['read'],email='other2@example.invalid',email_verified=True)})
        mcp=create_server(Backend(),auth,self.bridge)
        app=mcp.http_app(path='/whatsapp',stateless_http=True,json_response=True)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as c:
                for name in ('whatsapp_connect_drive','whatsapp_transfer_status'):
                    r=await c.post('/whatsapp',headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer other'},
                        json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':{}}})
                    self.assertTrue(r.json().get('error') or r.json().get('result',{}).get('isError'))
                r=await c.post('/whatsapp',headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer owner'},
                    json={'jsonrpc':'2.0','id':1,'method':'tools/list','params':{}})
                names={t['name'] for t in r.json()['result']['tools']}
                self.assertEqual(len(names),24)
                self.assertIn('whatsapp_transfer_file',names)

    def test_exact_provider_url_allowlist(self):
        for url in ('https://files.slack.com.evil.test/upload/v1/ABC', 'https://files.slack.com@127.0.0.1/upload/v1/ABC',
                    'http://files.slack.com/upload/v1/ABC','https://files.slack.com:123/upload/v1/ABC',
                    'https://files.slack.com/upload/v1/ABC?redirect=evil','https://files.slack.com/private',
                    'https://www.googleapis.com/drive/v3/files?upload_id=foo'):
            with self.assertRaises(Exception):
                allowed_upload(url,'slack' if 'slack' in url else 'drive')
        self.assertEqual(allowed_upload(SLACK,'slack'),SLACK)

    async def test_real_source_checks_hash_before_upload_and_rejects_preview(self):
        files=AsyncMock()
        files.route=lambda mid,suffix:'/api/media/synthetic/'+suffix
        files.reference.return_value={'message':{'revoked':False},'media':{
            'original_available':True,'sha256':hashlib.sha256(DATA).hexdigest(),'mime':'video/mp4','original_name':'synthetic.mp4'}}
        seen=[]
        async def handle(req):
            seen.append(req.url.path)
            return httpx.Response(200, json={'ok':True}) if req.method=='POST' else httpx.Response(200,content=DATA)
        with patch('pathlib.Path.read_text',return_value='fake-access-key'):
            async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as c:
                s=Source(files,c)
                meta=await s.verify('synthetic')
                self.assertEqual(meta['size'],len(DATA))
                self.assertEqual(meta['md5'],hashlib.md5(DATA).hexdigest())
                files.reference.return_value['media']['sha256']='wrong'
                with self.assertRaisesRegex(Exception,'source_hash_mismatch'):
                    await s.verify('synthetic')
                files.reference.return_value['media']['original_available']=False
                with self.assertRaisesRegex(Exception,'original_unavailable'):
                    await s.verify('synthetic')
                self.assertEqual(seen.count('/api/login'),1)

    async def test_source_exact_100mib_and_nonvideo_limit_without_large_buffer(self):
        block=b'x'*262144
        count=400
        sha=hashlib.sha256()
        for _ in range(count):
            sha.update(block)
        files=AsyncMock()
        files.reference.return_value={'media':{'original_available':True,'sha256':sha.hexdigest(),'mime':'video/mp4'}}
        source=Source(files,None)
        async def stream(mid):
            for _ in range(count):
                yield block
        source.stream=stream
        self.assertEqual((await source.verify('synthetic'))['size'],104857600)
        files.reference.return_value['media']['mime']='application/pdf'
        with self.assertRaisesRegex(Exception,'source_size_limit'):
            await source.verify('synthetic')
        count=401
        with self.assertRaisesRegex(Exception,'source_size_limit'):
            await source.verify('synthetic')

    async def test_busy_prevents_parallel_cloud_upload(self):
        gate=asyncio.Event()
        original=self.source.verify
        async def delayed(mid):
            await gate.wait()
            return await original(mid)
        self.source.verify=delayed
        await self.slack()
        out=await self.slack(transfer_id=JID2,slack_file_id='F987ABC321')
        self.assertEqual(out['error'],'transfer_busy')
        gate.set()
        await self.finish()

    async def test_source_revoked_during_upload_never_finalizes(self):
        self.source.reference=AsyncMock(side_effect=Exception('private-message-data'))
        await self.slack()
        out=await self.finish()
        self.assertEqual(out['status'],'unknown')
        self.assertNotIn('private-message-data',json.dumps(out))

    async def test_unconnected_drive_and_oauth_expiry_denial(self):
        out=await self.bridge.start(JID,'synthetic','drive','subí este archivo',True,folder_id='root')
        self.assertEqual(out['error'],'drive_connection_required')
        await self.bridge.connect_drive()
        self.vault.data['pending']['expires']=0
        self.assertIsNone(self.bridge.valid_pending(self.vault.data['pending']['state']))
        self.assertFalse(self.calls)

    async def test_personal_drive_does_not_reuse_old_work_grant(self):
        self.assertEqual(ACCOUNT,'owner@example.invalid')
        self.vault.data['drive']={'account':'other@example.invalid','refresh_token':'old-work-token'}
        status=await self.bridge.status()
        self.assertFalse(status['drive_connected'])
        self.assertEqual(status['expected_drive_account'],ACCOUNT)
        self.assertIn('authorization_url',await self.bridge.connect_drive())
        self.assertEqual((await self.bridge.start(JID,'synthetic','drive','subí a mi Drive personal',True,folder_id='root'))['error'],'drive_connection_required')
        async with self.bridge.cloud_factory() as c:
            with self.assertRaisesRegex(Exception,'drive_connection_required'):
                await self.bridge.drive_token(c)
        self.assertFalse(self.calls)


if __name__=='__main__':
    unittest.main()

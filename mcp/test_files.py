import base64
import json
from unittest import IsolatedAsyncioTestCase, main
from unittest.mock import AsyncMock, patch

import httpx2 as httpx
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from mcp_files import FilesBackend
from server import create_server, Backend, OWNER


class FilesTests(IsolatedAsyncioTestCase):
    async def test_download_is_exact_id_without_browser_send_or_arbitrary_url(self):
        files = FilesBackend()
        files.request = AsyncMock(side_effect=[{'status':'ready'}, {'message':{'id':'test'},'media':{}}])
        result = await files.download('test')
        self.assertEqual(files.request.await_args_list[0].args, ('/api/media/test/restore', {}))
        self.assertIn('90 days', result['retention'])
        self.assertIn('no browser', result['transfer'])
        self.assertNotIn('download_url', result)
        self.assertNotIn('../', files.route('../test', 'chunk'))
        self.assertIn('%2F', files.route('../test', 'chunk'))

    async def test_text_is_paginated_and_distinguishes_incomplete_extraction(self):
        files = FilesBackend()
        files.reference = AsyncMock(return_value={'message':{'type':'document'}, 'media':{'document':{'text':'private'}}})
        files.request = AsyncMock(return_value={'text':'abc'*10000,'truncated':True})
        result = await files.read('doc','text',24000)
        self.assertEqual(len(result['content']['text']), 6000)
        self.assertTrue(result['content']['eof'])
        self.assertTrue(result['content']['truncated'])
        self.assertNotIn('document', result['media'])

    async def test_unavailable_download_does_not_claim_success_and_busy_is_bounded(self):
        files = FilesBackend()
        files.request = AsyncMock(return_value={'error':'attachment_unavailable'})
        self.assertEqual((await files.download('doc'))['error'],'attachment_unavailable')
        async with files.lock:
            self.assertEqual((await files.download('doc'))['error'],'attachment_busy')

    async def test_file_tools_auth_isolation_validation_and_native_image(self):
        auth = StaticTokenVerifier(tokens={
            'test-owner':dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True),
            'test-other':dict(client_id='test2',scopes=['read'],email='other2@example.invalid',email_verified=True)})
        mcp = create_server(Backend(), auth)
        app = mcp.http_app(path='/whatsapp', stateless_http=True, json_response=True)
        with patch('mcp_files.FilesBackend.request', new_callable=AsyncMock) as request:
            async with app.router.lifespan_context(app):
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as c:
                    async def call(name,args,token):
                        return await c.post('/whatsapp',headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer '+token},
                            json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})
                    for name,args in [
                        ('whatsapp_list_files',{'chat_id':'test@c.us'}),
                        ('whatsapp_download_file',{'message_id':'test','user_request':'download my file'}),
                        ('whatsapp_read_file',{'message_id':'test'}),
                        ('whatsapp_view_image',{'message_id':'test'}),
                        ('whatsapp_file_reference',{'message_id':'test','user_request':'keep this file','pinned':True})]:
                        r = await call(name,args,'test-other')
                        self.assertTrue(r.json().get('result',{}).get('isError') or 'error' in r.json())
                    request.assert_not_called()
                    r = await call('whatsapp_read_file',{'message_id':'test','mode':'binary','offset':-1},'test-owner')
                    self.assertTrue(r.json()['result']['isError'])
                    request.assert_not_called()
                    request.return_value={'mime':'image/webp','data':base64.b64encode(b'RIFFxxxxWEBPtest').decode()}
                    r = await call('whatsapp_view_image',{'message_id':'test'},'test-owner')
                    result=r.json()['result']
                    self.assertFalse(result.get('isError',False))
                    self.assertEqual(result['content'][0]['type'],'image')
                    self.assertEqual(result['content'][0]['mimeType'],'image/webp')
                    request.reset_mock()
                    request.return_value={'messages':[{'id':'one','body':'caption','cursor':12,'transcript':'private','path':'/private'}],'next':12}
                    r=await call('whatsapp_list_files',{'chat_id':'test@c.us'},'test-owner')
                    data=json.loads(r.json()['result']['content'][0]['text'])
                    self.assertFalse(data['freshness']['live'])
                    self.assertNotIn('path',data['messages'][0])
                    self.assertNotIn('transcript',data['messages'][0])


if __name__ == '__main__':
    main()

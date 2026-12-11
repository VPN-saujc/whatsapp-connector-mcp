from unittest import IsolatedAsyncioTestCase, main
from unittest.mock import AsyncMock, patch
import httpx2 as httpx
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from mcp_files import FilesBackend
from server import Backend, create_server, OWNER


class VideoTests(IsolatedAsyncioTestCase):
    async def test_no_video_analysis_is_claimed_or_invoked_for_native_or_document_video(self):
        for kind in ['video', 'document']:
            files=FilesBackend()
            files.reference=AsyncMock(return_value={'message':{'type':kind},'media':{'mime':'video/mp4'}})
            files.request=AsyncMock()
            result=await files.read('test-video','text',0)
            self.assertEqual(result['content']['error'],'video_text_not_supported')
            files.request.assert_not_called()

    async def test_video_binary_uses_same_authenticated_transport(self):
        files=FilesBackend()
        files.request=AsyncMock(return_value={'mime':'video/mp4','data':'Ynl0ZXM=','eof':True})
        self.assertEqual((await files.read('video','binary',0))['mime'],'video/mp4')
        files.request.assert_awaited_once_with('/api/media/video/chunk?offset=0&limit=49152')

    async def test_published_schema_accepts_video_without_new_tools_or_authentication(self):
        auth=StaticTokenVerifier(tokens={'test-owner':dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True)})
        mcp=create_server(Backend(),auth)
        app=mcp.http_app(path='/whatsapp',stateless_http=True,json_response=True)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as c:
                headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer test-owner'}
                r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/list'})
                tools={t['name']:t for t in r.json()['result']['tools']}
                self.assertEqual(len(tools),21)
                self.assertIn('video',tools['whatsapp_list_files']['inputSchema']['properties']['file_type']['enum'])
                self.assertIn('MP4',tools['whatsapp_download_file']['description'])
                with patch('mcp_files.FilesBackend.request',new_callable=AsyncMock,return_value={'messages':[],'next':None}) as request:
                    r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':2,'method':'tools/call',
                        'params':{'name':'whatsapp_list_files','arguments':{'chat_id':'0@c.us','file_type':'video'}}})
                    self.assertFalse(r.json()['result'].get('isError',False))
                    self.assertIn('type=video',request.await_args.args[0])


if __name__=='__main__':
    main()

import base64
import json
from unittest import IsolatedAsyncioTestCase, main
from unittest.mock import AsyncMock, patch
import httpx2 as httpx
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from server import create_server, Backend, OWNER


class LimitTests(IsolatedAsyncioTestCase):
    async def test_catalog_and_validation_allow_100mib_offsets_and_reject_above(self):
        auth=StaticTokenVerifier(tokens={'test-owner':dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True)})
        app=create_server(Backend(),auth).http_app(path='/whatsapp',stateless_http=True,json_response=True)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as c:
                headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer test-owner'}
                r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/list'})
                tools={t['name']:t for t in r.json()['result']['tools']}
                self.assertEqual(len(tools),21)
                self.assertEqual(tools['whatsapp_read_file']['inputSchema']['properties']['offset']['maximum'],104857600)
                self.assertIn('100 MiB',tools['whatsapp_download_file']['description'])
                with patch('mcp_files.FilesBackend.request',new_callable=AsyncMock,return_value={'data':'','eof':True}) as request:
                    msg={'jsonrpc':'2.0','id':2,'method':'tools/call','params':{'name':'whatsapp_read_file',
                        'arguments':{'message_id':'fixture','mode':'binary','offset':104857600}}}
                    r=await c.post('/whatsapp',headers=headers,json=msg)
                    self.assertFalse(r.json()['result'].get('isError',False))
                    self.assertIn('offset=104857600',request.await_args.args[0])
                    self.assertIn('limit=49152',request.await_args.args[0])
                    request.reset_mock()
                    msg['params']['arguments']['offset']=104857601
                    r=await c.post('/whatsapp',headers=headers,json=msg)
                    self.assertTrue(r.json()['result']['isError']);request.assert_not_called()

    async def test_hosted_response_budget_and_attachment_pagination(self):
        auth = StaticTokenVerifier(tokens={'test-owner': dict(client_id='test', scopes=['read'],
            email=OWNER, email_verified=True)})
        app = create_server(Backend(), auth).http_app(path='/whatsapp', stateless_http=True, json_response=True)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
                headers = {'Accept': 'application/json, text/event-stream', 'Authorization': 'Bearer test-owner'}
                async def call(name, arguments):
                    response = await client.post('/whatsapp', headers=headers, json={
                        'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                        'params': {'name': name, 'arguments': arguments}})
                    self.assertLess(len(response.text), 150000)
                    self.assertFalse(response.json()['result'].get('isError', False), response.text[:300])
                    return response.json()['result']['structuredContent']
                raw = bytes(range(256)) * 192
                with patch('mcp_files.FilesBackend.request', new_callable=AsyncMock,
                           return_value={'data': base64.b64encode(raw).decode(), 'next_offset': len(raw),
                                         'eof': False, 'sha256': '0' * 64}):
                    result = await call('whatsapp_read_file', {'message_id': 'fixture', 'mode': 'binary'})
                    self.assertEqual(base64.b64decode(result['data']), raw)
                for text in ('x' * 12000, '\u00e1\U0001f642' * 6000, '\\"\n' * 4000):
                    process = AsyncMock(returncode=0)
                    process.communicate.return_value = (json.dumps({'messages': [
                        {'id': str(i), 'body': text} for i in range(100)],
                        'freshness': {'live': True}}).encode(), b'')
                    with patch('server.asyncio.create_subprocess_exec', return_value=process):
                        result = await call('whatsapp_recent', {'chat': 'Synthetic'})
                        self.assertTrue(result['response_truncated'])
                        self.assertEqual(result['messages'][-1]['id'], '99')
                rows = [{'id': str(i), 'cursor': i, 'body': 'x' * 2000} for i in range(100, 0, -1)]
                seen, before = [], 101
                async def page(route):
                    from urllib.parse import parse_qs, urlsplit
                    cursor = int(parse_qs(urlsplit(route).query)['before'][0])
                    chunk = [dict(row) for row in rows if row['cursor'] < cursor][:50]
                    return {'messages': chunk, 'next': chunk[-1]['cursor'] if len(chunk) == 50 else None}
                with patch('mcp_files.FilesBackend.request', side_effect=page):
                    while before:
                        result = await call('whatsapp_list_files', {'chat_id': 'synthetic@g.us', 'before': before})
                        seen.extend(row['id'] for row in result['messages'])
                        before = result['next']
                self.assertEqual(seen, [row['id'] for row in rows])


if __name__=='__main__':
    main()

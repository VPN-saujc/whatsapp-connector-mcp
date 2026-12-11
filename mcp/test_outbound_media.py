import json
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock
import httpx2 as httpx
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from server import Backend,create_server,OWNER

class MediaToolsTests(IsolatedAsyncioTestCase):
    async def test_catalog_and_explicit_media_send_contract(self):
        auth=StaticTokenVerifier(tokens={'synthetic-owner':dict(client_id='synthetic',scopes=['read'],email=OWNER,email_verified=True),
            'synthetic-other':dict(client_id='other',scopes=['read'],email='other@example.test',email_verified=True)})
        backend=Backend();backend.outbound=AsyncMock(return_value={'status':'prepared','draft_id':'00000000-0000-0000-0000-000000000000'})
        app=create_server(backend,auth).http_app(path='/whatsapp',stateless_http=True,json_response=True)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as client:
                headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer synthetic-owner'}
                async def call(name,args):
                    return await client.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})
                r=await client.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/list'})
                catalog={t['name']:t for t in r.json()['result']['tools']}
                self.assertEqual(len(catalog),21)
                for n in ['whatsapp_upload_media','whatsapp_prepare_media']:
                    self.assertFalse(catalog[n]['annotations']['openWorldHint'])
                    self.assertFalse(catalog[n]['annotations']['destructiveHint'])
                self.assertTrue(catalog['whatsapp_send_media']['annotations']['openWorldHint'])
                self.assertTrue(catalog['whatsapp_send_media']['annotations']['destructiveHint'])
                args={'draft_id':'00000000-0000-0000-0000-000000000000',
                    'explicit_user_request':False,'user_instruction':'synthetic instruction'}
                r=await call('whatsapp_send_media',args)
                self.assertIn('explicit_user_instruction_required',r.text);backend.outbound.assert_not_called()
                args['explicit_user_request']=True
                await call('whatsapp_send_media',args)
                backend.outbound.assert_awaited_once_with('send-media',args);backend.outbound.reset_mock()
                r=await call('whatsapp_prepare_media',{'recipient':'15555550123@c.us','user_instruction':'synthetic instruction'})
                self.assertIn('exactly_one_media_source_required',r.text);backend.outbound.assert_not_called()
                prepare={'recipient':'15555550123@c.us','user_instruction':'synthetic instruction',
                    'file_id':args['draft_id'],'caption':'','mode':'voice'}
                await call('whatsapp_prepare_media',prepare)
                self.assertEqual(backend.outbound.call_args.args[0],'prepare-media')
                self.assertEqual(backend.outbound.call_args.args[1]['mode'],'voice');backend.outbound.reset_mock()
                r=await call('whatsapp_upload_media',{'action':'begin','upload_id':args['draft_id'],'user_instruction':'synthetic instruction',
                    'filename':'image.png','mime':'image/png','size':20971521,'sha256':'a'*64})
                self.assertTrue(r.json().get('error') or r.json().get('result',{}).get('isError'))
                backend.outbound.assert_not_called()
                headers['Authorization']='Bearer synthetic-other'
                await call('whatsapp_send_media',args);backend.outbound.assert_not_called()

    async def test_real_http_backend_with_synthetic_whatsapp(self):
        import os, tempfile, subprocess, base64, hashlib, uuid
        from pathlib import Path
        from unittest.mock import patch
        node=os.environ.get('SOS_TEST_NODE')
        connector=os.environ.get('SOS_TEST_CONNECTOR')
        if not node or not connector:
            self.skipTest('Set SOS_TEST_NODE and SOS_TEST_CONNECTOR to run isolated HTTP integration')
        with tempfile.TemporaryDirectory(prefix='sos-mcp-http-') as directory:
            root=Path(directory);(root/'access-key').write_text('synthetic-key')
            process=subprocess.Popen([node,str(Path(connector)/'test/outbound-http-fixture.js'),directory],
                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True)
            try:
                import asyncio
                port=await asyncio.wait_for(asyncio.to_thread(process.stdout.readline),timeout=15)
                self.assertTrue(port.strip().isdigit())
                with patch('server.BASE','http://127.0.0.1:'+port.strip()),patch('server.ROOT',root):
                    auth=StaticTokenVerifier(tokens={'synthetic':dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True)})
                    app=create_server(Backend(),auth).http_app(path='/whatsapp',stateless_http=True,json_response=True)
                    async with app.router.lifespan_context(app):
                        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as client:
                            async def call(name,args):
                                response=await client.post('/whatsapp',headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer synthetic'},
                                    json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})
                                result=response.json()['result']
                                self.assertFalse(result.get('isError'),str(result)[:200])
                                return result.get('structuredContent') or json.loads(result['content'][0]['text'])
                            status=await call('whatsapp_status',{})
                            self.assertEqual(status['status'],'connected')
                            self.assertEqual(status['outbound_media']['max_file_bytes'],20971520)
                            data=b'OggS'+b'A'*100000
                            upload_id=str(uuid.uuid4())
                            args={'upload_id':upload_id,'user_instruction':'Prueba sintética autorizada sin mensajes reales'}
                            started=await call('whatsapp_upload_media',dict(args,action='begin',filename='nota.ogg',mime='audio/ogg',size=len(data),sha256=hashlib.sha256(data).hexdigest()))
                            self.assertEqual(started['status'],'uploading')
                            chunk=await call('whatsapp_upload_media',dict(args,action='append',offset=0,data_base64=base64.b64encode(data).decode()))
                            self.assertEqual(chunk['received'],len(data))
                            self.assertEqual((await call('whatsapp_upload_media',dict(args,action='finish')))['status'],'ready')
                            draft=await call('whatsapp_prepare_media',{'recipient':'15555550123@c.us','file_id':upload_id,'mode':'voice','user_instruction':args['user_instruction']})
                            self.assertEqual(draft['status'],'prepared');self.assertFalse((root/'calls.json').exists())
                            send={'draft_id':draft['draft_id'],'explicit_user_request':True,'user_instruction':args['user_instruction']}
                            self.assertEqual((await call('whatsapp_send_media',send))['status'],'submitted')
                            self.assertEqual((await call('whatsapp_send_media',send))['status'],'submitted')
                            self.assertEqual(json.loads((root/'calls.json').read_text()),{'calls':1,'bytes':len(data),'voice':True})
                            group='120363123456789012@g.us'
                            text_draft=await call('whatsapp_prepare_text',{'recipient':group,'text':'Texto sintético'})
                            self.assertEqual(text_draft['recipient_type'],'group')
                            self.assertEqual((await call('whatsapp_send_text',dict(send,draft_id=text_draft['draft_id'])))['status'],'submitted')
                            group_draft=await call('whatsapp_prepare_media',{'recipient':group,'file_id':upload_id,'mode':'voice','user_instruction':args['user_instruction']})
                            self.assertEqual(group_draft['recipient_type'],'group')
                            self.assertEqual((await call('whatsapp_send_group',dict(send,draft_id=group_draft['draft_id'])))['status'],'submitted')
                            self.assertEqual(json.loads((root/'calls.json').read_text()),{'calls':3,'bytes':len(data),'voice':True})
                            new_text=await call('whatsapp_prepare_group_text',{'group_id':group,'text':'Texto sintético herramientas de grupo'})
                            self.assertEqual((await call('whatsapp_send_group',dict(send,draft_id=new_text['draft_id'])))['status'],'submitted')
                            new_media=await call('whatsapp_prepare_group_media',{'group_id':group,'file_id':upload_id,'mode':'voice','user_instruction':args['user_instruction']})
                            self.assertEqual((await call('whatsapp_send_group',dict(send,draft_id=new_media['draft_id'])))['status'],'submitted')
                            self.assertEqual((await call('whatsapp_send_group',dict(send,draft_id=new_media['draft_id'])))['status'],'submitted')
                            self.assertEqual(json.loads((root/'calls.json').read_text())['calls'],4)

            finally:
                process.terminate()
                try: process.wait(timeout=10)
                except subprocess.TimeoutExpired: process.kill();process.wait()
                process.stdout.close()

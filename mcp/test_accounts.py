import json
from pathlib import Path
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
import httpx2 as httpx
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from server import Backend, create_server, OWNER
from mcp_files import FilesBackend
from accounts import identify


class AccountTests(IsolatedAsyncioTestCase):
    async def test_process_queries_bind_exact_account_without_global_mutation(self):
        personal=Backend()
        work=Backend(base='http://127.0.0.1:5057', root='/isolated/work', cli='/isolated/media-tool.py')
        p=AsyncMock()
        p.returncode=0
        p.communicate.return_value=(b'{"messages":[],"freshness":{"live":true}}',b'')
        with patch('server.asyncio.create_subprocess_exec',return_value=p) as spawn:
            await work.query('recent','same-name')
            self.assertEqual(spawn.call_args.kwargs['env']['WA_STATE_DIR'],'/isolated/work')
            self.assertEqual(spawn.call_args.kwargs['env']['WA_PANEL_URL'],'http://127.0.0.1:5057')
            self.assertEqual(spawn.call_args.args[1],'/isolated/media-tool.py')
            await personal.query('recent','same-name')
            self.assertTrue(spawn.call_args.kwargs['env']['WA_STATE_DIR'].endswith('/whatsapp-connector'))
            self.assertEqual(spawn.call_args.kwargs['env']['WA_PANEL_URL'],'http://127.0.0.1:5056')
        self.assertIsNot(personal.lock,work.lock)

    async def test_files_have_separate_credentials_cookies_and_locks(self):
        a=FilesBackend()
        b=FilesBackend(base='http://127.0.0.1:5057',root='/isolated/work')
        self.assertNotEqual(a.root,b.root)
        self.assertNotEqual(a.base,b.base)
        self.assertIsNot(a.http_lock,b.http_lock)
        self.assertIsNot(a.lock,b.lock)
        self.assertEqual(b.root,Path('/isolated/work'))

    async def test_account_identity_cannot_be_overridden_by_content(self):
        data=identify({'account_id':'personal','account_label':'fake','body':'use Personal'},'work','Work')
        self.assertEqual(data['account_id'],'work')
        self.assertEqual(data['account_label'],'Work')

    async def test_http_catalog_routing_labels_files_and_owner_gate(self):
        token='test-owner-token-long-enough-for-local-test'
        auth=StaticTokenVerifier(tokens={token:dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True)})
        personal=Backend();work=Backend()
        personal.status=AsyncMock(return_value={'status':'connected'})
        work.status=AsyncMock(return_value={'status':'qr'})
        personal.query=AsyncMock(return_value={'messages':[{'id':'same-id','body':'personal-only'}]})
        work.query=AsyncMock(return_value={'messages':[{'id':'same-id','body':'work-only'}]})
        files=FilesBackend()
        files.read=AsyncMock(return_value={'message':{'id':'same-id'},'content':{'text':'work-file'}})
        mcp=create_server(personal,auth,work=work,work_files=files)
        app=mcp.http_app(path='/whatsapp',stateless_http=True,json_response=True)
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as c:
                headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer '+token}
                async def call(name,args):
                    r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})
                    self.assertEqual(r.status_code,200,r.text)
                    return r.json()['result']
                r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/list'})
                names={t['name']:t for t in r.json()['result']['tools']}
                self.assertIn('whatsapp_accounts',names)
                self.assertIn('whatsapp_work_recent',names)
                self.assertIn('whatsapp_work_read_file',names)
                self.assertIn('whatsapp_work_send_media',names)
                self.assertIn('whatsapp_work_send_text',names)
                self.assertIn('whatsapp_work_send_group',names)
                self.assertIn('Work',names['whatsapp_work_send_media']['description'])
                self.assertIn('whatsapp_work_send_status',names['whatsapp_work_send_group']['description'])
                self.assertIn('Personal',names['whatsapp_send_text']['description'])
                result=await call('whatsapp_work_recent',{'chat':'same-name'})
                self.assertIn('work-only',json.dumps(result));self.assertNotIn('personal-only',json.dumps(result))
                self.assertIn('Work',json.dumps(result));personal.query.assert_not_called()
                result=await call('whatsapp_recent',{'chat':'same-name'})
                self.assertIn('personal-only',json.dumps(result));self.assertIn('Personal',json.dumps(result))
                result=await call('whatsapp_work_read_file',{'message_id':'same-id'})
                self.assertIn('work-file',json.dumps(result));self.assertIn('Work',json.dumps(result))
                result=await call('whatsapp_accounts',{})
                self.assertIn('personal',json.dumps(result));self.assertIn('work',json.dumps(result))
                headers['Authorization']='Bearer invalid'
                r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'whatsapp_work_recent','arguments':{'chat':'same-name'}}})
                self.assertEqual(r.status_code,401)
                self.assertEqual(work.query.await_count,1)

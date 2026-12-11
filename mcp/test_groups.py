import json
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock
import httpx2 as httpx
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from server import Backend, create_server, OWNER

class GroupToolsTests(IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.backend=Backend()
        self.backend.outbound=AsyncMock()
        auth=StaticTokenVerifier(tokens={'synthetic':dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True)})
        self.app=create_server(self.backend,auth).http_app(path='/whatsapp',stateless_http=True,json_response=True)
        self.client=httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app),base_url='http://test',
            headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer synthetic'})
        self.id='00000000-0000-0000-0000-000000000000'
        self.group='120363123456789012@g.us'
        self.send={'draft_id':self.id,'explicit_user_request':True,'user_instruction':'Solicitud sintética'}
    async def asyncTearDown(self):
        await self.client.aclose()
    async def call(self,name,args):
        async with self.app.router.lifespan_context(self.app):
            r=await self.client.post('/whatsapp',json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})
        return r.json()
    async def test_group_id_required_before_backend(self):
        for tool,args in [('whatsapp_prepare_group_text',{'text':'synthetic'}),
                          ('whatsapp_prepare_group_media',{'user_instruction':'synthetic','file_id':self.id})]:
            for bad in ['15555550123@c.us','group name','abc@g.us']:
                result=await self.call(tool,dict(args,group_id=bad))
                self.assertTrue(result.get('error') or result.get('result',{}).get('isError'))
        self.backend.outbound.assert_not_called()
    async def test_group_media_source_and_voice_contract(self):
        r=await self.call('whatsapp_prepare_group_media',{'group_id':self.group,'user_instruction':'synthetic'})
        self.assertIn('exactly_one_media_source_required',str(r))
        self.backend.outbound.assert_not_called()
        self.backend.outbound.return_value={'status':'prepared'}
        await self.call('whatsapp_prepare_group_media',{'group_id':self.group,'user_instruction':'synthetic','file_id':self.id,'mode':'voice'})
        action,payload=self.backend.outbound.call_args.args
        self.assertEqual(action,'prepare-media');self.assertEqual(payload['recipient'],self.group)
        self.assertEqual(payload['mode'],'voice')
    async def test_explicit_request_required_before_status(self):
        r=await self.call('whatsapp_send_group',dict(self.send,explicit_user_request=False))
        self.assertIn('explicit_user_instruction_required',str(r));self.backend.outbound.assert_not_called()
    async def test_individual_and_mismatched_drafts_never_send(self):
        for draft in [{'draft_id':self.id,'recipient':'15555550123@c.us','kind':'media','status':'prepared'},
                      {'draft_id':'wrong','recipient':self.group,'kind':'text','status':'prepared'}]:
            self.backend.outbound.reset_mock();self.backend.outbound.return_value=draft
            r=await self.call('whatsapp_send_group',self.send)
            self.assertIn('group_draft_required',str(r))
            self.backend.outbound.assert_awaited_once_with('status',{'draft_id':self.id})
    async def test_unknown_submitted_expired_never_dispatch(self):
        for status in ['unknown','sending','submitted','expired','permission_revoked']:
            self.backend.outbound.reset_mock()
            self.backend.outbound.return_value={'draft_id':self.id,'recipient':self.group,'kind':'media','status':status}
            await self.call('whatsapp_send_group',self.send)
            self.backend.outbound.assert_awaited_once_with('status',{'draft_id':self.id})
    async def test_prepared_routes_to_existing_transport(self):
        for kind,action in [('media','send-media'),('text','send')]:
            self.backend.outbound.reset_mock()
            self.backend.outbound.side_effect=[{'draft_id':self.id,'recipient':self.group,'kind':kind,'status':'prepared'},{'status':'submitted'}]
            r=await self.call('whatsapp_send_group',self.send)
            self.assertIn('submitted',str(r))
            self.assertEqual(self.backend.outbound.await_args_list[-1].args,(action,self.send))
            self.assertEqual(self.backend.outbound.await_count,2)

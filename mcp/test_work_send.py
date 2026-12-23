"""Two isolated HTTP connectors; fake WhatsApp transports only."""
import asyncio,base64,hashlib,json,os,subprocess,tempfile,uuid
from pathlib import Path
from unittest import IsolatedAsyncioTestCase
import httpx2 as httpx
from fastmcp.server.auth.providers.jwt import StaticTokenVerifier
from server import Backend,create_server,OWNER
from mcp_files import FilesBackend

class WorkSendTests(IsolatedAsyncioTestCase):
 async def test_pdf_upload_send_groups_idempotency_and_account_isolation(self):
  node,connector=os.environ.get('SOS_TEST_NODE'),os.environ.get('SOS_TEST_CONNECTOR')
  if not node or not connector:self.skipTest('isolated connector runtime required')
  processes=[]
  with tempfile.TemporaryDirectory(prefix='wa-dual-send-') as directory:
   backends=[];roots=[]
   try:
    for label in ('personal','work'):
     root=Path(directory)/label;root.mkdir();roots.append(root)
     (root/'access-key').write_text('synthetic-key')
     p=subprocess.Popen([node,str(Path(connector)/'test/outbound-http-fixture.js'),str(root),'delayed-fixture'],
       stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True);processes.append(p)
     port=await asyncio.wait_for(asyncio.to_thread(p.stdout.readline),15)
     self.assertTrue(port.strip().isdigit())
     backends.append(Backend(base='http://127.0.0.1:'+port.strip(),root=root))
    auth=StaticTokenVerifier(tokens={'synthetic':dict(client_id='test',scopes=['read'],email=OWNER,email_verified=True)})
    work=backends[1]
    app=create_server(backends[0],auth,work=work,work_files=FilesBackend(base=work.base,root=work.root)).http_app(path='/whatsapp',stateless_http=True,json_response=True)
    async with app.router.lifespan_context(app):
     async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url='http://test') as c:
      headers={'Accept':'application/json, text/event-stream','Authorization':'Bearer synthetic'}
      async def call(name,args):
       r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':name,'arguments':args}})
       self.assertEqual(r.status_code,200)
       result=r.json()['result'];self.assertFalse(result.get('isError'),str(result)[:200])
       return result.get('structuredContent') or json.loads(result['content'][0]['text'])
      r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/list'})
      catalog={x['name']:x for x in r.json()['result']['tools']}
      for prefix,account in [('whatsapp_','personal'),('whatsapp_work_','work')]:
       resolver=catalog[prefix+'resolve_recipient']
       self.assertTrue(resolver['annotations']['readOnlyHint'])
       resolved=await call(prefix+'resolve_recipient',{'chat_id':'135777000000001@lid'})
       self.assertEqual(resolved['recipient'],'15555550123@c.us')
       self.assertEqual(resolved['account_id'],account)
       self.assertFalse(resolved['sent']);self.assertFalse(resolved['prepared'])
      self.assertTrue(all(not (root/'calls.json').exists() for root in roots))
      for idx,(prefix,other,acct) in enumerate([('whatsapp_','whatsapp_work_','personal'),('whatsapp_work_','whatsapp_','work')]):
       self.assertTrue(catalog[prefix+'create_group']['annotations']['destructiveHint'])
       self.assertTrue(catalog[prefix+'group_creation_status']['annotations']['readOnlyHint'])
       args=dict(title='Test group',participants=['15555550125@c.us','15555550126@c.us'])
       draft=await call(prefix+'prepare_group_creation',args)
       self.assertEqual(draft['status'],'prepared')
       self.assertEqual(draft['account_id'],acct)
       did=dict(draft_id=draft['draft_id'])
       auth=dict(**did,explicit_user_request=True,user_instruction='Synthetic test only')
       self.assertEqual((await call(other+'create_group',auth))['error'],'group_draft_not_found')
       self.assertEqual((await call(prefix+'create_group',dict(auth,explicit_user_request=False)))['error'],'explicit_user_instruction_required')
       self.assertEqual((await call(prefix+'group_creation_status',did))['status'],'prepared')
       self.assertFalse((roots[idx]/'groups.log').exists())
       created=await call(prefix+'create_group',auth)
       self.assertEqual(created['status'],'created')
       self.assertEqual(created['account_id'],acct)
       self.assertEqual(created['group_id'],'120363123456789012@g.us')
       self.assertEqual([p['status'] for p in created['results']],['added','private_invite_required'])
       self.assertEqual((await call(prefix+'group_creation_status',did))['group_id'],created['group_id'])
       self.assertEqual((await call(prefix+'create_group',auth))['status'],'created')
       self.assertEqual((roots[idx]/'groups.log').read_text().splitlines(),['one'])
      self.assertTrue(all(not (root/'calls.json').exists() for root in roots))
      for suffix in ('prepare_group_creation','create_group','group_creation_status','prepare_text','send_text','send_status','review_send','upload_media','prepare_media','send_media','prepare_group_text','prepare_group_media','send_group'):
       personal=catalog['whatsapp_'+suffix];work_tool=catalog['whatsapp_work_'+suffix]
       self.assertEqual(personal['inputSchema'],work_tool['inputSchema'])
       self.assertEqual(personal['annotations'],work_tool['annotations'])
       self.assertIn('Work',work_tool['description'])
      data=b'%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n'
      upload_id=str(uuid.uuid4());instruction='Envio PDF sintetico desde Work a contacto ficticio'
      args={'upload_id':upload_id,'user_instruction':instruction}
      started=await call('whatsapp_work_upload_media',dict(args,action='begin',filename='prueba.pdf',mime='application/pdf',size=len(data),sha256=hashlib.sha256(data).hexdigest()))
      self.assertEqual(started['account_id'],'work')
      await call('whatsapp_work_upload_media',dict(args,action='append',offset=0,data_base64=base64.b64encode(data).decode()))
      self.assertEqual((await call('whatsapp_work_upload_media',dict(args,action='finish')))['status'],'ready')
      prepare=dict(recipient='15555550123@c.us',file_id=upload_id,mode='document',caption='PDF sintetico',user_instruction=instruction)
      foreign=await call('whatsapp_prepare_media',prepare)
      self.assertIn('error',foreign)
      draft=await call('whatsapp_work_prepare_media',prepare)
      self.assertEqual(draft['status'],'prepared');self.assertEqual(draft['account_id'],'work')
      self.assertFalse((roots[1]/'calls.json').exists())
      send=dict(draft_id=draft['draft_id'],explicit_user_request=False,user_instruction=instruction)
      self.assertEqual((await call('whatsapp_work_send_media',send))['error'],'explicit_user_instruction_required')
      self.assertFalse((roots[1]/'calls.json').exists())
      send['explicit_user_request']=True
      self.assertIn('error',await call('whatsapp_send_media',send))
      self.assertIn('error',await call('whatsapp_send_status',{'draft_id':draft['draft_id']}))
      self.assertEqual((await call('whatsapp_work_send_media',send))['status'],'submitted')
      self.assertEqual((await call('whatsapp_work_send_media',send))['status'],'submitted')
      self.assertEqual(json.loads((roots[1]/'calls.json').read_text()),{'calls':1,'bytes':len(data),'voice':False})
      group=await call('whatsapp_work_prepare_group_media',dict(group_id='120363123456789012@g.us',file_id=upload_id,mode='document',user_instruction=instruction))
      self.assertEqual((await call('whatsapp_work_send_group',dict(send,draft_id=group['draft_id'])))['status'],'submitted')
      self.assertEqual(json.loads((roots[1]/'calls.json').read_text())['calls'],2)
      self.assertFalse((roots[0]/'calls.json').exists())
      self.assertFalse(catalog['whatsapp_work_review_send']['annotations']['readOnlyHint'])
      recipient='15555550123@c.us'
      late=await call('whatsapp_work_prepare_text',dict(recipient=recipient,text='late submission'))
      sent=await call('whatsapp_work_send_text',dict(send,draft_id=late['draft_id']))
      self.assertEqual(sent['status'],'unknown')
      for _ in range(40):
       await asyncio.sleep(0.05)
       result=await call('whatsapp_work_resolve_recipient',{'chat_id':'135777000000001@lid'})
       if result.get('send_updates'):break
      notice=result['send_updates'][0]
      self.assertEqual(set(notice),{'draft_id','kind','submitted_at'})
      self.assertEqual(notice['draft_id'],late['draft_id'])
      self.assertEqual(result['account_id'],'work')
      self.assertFalse((await call('whatsapp_status',{})).get('send_updates'))
      self.assertEqual((await call('whatsapp_work_status',{}))['send_updates'],[notice])
      review=dict(draft_id=late['draft_id'],action='acknowledge',explicit_user_request=True,user_instruction='Dismiss this notice')
      self.assertEqual((await call('whatsapp_review_send',review))['error'],'draft_not_found')
      denied=await call('whatsapp_work_review_send',dict(review,explicit_user_request=False))
      self.assertEqual(denied['error'],'explicit_user_instruction_required')
      self.assertEqual((await call('whatsapp_work_review_send',review))['status'],'submitted')
      self.assertFalse((await call('whatsapp_work_status',{}))['send_updates'])
      missing=await call('whatsapp_work_prepare_text',dict(recipient=recipient,text='missing ID'))
      unknown=await call('whatsapp_work_send_text',dict(send,draft_id=missing['draft_id']))
      self.assertTrue(unknown['review_required'])
      close=dict(review,action='close_unknown',draft_id=missing['draft_id'],user_instruction='Close without resending')
      closed=await call('whatsapp_work_review_send',close)
      self.assertFalse(closed['review_required'])
      self.assertEqual(closed['status'],'unknown')
      self.assertFalse((await call('whatsapp_work_status',{}))['uncertain_sends'])
      self.assertFalse((roots[0]/'calls.json').exists())
      headers['Authorization']='Bearer invalid'
      r=await c.post('/whatsapp',headers=headers,json={'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'whatsapp_work_send_media','arguments':send}})
      self.assertEqual(r.status_code,401)
      self.assertEqual(json.loads((roots[1]/'calls.json').read_text())['calls'],4)
   finally:
    for p in processes:
     p.terminate()
     try:p.wait(timeout=10)
     except subprocess.TimeoutExpired:p.kill();p.wait()
     if p.stdout:p.stdout.close()

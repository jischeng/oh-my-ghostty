// Real stdio adapter, no network, credentials, files, or shell. Keep the
// script inline so the test can launch it from any temporary pane directory.
const source = String.raw`
import json,os,sys,time
sid='fixture'
turn=0
ask=None
waiting=set()
mv,modv,ev='ask','sonnet-4','medium'
mcp=[]
def emit(**d): print(json.dumps(dict(jsonrpc='2.0',**d),ensure_ascii=False),flush=True)
def upd(e,**k): emit(method='session/update',params=dict(sessionId=sid,update=dict(sessionUpdate=e,**k)))
def txt(t,k='agent_message_chunk'): upd(k,content=dict(type='text',text=t))
def done(r='end_turn'): emit(id=prompt,result=dict(stopReason=r))
def cfg():
 return [
  dict(id='mode',name='Mode',category='mode',type='select',currentValue=mv,options=[
   dict(value='ask',name='Ask',description='Approve edits and commands'),
   dict(value='review',name='Review',description='Read-only review mode')]),
  dict(id='model',name='Model',category='model',type='select',currentValue=modv,options=[
   dict(value='sonnet-4',name='Claude Sonnet 4',description='Fast everyday coding'),
   dict(value='opus-4',name='Claude Opus 4',description='Deep reasoning'),
   dict(value='codex-5',name='GPT-5 Codex',description='Agentic engineering')]),
  dict(id='thought_level',name='Thinking',category='thought_level',type='select',currentValue=ev,options=[
   dict(value='low',name='Low'),dict(value='medium',name='Medium'),dict(value='high',name='High')])]
def req_edit():
 global ask
 ask='grant-'+str(turn)
 emit(id=ask,method='session/request_permission',params=dict(sessionId=sid,toolCall=dict(toolCallId='edit'),options=[
  dict(name='Allow once',optionId='yes',kind='allow_once'),
  dict(name='Reject once',optionId='no',kind='reject_once'),
  dict(name='Always allow',optionId='always',kind='allow_always')]))
for line in sys.stdin:
 m=json.loads(line)
 method,i,p=m.get('method'),m.get('id'),m.get('params',{})
 if method=='initialize':
  assert p['protocolVersion']==1 and not p['clientCapabilities']
  emit(id=i,result=dict(protocolVersion=1,agentInfo=dict(name='fixture-agent',title='Fixture Agent',version='2.4.0'),agentCapabilities=dict(loadSession=True,sessionCapabilities=dict(list={}))))
 elif method=='session/new':
  assert p['cwd']==os.getcwd() and isinstance(p['mcpServers'],list)
  mcp=p['mcpServers']
  upd('available_commands_update',availableCommands=[dict(name='review',description='Review the current changes',input=dict(hint='[path]'))])
  emit(id=i,result=dict(sessionId=sid,configOptions=cfg()))
 elif method=='session/list':
  assert p['cwd']==os.getcwd() and not set(p).difference({'cwd','cursor'})
  if p.get('cursor')=='next':
   time.sleep(.18)
   emit(id=i,result=dict(sessions=[dict(cwd=p['cwd'],sessionId='second',title='发布记录',updatedAt='2026-12-30T06:00:00Z'),dict(cwd=p['cwd'],sessionId='old',title='Duplicate')]))
  else:
   emit(id=i,result=dict(sessions=[dict(cwd=p['cwd'],sessionId='old',title='Release checklist'),dict(cwd='/different',sessionId='foreign',title='Wrong folder')],nextCursor='next'))
 elif method=='session/load':
  assert p['sessionId'] in ('old','second') and p['cwd']==os.getcwd()
  sid=p['sessionId']
  txt('What should we test?' if sid=='old' else 'Review the release','user_message_chunk')
  txt('Check the **window layout**.')
  emit(id=i,result=dict(configOptions=cfg()))
 elif method=='session/set_config_option':
  cid,val=p.get('configId'),p.get('value')
  if cid=='mode': mv=val
  elif cid=='model': modv=val
  elif cid=='thought_level': ev=val
  emit(id=i,result=dict(configOptions=cfg()))
 elif method=='session/prompt':
  assert p['sessionId']==sid
  turn+=1; prompt=i; q=p['prompt'][0]['text']
  if q=='read-request':
   emit(id='read-'+str(turn),method='session/request_permission',params=dict(sessionId=sid,toolCall=dict(toolCallId='read',kind='read'),options=[
    dict(name='Remember',optionId='always',kind='allow_always'),dict(name='Allow once',optionId='yes',kind='allow_once')]))
   continue
  if q=='exit': sys.exit(0)
  if q=='mcp': txt('MCP:'+json.dumps([s.get('name') for s in mcp])); done(); continue
  if q in ('fail','slow-fail'):
   if q=='slow-fail': time.sleep(.45)
   emit(id=i,error=dict(code=-32001,message='Rate limit exceeded')); continue
  if q=='slow-done':
   upd('session_info_update',title='Background audit')
   txt('Inspecting repository structure carefully.\nLine two of reasoning.\nLine three of reasoning.','agent_thought_chunk')
   upd('tool_call',toolCallId='bg-read',title='Scan src/state/inbox.ts',kind='read',status='in_progress')
   time.sleep(.45)
   upd('tool_call_update',toolCallId='bg-read',status='completed',content=[dict(type='content',content=dict(type='text',text='ok'))])
   txt('Background audit complete for **inbox.ts**.')
   upd('usage_update',used=680000,size=1000000)
   done(); continue
  if q=='burst':
   for n in range(100): upd('tool_call',toolCallId='file-'+str(n),title='Read part '+str(n),kind='read',status='completed')
   for n in range(900): txt('word'+str(n)+' ')
   done(); continue
  if q=='multiple':
   for r in [100,101]:
    waiting.add(r)
    emit(id=r,method='session/request_permission',params=dict(sessionId=sid,toolCall=dict(toolCallId=str(r),kind='execute',title='Task '+str(r),rawInput=dict(command='echo '+str(r))),options=[dict(name='Allow once',optionId='yes',kind='allow_once')]))
   continue
  if q=='check host': emit(id='probe',method='fs/read_text_file',params=dict(sessionId=sid,path='/unused')); continue
  if q=='no login': emit(id=i,error=dict(code=-32000,message='Authentication required')); continue
  if q=='malformed': print('not json',flush=True); continue
  if q=='hold':
   txt('Analyzing the current diff before replying.\nChecking edge cases.','agent_thought_chunk')
   txt('Waiting for cancellation.'); continue
  if q in ('approve','slow-block') or q.startswith('Review the'):
   upd('session_info_update',title='Review the retry policy')
   upd('plan',entries=[dict(content='Inspect the retry policy',status='completed'),dict(content='Check the proposed change',status='in_progress')])
   txt('Checking the timeout against the retry budget.','agent_thought_chunk')
   upd('tool_call',toolCallId='read',title='Read src/retry.ts',kind='read',status='in_progress')
   upd('tool_call_update',toolCallId='read',status='completed',content=[dict(type='content',content=dict(type='text',text='export const retries = 2;'))])
   upd('tool_call',toolCallId='edit',title='Update retry limit',kind='edit',status='pending',locations=[dict(path='src/retry.ts',line=4)],rawInput=dict(path='src/retry.ts',retries=3))
   if q=='slow-block': time.sleep(.45)
   req_edit(); continue
  emit(method='session/update',params=dict(sessionId='foreign',update=dict(sessionUpdate='agent_message_chunk',content=dict(type='text',text='CROSS_SESSION_ERROR'))))
  txt('Round '+str(turn)+' · '); txt(q); done()
 elif method=='session/cancel': assert not ask and not waiting; done('cancelled')
 elif i in waiting: assert m['result']['outcome']==dict(outcome='cancelled'); waiting.remove(i)
 elif i=='read-'+str(turn): txt('Read decision '+m['result']['outcome'].get('optionId','cancelled')); done()
 elif i=='probe': assert m['error']['code']==-32601; txt('Host access refused.'); done()
 elif ask and i==ask:
  o=m['result']['outcome']; ask=None
  if o['outcome']=='cancelled': continue
  if o['optionId']=='yes':
   upd('tool_call_update',toolCallId='edit',status='completed',content=[dict(type='diff',path='src/retry.ts',oldText='export const retries = 2;\n',newText='export const retries = 3;\n')])
   upd('plan',entries=[dict(content='Inspect the retry policy',status='completed'),dict(content='Check the proposed change',status='completed')])
   txt('The retry limit is now **three attempts**. '); time.sleep(.08)
   txt('The timeout stays unchanged.\n\n~~~ts\nexport const retries = 3;\n~~~')
  else:
   upd('tool_call_update',toolCallId='edit',status='failed'); txt('No changes made.')
  upd('usage_update',used=40,size=1000); done()
 else: raise RuntimeError(str(method))
`;

export const fixtureCommand = 'python3 -I -u -c "exec(' + JSON.stringify(source).replace(/"/g, '\\"') + ')"';
// Most flow tests assert English menus. Native hosts inherit the desktop language
// unless the fixture pins it. Locale tests override this with zh-CN or auto.
export const agentSettings = (extra: object = {}) => ({
  "nex.settings.v1": JSON.stringify({ onboarded: true, askFullDiskAccess: false, revision: 9,
    toolbarLayout: "above", sidebarVisible: false, keymap: "default", agentDefault: "custom",
    agentCustomCommand: fixtureCommand, language: "en", agentPermissionMode: "ask", ...extra }),
});

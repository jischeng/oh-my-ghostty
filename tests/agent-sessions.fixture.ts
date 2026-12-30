// Real stdio adapter, no network, credentials, files, or shell. Keep the
// script inline so the test can launch it from any temporary pane directory.
const source = String.raw`
import json,os,sys,time
sid='fixture'
turn=0
ask=None
waiting=set()
def emit(**data):
 print(json.dumps(dict(jsonrpc='2.0',**data),ensure_ascii=False),flush=True)
def update(event,**kwargs):
 emit(method='session/update',params=dict(sessionId=sid,update=dict(sessionUpdate=event,**kwargs)))
def text(t,kind='agent_message_chunk'):
 update(kind,content=dict(type='text',text=t))
def finish(result='end_turn'):
 emit(id=prompt,result=dict(stopReason=result))
def config(mode='ask'):
 return [dict(id='mode',name='Mode',type='select',currentValue=mode,options=[
  dict(value='ask',name='Ask'),dict(value='review',name='Review')])]
for line in sys.stdin:
 m=json.loads(line)
 method=m.get('method')
 i=m.get('id')
 p=m.get('params',{})
 if method=='initialize':
  assert p['protocolVersion']==1 and not p['clientCapabilities']
  emit(id=i,result=dict(protocolVersion=1,agentCapabilities=dict(loadSession=True,sessionCapabilities=dict(list={}))))
 elif method=='session/new':
  assert p['cwd']==os.getcwd() and p['mcpServers']==[]
  update('available_commands_update',availableCommands=[dict(name='review')])
  emit(id=i,result=dict(sessionId=sid,configOptions=config()))
 elif method=='session/list':
  assert p['cwd']==os.getcwd()
  assert not set(p).difference({'cwd','cursor'})
  if p.get('cursor')=='next':
   time.sleep(.18)
   emit(id=i,result=dict(sessions=[dict(cwd=p['cwd'],sessionId='second',title='发布记录',updatedAt='2026-12-30T06:00:00Z'),dict(cwd=p['cwd'],sessionId='old',title='Duplicate')]))
  else:
   emit(id=i,result=dict(sessions=[dict(cwd=p['cwd'],sessionId='old',title='Release checklist'),dict(cwd='/different',sessionId='foreign',title='Wrong folder')],nextCursor='next'))
 elif method=='session/load':
  assert p['sessionId'] in ('old','second') and p['cwd']==os.getcwd()
  sid=p['sessionId']
  text('What should we test?' if sid=='old' else 'Review the release', 'user_message_chunk')
  text('Check the **window layout**.')
  emit(id=i,result=dict(configOptions=config()))
 elif method=='session/set_config_option':
  emit(id=i,result=dict(configOptions=config(p['value'])))
 elif method=='session/prompt':
  assert p['sessionId']==sid
  turn+=1
  prompt=i
  q=p['prompt'][0]['text']
  if q=='exit': sys.exit(0)
  if q=='burst':
   for n in range(100):
    update('tool_call',toolCallId='file-'+str(n),title='Read part '+str(n),kind='read',status='completed')
   for n in range(900):
    text('word'+str(n)+' ')
   finish()
   continue
  if q=='multiple':
   for request in [100,101]:
    waiting.add(request)
    emit(id=request,method='session/request_permission',params=dict(sessionId=sid,toolCall=dict(toolCallId=str(request),kind='execute',title='Task '+str(request),rawInput=dict(command='echo '+str(request))),options=[dict(name='Allow once',optionId='yes',kind='allow_once')]))
   continue
  if q=='check host':
   emit(id='probe',method='fs/read_text_file',params=dict(sessionId=sid,path='/unused'))
   continue
  if q=='no login':
   emit(id=i,error=dict(code=-32000,message='Authentication required'))
   continue
  if q=='malformed': print('not json',flush=True); continue
  if q=='hold':
   text('Waiting for cancellation.')
   continue
  if q=='approve' or q.startswith('Review the'):
   update('session_info_update',title='Review the retry policy')
   update('plan',entries=[dict(content='Inspect the retry policy',status='completed'),dict(content='Check the proposed change',status='in_progress')])
   text('Checking the timeout against the retry budget.', 'agent_thought_chunk')
   update('tool_call',toolCallId='read',title='Read src/retry.ts',kind='read',status='in_progress')
   update('tool_call_update',toolCallId='read',status='completed',content=[dict(type='content',content=dict(type='text',text='export const retries = 2;'))])
   update('tool_call',toolCallId='edit',title='Update retry limit',kind='edit',status='pending',locations=[dict(path='src/retry.ts',line=4)],rawInput=dict(path='src/retry.ts',retries=3))
   ask='grant-'+str(turn)
   emit(id=ask,method='session/request_permission',params=dict(sessionId=sid,toolCall=dict(toolCallId='edit'),options=[dict(name='Allow once',optionId='yes',kind='allow_once'),dict(name='Reject once',optionId='no',kind='reject_once'),dict(name='Always allow',optionId='always',kind='allow_always')]))
   continue
  emit(method='session/update',params=dict(sessionId='foreign',update=dict(sessionUpdate='agent_message_chunk',content=dict(type='text',text='CROSS_SESSION_ERROR'))))
  text('Round '+str(turn)+' · ')
  text(q)
  finish()
 elif method=='session/cancel':
  assert not ask and not waiting
  finish('cancelled')
 elif i in waiting:
  assert m['result']['outcome']==dict(outcome='cancelled')
  waiting.remove(i)
 elif i=='probe':
  assert m['error']['code']==-32601
  text('Host access refused.')
  finish()
 elif ask and i==ask:
  outcome=m['result']['outcome']
  ask=None
  if outcome['outcome']=='cancelled': continue
  if outcome['optionId']=='yes':
   update('tool_call_update',toolCallId='edit',status='completed',content=[dict(type='diff',path='src/retry.ts',oldText='export const retries = 2;\n',newText='export const retries = 3;\n')])
   update('plan',entries=[dict(content='Inspect the retry policy',status='completed'),dict(content='Check the proposed change',status='completed')])
   text('The retry limit is now **three attempts**. ')
   time.sleep(.08)
   text('The timeout stays unchanged.\n\n~~~ts\nexport const retries = 3;\n~~~')
  else:
   update('tool_call_update',toolCallId='edit',status='failed')
   text('No changes made.')
  update('usage_update',used=40,size=1000)
  finish()
 else:
  raise RuntimeError(str(method))
`;

export const fixtureCommand = 'python3 -I -u -c "exec(' + JSON.stringify(source).replace(/"/g, '\\"') + ')"';
export const agentSettings = (extra: object = {}) => ({
  "nex.settings.v1": JSON.stringify({ onboarded: true, askFullDiskAccess: false, revision: 9,
    toolbarLayout: "above", sidebarVisible: false, keymap: "default", agentDefault: "custom",
    agentCustomCommand: fixtureCommand, ...extra }),
});

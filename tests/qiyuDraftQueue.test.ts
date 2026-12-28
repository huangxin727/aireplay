import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/env.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { RpaRuntimeController } from '../src/rpa/runtimeState.js';
import { QiyuWorkbenchRpa } from '../src/rpa/qiyuWorkbenchRpa.js';
import { visitorTurn, type VisitorBubble } from '../src/rpa/visitorTurn.js';

function desk() {
  const config = loadConfig();
  Object.assign(config.console, {stateFile:'', dbFile:'', metricsFile:'', alertWebhookUrl:''});
  config.session.debounceMs = 0;
  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(config, store);
  runtime.setMode('dry_run');
  runtime.addLog = () => {};
  const reply = (text:string) => ({action:'reply' as const, source:'kb_rag_llm' as const, hits:[], replyText:'答复'+text});
  const calls:string[] = [];
  const api = new QiyuWorkbenchRpa({config, store, runtime, orchestrator:{
    async decide({userText}:{userText:string}) { calls.push(userText); return reply(userText); },
  }} as any) as any;
  const messages = new Map<string,VisitorBubble[]>();
  let active = '';
  const bubble = (text:string):VisitorBubble => ({text, messageId:'m-'+text, imageUrls:[], afterStaff:true});
  const session = (id:string) => {
    messages.set(id, [bubble('问题'+id)]);
    runtime.upsertSession(id,{title:id, status:'ai', aiStage:'thinking'});
    return 'dry_run:'+visitorTurn(messages.get(id)!).fingerprint;
  };
  // 只替代七鱼 DOM，仍走实际排队、切换、消息指纹校验与控制台草稿流程。
  api.readActiveSessionId = async () => active;
  api.readActiveSessionTitle = async () => active;
  api.hasTransferNotice = async () => false;
  api.readVisitorMessages = async () => messages.get(active);
  api.syncSessionTimelineFromDom = async () => {
    runtime.syncDomTimeline(active,active,messages.get(active)!.map(m=>({role:'visitor',text:m.text,messageId:m.messageId})));
    return {visitor:true, staff:false};
  };
  api.readMessageTexts = async () => [];
  api.isLastMessageFromVisitor = async () => true;
  api.openSidebarRow = async (_p:unknown,_s:unknown,_f:unknown,row:{sessionId:string}) => active=row.sessionId;
  api.fillAndOptionallySend = async () => false;
  const visit = async (id:string) => {
    active = id;
    return api.processActiveSession({}, {}, {}, true);
  };
  const select = async () => {
    const rows = [...messages].map(([id,msgs])=>({
      sessionId:id, key:id, title:id, snapshot:msgs.at(-1)!.text, hasUnread:true, isActive:false,
    }));
    return api.clickNextUnreadSession({}, {}, true, {rows, activeHeaderCount:rows.length});
  };
  return {api, runtime, store, messages, session, bubble, visit, select, reply, calls};
}

for (const count of [60,100]) {
  test('演练模式 '+count+' 个任务各用时 50 秒，排队及等待复核超过十分钟仍全部生成草稿', async t=>{
    const {api, runtime, session, select, visit, reply, calls} = desk();
    let now = Date.now();
    t.mock.method(Date,'now',()=>now);
    let waiting:Array<()=>void> = [];
    const ids = Array.from({length:count},(_,i)=>'session-'+(i+1));
    await Promise.all(ids.map(id=>api.decisions.prepare(id,session(id),async()=>{
      await new Promise<void>(resolve=>waiting.push(resolve));
      return reply('问题'+id);
    })));
    for (let i=0;i<count;i+=4) {
      assert.equal(waiting.length,4);
      now+=50_000;
      waiting.splice(0).forEach(resolve=>resolve());
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(api.decisions.activeCount(),count-i-4);
      assert.equal(api.decisions.hasActive(),true);
    }
    now+=9000;
    assert.equal(api.decisions.readyOverdueIds(8000).length,count);
    for (let i=0;i<count;i++) {
      const target = await select();
      assert.ok(target);
      await visit(target.opened);
    }
    for (const id of ids) assert.equal(runtime.getSessionDetail(id)?.pendingDraft?.text,'答复问题'+id);
    assert.equal(api.decisions.hasActive(),false);
    assert.deepEqual(calls,[],'已完成的推理不应重复调用模型');
  });
}

test('客户追加消息后，过期回复和转人工决定都要丢弃',async()=>{
  for (const action of ['reply','handoff']) {
    const {api, session, messages, bubble, store, runtime, visit, reply, calls} = desk();
    const id='session-1';
    const job=await api.decisions.prepare(id,session(id),async()=>action==='reply'
      ? reply('旧问题') : {action,reason:'旧问题',handoffSummary:'旧问题'});
    job.readyAt-=9000;
    messages.get(id)!.push(bubble('已解决'));
    await visit(id);
    assert.equal(store.isHumanTakeover(id),false);
    assert.equal(runtime.getSessionDetail(id)?.pendingDraft?.text,'答复问题session-1\n已解决');
    assert.equal(calls.length,1);
  }
});

test('已归档的任务不复活，出现新的访客消息后才恢复',async()=>{
  const {api,runtime,session,visit,messages,bubble,reply,select} = desk();
  const id='session-7';
  const job=await api.decisions.prepare(id,session(id),async()=>reply('旧问题'));
  job.readyAt-=9000;
  runtime.syncDomTimeline(id,id,[{role:'visitor', text:'问题'+id, messageId:'m-问题'+id}]);
  runtime.markSessionResolved(id);
  await select();
  await visit(id);
  assert.equal(api.decisions.get(id),undefined);
  assert.equal(runtime.getSessionDetail(id)?.status,'resolved');
  assert.equal(runtime.getSessionDetail(id)?.pendingDraft,undefined);
  messages.get(id)!.push(bubble('新问题'));
  await visit(id);
  assert.match(runtime.getSessionDetail(id)?.pendingDraft?.text??'',/新问题/);
});

test('填写期间被归档、人工接管或追加消息，旧草稿不写入控制台', async()=>{
  for (const change of ['archive','manual','append']) {
    const {api,session,runtime,visit,messages,bubble} = desk();
    const id='session-1';
    session(id);
    api.fillAndOptionallySend=async()=>{
      if(change==='archive') runtime.markSessionResolved(id);
      if(change==='manual') runtime.setSessionTakeover(id,true,'客服接管');
      if(change==='append') messages.get(id)!.push(bubble('还有补充'));
      return false;
    };
    await visit(id);
    assert.equal(runtime.getSessionDetail(id)?.pendingDraft,undefined);
    assert.equal(runtime.getSessionDetail(id)?.status,change==='archive'?'resolved':change==='manual'?'human':'ai');
  }
});


test('纯语音不被看图积压阻塞，同时保留文字席位，限流后不再额外扩容',async()=>{
  const {SessionDecisions}=await import('../src/rpa/sessionDecisions.js');
  const jobs=new SessionDecisions(4,75000,8);
  const running=new Map<string,(fail?:boolean)=>void>();
  const add=(id:string,kind:boolean|'voice')=>jobs.prepare(id,id,()=>new Promise((resolve,reject)=>{
    running.set(id,fail=>{running.delete(id);if(fail)reject(Error('限流'));else resolve({action:'silent',reason:'测试'});});
  }),kind,0);
  await Promise.all(Array.from({length:6},(_,i)=>add('图'+i,true)));
  await Promise.all(Array.from({length:4},(_,i)=>add('语音'+i,'voice')));
  await add('文字',false);
  assert.deepEqual([...running.keys()],['图0','图1','图2','语音0','语音1','文字']);
  running.get('语音0')!(true);
  running.get('语音1')!();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(running.size,4);
  assert.equal(running.has('语音2'),false);
  jobs.clear();
  for(const end of running.values())end();
});

test('截图积压时文字仍能执行，持续成功可升至八路，失败后回落到四路',async()=>{
  const {SessionDecisions}=await import('../src/rpa/sessionDecisions.js');
  const jobs=new SessionDecisions(4,75000,8);
  const silent={action:'silent' as const,reason:'测试'};
  const running=new Map<string,(fail?:boolean)=>void>();
  const add=(id:string,vision:boolean)=>jobs.prepare(id,id,()=>new Promise((resolve,reject)=>{
    running.set(id,fail=>{running.delete(id); if(fail) reject(Error('模拟限流'));else resolve(silent);});
  }),vision,0);
  await Promise.all(Array.from({length:8},(_,i)=>add('图'+i,true)));
  assert.equal(running.size,3);
  await Promise.all(Array.from({length:15},(_,i)=>add('文'+i,false)));
  assert.ok(running.has('文0'));
  const finish=async(fail=false)=>{
    running.values().next().value!(fail);
    await new Promise(resolve=>setImmediate(resolve));
  };
  for(let i=0;i<6;i++)await finish();
  assert.equal(jobs.concurrency,8);
  assert.equal(running.size,8);
  await finish(true);
  assert.equal(jobs.concurrency,4);
  for(let i=0;i<4;i++)await finish();
  assert.equal(running.size,4);
  jobs.clear();
  for(const end of running.values())end();
});

test('监控区分排队、生成、待核对、人工等待，重复催问与人工确认不重复计时',t=>{
  const {runtime}=desk();
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const id='session-155';
  const perf=()=>runtime.getSnapshot().responsePerformance;
  runtime.upsertSession(id,{title:'测试客服',status:'ai'});
  runtime.responses.observeRows(new Map([[id,now]]),[now]);
  assert.equal(perf().reading,2);
  now+=3000;
  runtime.responses.track(id,'queued');
  runtime.responses.observeRows(new Map(),[]);
  assert.equal(perf().queued,1);
  now+=27000;
  runtime.responses.track(id,'running');
  assert.equal(perf().running,1);
  assert.equal(perf().overdue,1);
  assert.equal(runtime.getSnapshot().sessions[0].responseWait?.waitMs,30000);
  runtime.responses.transition(id,'ready');
  assert.equal(perf().ready,1);
  const draft={text:'测试草稿',source:'clarify',visitorText:'测试问题',createdAt:now};
  runtime.recordPendingDraft(id,'测试客服',draft);
  now+=32000;
  runtime.recordPendingDraft(id,'测试客服',draft);
  assert.equal(perf().averageMs,30000);
  assert.equal(perf().maxMs,30000);
  assert.equal(perf().overdue,0);
  assert.equal(perf().overdueDrafts,1);
  assert.equal(perf().confirming,1);
  runtime.recordReply(id,'测试客服','测试问题','确认发送','clarify');
  assert.equal(perf().samples,1);
  assert.equal(perf().confirming,0);
  runtime.responses.track(id,'running');
  runtime.setSessionTakeover(id,true,'接管');
  assert.equal(perf().running,0);
  runtime.setMode('paused');
  assert.equal(perf().samples,0);
});

test('仅完整文字缩短合并，预览不能缩短新追加气泡的窗口',async()=>{
  const {TurnDebounce,computeEffectiveDebounceMs}=await import('../src/rpa/visitorTurn.js');
  const delay=(text:string, imageUrls:string[]=[])=>computeEffectiveDebounceMs(2500,{text,imageUrls});
  assert.equal(delay('挂号小票怎么打印？'),1200);
  assert.equal(delay('老师在吗'),5000);
  assert.equal(delay('',['img']),6000);
  assert.equal(delay('怎么操作',['img']),2500);
  const d=new TurnDebounce();
  assert.equal(d.ready('甲','first',1200,5000,3000),true);
  assert.equal(d.ready('乙','first',1200,5000),false);
  assert.equal(d.ready('乙','followup',1200,6100,3000),false);
  assert.equal(d.isDue('乙',1200,7000),false);
  assert.equal(d.isDue('乙',1200,7300),true);
});

test('控制台总览与会话管理显示同一组响应数据，超过30秒区分AI与人工等待',async t=>{
  const {chromium}=await import('playwright');
  const {readFile}=await import('node:fs/promises');
  const browser=await chromium.launch({headless:true,...(process.platform==='win32'?{channel:'chrome'}:{})})
    .catch(error=>{if(!/Executable doesn't exist|not found at/.test(String(error)))throw error;});
  if(!browser)return t.skip('未安装本地浏览器');
  t.after(()=>browser.close());
  const page=await browser.newPage({offline:true,viewport:{width:1440,height:900}});
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  const {runtime}=desk();
  runtime.upsertSession('session-1',{title:'测试诊所',status:'ai',aiStage:'thinking'});
  runtime.responses.track('session-1','queued',Date.now()-35000);
  runtime.responses.complete('session-2',true,Date.now()-40000);
  const html=await readFile('src/rpa/console.html','utf8');
  await page.route('**/*',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/')return route.fulfill({contentType:'text/html;charset=utf-8',body:html});
    if(path==='/api/status')return route.fulfill({json:runtime.getSnapshot()});
    return route.fulfill({json:{}});
  });
  await page.goto('https://example.invalid/');
  await page.locator('.response-strip:not([hidden])').first().waitFor({state:'attached',timeout:4000});
  const strips=await page.locator('.response-strip').allTextContents();
  assert.equal(strips.length,2);
  for(const strip of strips) {
    assert.match(strip,/AI 等待 ≥30 秒 · 1 位/);
    assert.match(strip,/人工确认 ≥30 秒 · 1 份/);
  }
  assert.match(await page.locator('#sessionsBody .wait-clock.late').first().innerText({timeout:2000}),/排队中/);
  assert.deepEqual(errors,[]);
});

test('长语音转写不阻塞其他会话，客户追加说明只用一次转写，跨会话不复用',async()=>{
  const {api,session,messages,visit,bubble,runtime,calls}=desk();
  api.deps.config.asr.enabled=true;
  let release!:(text:string)=>void;
  const wait=new Promise<string>(resolve=>{release=resolve;});
  let attempts=0;
  api.transcribeAudio=async()=>{attempts++;return wait;};
  const voice={...bubble('[客户发送了语音消息]'),audioUrls:['data:audio/wav;base64,UklGRmRlbW8=']};
  session('session-1');
  messages.set('session-1',[voice]);
  await visit('session-1');
  assert.equal(attempts,1);
  session('session-2');
  await visit('session-2');
  assert.ok(runtime.getSessionDetail('session-2')?.pendingDraft);
  messages.get('session-1')!.push(bubble('是挂号小票'));
  await visit('session-1');
  assert.equal(attempts,1);
  release('怎么打印');
  await new Promise(resolve=>setImmediate(resolve));
  await visit('session-1');
  assert.equal(calls.length,2);
  assert.match(calls[1],/是挂号小票.*怎么打印/s);
  assert.match(runtime.getSessionDetail('session-1')!.pendingDraft!.text,/怎么打印/);
  session('session-3');
  messages.set('session-3',[voice]);
  await visit('session-3');
  assert.equal(attempts,2);
});

test('同轮语音和截图并行准备，语音倒序完成也按原始顺序提交',async()=>{
  const {api,session,messages,visit,bubble}=desk();
  api.deps.config.asr.enabled=true;
  api.deps.config.vision.enabled=true;
  const id='session-4';
  session(id);
  messages.set(id, ['MQ==','Mg=='].map((data,i)=>({
    ...bubble('[客户发送了语音消息]'),messageId:String(i),audioUrls:['data:audio/wav;base64,'+data],
    imageUrls:i===0?['https://example.invalid/image.jpg']:[],
  })));
  const done:Record<string,(value:string)=>void>={};
  let read=false,input:any;
  api.transcribeAudio=({audioBuffer}:{audioBuffer:Buffer})=>new Promise(resolve=>{done[String(audioBuffer)]=resolve;});
  api.fetchImagesAsDataUrls=async()=>{read=true;return ['image'];};
  api.deps.orchestrator.decide=async (request:any)=>{input=request;return {action:'silent',reason:'测试'};};
  await visit(id);
  assert.equal(read,true);
  assert.deepEqual(Object.keys(done),['1','2']);
  done['2']('已经退药了');
  done['1']('我现在要退费');
  await new Promise(resolve=>setImmediate(resolve));
  await visit(id);
  assert.match(input.userText,/我现在要退费；已经退药了/);
  assert.deepEqual(input.images,['image']);
});

test('R01 连发语音仅在明确处方模板语境下纠正同音词',async()=>{
  for(const second of ['几种药开成一个处方','设备在哪里打开']) {
    const {api,session,messages,visit,bubble}=desk();
    api.deps.config.asr.enabled=true;
    const id='session-4';
    session(id);
    messages.set(id,['MQ==','Mg=='].map((data,i)=>({
      ...bubble('[客户发送了语音消息]'),messageId:String(i),audioUrls:['data:audio/wav;base64,'+data],
    })));
    api.transcribeAudio=async({audioBuffer}:{audioBuffer:Buffer})=>String(audioBuffer)==='1'?'个人模板，厨房这个咋开':second;
    let input='';
    api.deps.orchestrator.decide=async(request:{userText:string})=>{input=request.userText;return {action:'silent',reason:'测试'};};
    await visit(id);
    assert.ok(input.includes(second.includes('药')?'处方这个咋开':'厨房这个咋开'));
  }
});

test('视频链接更新触发新一轮，只有抽到的帧能作为看图依据，无法读取时回到原有引导',async()=>{
  const {api,session,messages,visit,bubble,runtime}=desk();
  api.deps.config.vision.enabled=true;
  const id='session-5';
  session(id);
  const msg={...bubble('[客户发送了视频/录屏]'),videoUrls:['blob:one']};
  messages.set(id,[msg]);
  const seen:any[]=[];
  api.analyzeClip=async (_frame:unknown,url:string)=>url==='blob:one'?{frames:['first','last'],speech:'打印按钮在哪里'}:undefined;
  api.deps.orchestrator.decide=async (request:any)=>{
    seen.push(request);
    return {action:'reply',source:'vision_rag_llm',replyText:'识别到操作',hits:[]};
  };
  await visit(id);
  assert.deepEqual(seen[0].images,['first','last']);
  assert.equal(seen[0].expectedImages,2);
  assert.equal(seen[0].recordingOnly,true);
  assert.match(seen[0].userText,/打印按钮在哪里/);
  msg.videoUrls=['blob:two'];
  await visit(id);
  assert.equal(seen.length,1);
  assert.match(runtime.getSessionDetail(id)!.pendingDraft!.text,/截图|截一张/);
});

test('同轮截图和录屏不合并为一张图，长段无关背景音不覆盖客户问题',async()=>{
  const {api,session,messages,visit,bubble}=desk();
  api.deps.config.vision.enabled=true;
  const seen:any[]=[];
  api.fetchImagesAsDataUrls=async()=>['photo'];
  api.deps.orchestrator.decide=async (request:any)=>{seen.push(request);return {action:'silent',reason:'测试'}};
  for(const [i,speech] of ['孩子今天体育课安排在下午，家长请早点来接。','家长给孩子挂号后，这个打印按钮点不了。'].entries()){
    const id='session-'+(i+50);
    session(id);
    messages.set(id,[{...bubble('这个怎么处理[客户发送了视频/录屏]'),imageUrls:['photo'],videoUrls:['blob:one']}]);
    api.analyzeClip=async()=>({frames:['last'],speech});
    await visit(id);
    assert.equal(seen[i].recordingOnly,false);
    assert.deepEqual(seen[i].images,['photo','last']);
    assert.equal(seen[i].userText.includes(speech),i===1);
  }
});

test('媒体任务被接管后不会进入编排器、发送或生成草稿',async()=>{
  const {api,session,messages,visit,bubble,runtime,calls}=desk();
  api.deps.config.asr.enabled=true;
  const id='session-6';
  session(id);
  messages.set(id,[{...bubble('[客户发送了语音消息]'),audioUrls:['data:audio/wav;base64,UklGRmRlbW8=']}]);
  let release!:(text:string)=>void;
  api.transcribeAudio=()=>new Promise<string>(resolve=>{release=resolve;});
  await visit(id);
  runtime.setSessionTakeover(id,true,'人工已介入');
  release('挂号小票');
  await new Promise(resolve=>setImmediate(resolve));
  await visit(id);
  assert.equal(calls.length,0);
  assert.equal(runtime.getSessionDetail(id)?.pendingDraft,undefined);
});

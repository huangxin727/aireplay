import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:http';
import Fastify from 'fastify';
import {loadConfig} from '../src/config/env.js';
import {KnowledgeBaseRetriever} from '../src/kb/retriever.js';
import {InMemorySessionStore} from '../src/store/memoryStore.js';
import {ReplyOrchestrator} from '../src/ai/orchestrator.js';
import {editTitle} from '../src/domain/workflows.js';
import {groupsFor,phraseRouter,configurePhrases,environment,digest,trialSet,writeState} from '../src/learning/phrases.js';
import {Budget,type Arm} from '../src/evaluation/cloudRun.js';
import {compareArms,EvaluationLab,diagnose,correctionStatus,recordCheck} from '../src/evaluation/lab.js';
import {RpaRuntimeController} from '../src/rpa/runtimeState.js';
import {qualityRoutes} from '../src/rpa/quality.js';

const cfg=()=>{
  const c=loadConfig();
  c.kb.dir=path.join(os.tmpdir(),'gp-lab-isolated-nonexistent');
  c.kb.enabled=true;c.kb.vectorEnabled=false;c.ai.mode='echo';c.console.metricsFile='';
  c.ai.apiKey='test-only';c.ai.baseUrl='http://127.0.0.1:1/v1';
  return c;
};
const doc={id:'official',isFaq:false,source:'光谱云诊标准常见回复库(图文版).docx > '+editTitle,question:editTitle,
  content:editTitle+' 进入采购入库，打开采购入库单，点击修改，保存。 https://weixin.qq.com/sph/test',images:['demo.png']};
const group=groupsFor([])[0];
async function temp(t:test.TestContext){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'gp-lab-'));
  t.after(()=>fs.rm(folder,{force:true,recursive:true}));
  return folder;
}

test('口语候选默认不生效，精确命中才参与分流，保留原单图文与视频',async t=>{
 const config=cfg();config.kb.dir=await temp(t);
 const kb=new KnowledgeBaseRetriever([doc]);
 const generator={async generateReply(){return '[NEED_HANDOFF]'}};
 const q=group.aliases[0];
 const resolve=phraseRouter([group],{[group.id]:100});
 assert.equal(phraseRouter([group],{})(q,'s'),undefined);
 assert.equal(resolve(q+'？','s'),group.canonical);
 for(const x of ['不是'+q,q+'，我还要退货','打印机坏了','新货入库','入库单数量填错','右边没有按钮'])assert.equal(resolve(x,'s'),undefined);
 let applied=0;
 const bot=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever:kb,replyGenerator:generator,
   routePhrase:resolve,onPhrase:()=>{applied++}});
 const d=await bot.decide({sessionId:'s',uid:'u',userText:q});
 assert.equal(applied,1);assert.equal(d.action,'reply');
 assert.deepEqual(d.workflowIds,['采购入库纠错']);assert.deepEqual(d.replyImages,['demo.png']);
 assert.match(d.replyText,/修改有效期/);assert.match(d.replyText,/weixin\.qq\.com/);
 const wrong=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever:new KnowledgeBaseRetriever([{...doc,content:'错误资料'}]),
   replyGenerator:generator,routePhrase:resolve,onPhrase:()=>{applied++}});
 await wrong.decide({sessionId:'s',uid:'u',userText:q});assert.equal(applied,1);
});

test('纠正复测按内容、知识库和模型配置持久化，原纠正停用后候选失效',async t=>{
 const c=cfg();c.kb.dir=await temp(t);
 const kb=new KnowledgeBaseRetriever([doc]);
 const row={enabled:true,question:'采购入库单有效期填错了怎么办',answer:'打开采购入库单，点击修改有效期后保存。',updatedAt:1};
 const rows=groupsFor([row]);
 assert.ok(rows[0].aliases.some(q=>q.includes('手滑打岔')));
 assert.notEqual(rows[0].id,groupsFor([{...row,enabled:false}])[0].id);
 const env=environment(c,kb);
 await recordCheck(c,kb,row,{action:'reply',replyText:row.answer,source:'kb_rag_llm',workflowIds:['采购入库纠错'],hits:[]});
 assert.equal(await correctionStatus(c.kb.dir,row,env),'复测需核对');
 await recordCheck(c,kb,row,{action:'reply',replyText:row.answer+' https://weixin.qq.com/sph/test',replyImages:['demo.png'],source:'kb_rag_llm',workflowIds:['采购入库纠错'],hits:[]});
 assert.equal(await correctionStatus(c.kb.dir,row,environment(c,new KnowledgeBaseRetriever([doc]))),'复测通过');
 assert.equal(await correctionStatus(c.kb.dir,{...row,updatedAt:2},env),'待复测');
 c.ai.model+='-new';assert.equal(await correctionStatus(c.kb.dir,row,environment(c,kb)),'待复测');
});

test('评测预算、停止和归因不把服务异常或连带静默误记为正确',()=>{
 const controller=new AbortController(),b=new Budget(controller.signal,1);
 b.start('规划');b.end(15);assert.equal(b.tokens,15);assert.throws(()=>b.start('生成'),/上限/);
 controller.abort();assert.throws(()=>b.check(),/停止/);
 const t={turnIndex:1,userText:'问法',hadImage:false,actualAction:'clarify' as const,replyOrReason:'',sources:[],ms:1};
 assert.equal(diagnose({...t,serviceError:'超时'}),'模型服务异常');
 assert.equal(diagnose({...t,blockedByHandoff:1}),'接管后连带静默');
 assert.equal(diagnose({...t,failReason:'首轮附件与正式资料不符'}),'附件匹配错误');
 assert.equal(diagnose({...t,workflowIds:['库存'],failReason:'操作不符'},{...t,workflowIds:['库存']}),'上下文判断错误');
});

test('对照报告门槛、人工确认、分批生效和重启后撤回',async t=>{
 const c=cfg();c.kb.dir=await temp(t);
 const kb=new KnowledgeBaseRetriever([doc]),lab=new EvaluationLab(c,()=>kb,c.kb.dir);
 const make=(pass:boolean)=>({scenarios:[{id:'pilot-alias-1',title:'试点',turns:[{turnIndex:1,userText:group.aliases[0],
   passed:pass,aliasUsed:pass,actualAction:'answer',replyOrReason:'测试',sources:[],ms:1}]}],totalCheckpoints:1,passedCheckpoints:pass?1:0,
   serviceErrors:0,calls:1,tokens:100,metered:1,p95Ms:100,modelTurns:1} as Arm);
 const a=make(false),b=make(true),result=compareArms(a,b);
 assert.equal(result.eligible,true);assert.equal(compareArms(b,a).eligible,false);
 assert.equal(compareArms(a,{...b,p95Ms:140}).eligible,false);
 assert.equal(compareArms(a,{...b,serviceErrors:1}).eligible,false);
 const cmd={action:'release',percent:10,confirmed:true,group:group.id,id:'test'};
 await assert.rejects(lab.command(cmd),/通过试点/);
 await writeState(path.join(c.kb.dir,'index.json'),['test']);
 await writeState(path.join(c.kb.dir,'test.json'),{id:'test',kind:'pilot',group:group.id,sample:digest(trialSet(group)),at:Date.now(),env:environment(c,kb),result});
 await assert.rejects(lab.command({...cmd,confirmed:false}),/发布范围/);
 await assert.rejects(lab.command({...cmd,percent:100}),/10%/);
 await lab.command(cmd);
 const variants=new Set(Array.from({length:100},(_,i)=>kb.routePhrase?.(group.aliases[0],String(i))));
 assert.equal(variants.size,2);
 await lab.command({...cmd,percent:100});
 const restored=new KnowledgeBaseRetriever([doc]);
 await configurePhrases(c,restored,[]);
 assert.equal(restored.routePhrase?.(group.aliases[0],'s'),group.canonical);
 await lab.command({...cmd,percent:0});await configurePhrases(c,restored,[]);
 assert.equal(restored.routePhrase?.(group.aliases[0],'s'),undefined);
 c.ai.model+='-changed';
 await assert.rejects(lab.command(cmd),/通过试点/);
});

test('云端评测请求隔离、禁止重复任务、可停止，不写入七鱼会话',async t=>{
 const dir=await temp(t),c=cfg();c.kb.dir=dir;
 const server=createServer((_req,res)=>setTimeout(()=>res.end('{}'),150));
 await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
 t.after(()=>{server.closeAllConnections();server.close()});
 const addr=server.address();assert.ok(addr&&typeof addr==='object');
 c.ai.mode='llm';c.ai.baseUrl='http://127.0.0.1:'+addr.port+'/v1';
 const kb=new KnowledgeBaseRetriever([doc]),lab=new EvaluationLab(c,()=>kb,dir);
 await assert.rejects(lab.command({action:'run',kind:'pilot',limit:10,group:group.id}),/确认/);
 const start={action:'run',kind:'pilot' as const,confirmed:true,group:group.id,limit:1};
 await lab.command(start);await assert.rejects(lab.command(start),/等待/);
 lab.stop();for(let i=0;i<60&&lab.running;i++)await new Promise(r=>setTimeout(r,20));
 const v=await lab.view();assert.equal(v.job?.status,'已停止');assert.equal(v.run,undefined);
 assert.equal(kb.routePhrase,undefined);
});

test('现场发送确认数不足与错误操作单独排队，控制台评测接口沿用请求校验',async t=>{
 const c=cfg();c.kb.dir=await temp(t);
 const runtime=new RpaRuntimeController(c,new InMemorySessionStore(),new KnowledgeBaseRetriever([doc]));
 const app=Fastify();app.register(qualityRoutes,{runtime});t.after(()=>app.close());
 runtime.appendSessionMessage('s','test',{role:'visitor',text:'新到货怎么增加库存'});
 runtime.recordReply('s','test','新到货怎么增加库存','请直接用盘点','kb_rag_llm',undefined,2,1,['账实不符盘点'],['正式资料']);
 const data=(await app.inject({url:'/quality/data'})).json();
 assert.equal(data.evaluation.groups[0].percent,0);
 assert.ok(data.queue.some((r:{group:string})=>r.group==='发送异常'));
 assert.ok(data.queue.some((r:{group:string})=>r.group==='现场核对'));
 assert.equal((await app.inject({url:'/quality/lab',method:'POST',payload:{action:'run'}})).statusCode,403);
 assert.equal((await app.inject({url:'/quality/lab',method:'POST',headers:{'x-quality':'local'},payload:{action:'run',kind:'smoke',limit:1,confirmed:true}})).statusCode,400);
});

import {getAllWorkflows} from '../src/domain/workflows.js';
import {targetedQuestion} from '../src/ai/targetedQuestions.js';

function serviceSetup(){
 const config=cfg();
 config.vision.enabled=true;
 const sources:Record<string,string>={
  重复入库退货:'重复入库时进入采购入库，打开单据，在右下角选择退货。',
  重新收费:'在收费页面的右下角点击重新收费即可。',
  收费与药房:'退费同时进行退药，也可在药房退药后返回收费页面点击退费，已执行项目先撤销执行。',
  收费扫码识别药品:'先核对追溯码标识码和条形码，也可以直接输入药品名称查找。',
  收费后库存未变化:'先在药房查看发药记录，已经发药请到库存信息查看变动记录中的出入库明细。',
  处方医嘱打印:'在管理的打印设置，处方打印配置勾选医嘱后保存。',
  复诊未生成新记录:'右下角显示保存说明还在编辑历史处方，显示编辑时再点复诊。',
  医保对码入口:'按规格和两定核对医保码，点击名称输入框选择档案。',
  医保对码提醒:'先核对药品规格，再核对生产厂家。',
  有库存提示库存不足:'请核对规格和生产厂家是否一致。',
  补录历史处方:'接诊时间实时生成，无法修改，补录历史处方是不可以的。',
  零售选择接诊人:'零售收费时选择接诊人。',
  医疗收费票据打印:'使用专门的票据纸和针式打印机。',
 };
 const items=Object.entries(sources).map(([id,answer])=>{
  const w=getAllWorkflows().find(w=>w.id===id)!;
  return {id,source:w.source??'光谱云诊标准常见回复库(图文版).docx > '+w.title,
    isFaq:!!w.source,question:w.title,answer,content:w.title+'\n'+answer};
 });
 return {config,kbRetriever:new KnowledgeBaseRetriever([doc,...items])};
}

function serviceConversation(){
 const store=new InMemorySessionStore();
 const bot=new ReplyOrchestrator({...serviceSetup(),store,
  replyGenerator:{async generateReply(){return '[NEED_HANDOFF]'}},
  visionAnalyzer:{async analyze(){throw Error('文本不应触发视觉请求')}}});
 return async(sessionId:string,userText:string)=>{
  const d=await bot.decide({sessionId,uid:'unit',userText,deferState:true});
  if(d.action==='reply')bot.recordExchange(sessionId,userText,d.replyText,undefined,false,undefined,
    {workflowIds:d.workflowIds,clarification:d.source==='clarify',pendingTopics:d.pendingTopics,askedSlot:d.askedSlot});
  return d;
 };
}

test('信息不足时问业务分歧，不猜具体原因，也不默认索要截图',async()=>{
 const ask=serviceConversation();
 const prompts:[string,RegExp][]=[
  ['退费后右下角的重新收费怎么点不了',/状态.*重新收费/],
  ['药我退了现在怎么重新收费',/重新收费.*原收费单/],
  ['有库存，收款时为什么查不到药品',/药名.*扫码.*库存不足/],
  ['接诊人在哪勾选呀',/零售收费.*问诊/],
  ['想补登昨天的接诊',/处方.*时间.*病历/],
  ['请问打印机必须用蓝牙连接吗',/手机.*电脑.*型号/],
  ['这个要配什么打印纸呢',/小票.*处方.*型号/],
 ];
 for(const [q,required] of prompts){
  const d=await ask(q,q);assert.equal(d.action,'reply',q);assert.equal(d.source,'clarify',q);
  assert.match(d.replyText,required);assert.doesNotMatch(d.replyText,/截图|条形码没|需要连接蓝牙/);
 }
});

test('重复办理采购与单张填多数值分别走退货、修改原单',async()=>{
 const ask=serviceConversation();
 for(const [sid,a,id] of [['one','数量多填了','采购入库纠错'],['two','同一笔做了两次','重复入库退货']]){
  const q=await ask(sid,'这笔采购入库多录了怎么办');
  assert.equal(q.action,'reply');assert.equal(q.source,'clarify');
  const d=await ask(sid,a);assert.equal(d.action,'reply');assert.deepEqual(d.workflowIds,[id]);
  assert.match(d.replyText,sid==='one'?/修改.*数量/:/采购入库.*右下角.*退货/);
  assert.doesNotMatch(d.replyText,/盘点|删除档案/);
 }
 const d=await ask('three','这批重复入库了，咋删掉多出来的呀');
 assert.equal(d.action,'reply');assert.match(d.replyText,/采购入库.*退货/);
 assert.doesNotMatch(d.replyText,/直接删|盘点/);
});

test('退药、完成退费以及重收入口异常分开处理，禁止重复收款',async()=>{
 const ask=serviceConversation();
 for(const [id,text,expect] of [['a','显示已退费','重新收费'],['b','药房已经退药了还没退费','收费与药房']]){
  await ask(id,'我退了药，怎么重新收费');
  const d=await ask(id,text);assert.equal(d.action,'reply');assert.deepEqual(d.workflowIds,[expect]);
  if(id==='b')assert.doesNotMatch(d.replyText,/重新收费/);
 }
 await ask('c','退费后无法重新收费');
 const blocked=await ask('c','显示已退费，按钮是灰色的');
 assert.equal(blocked.action,'handoff');assert.match(blocked.handoffSummary??'',/退费后无法重新收费.*灰色/);
});

test('收费看不到药先问检索方式，确认扫码后才提示维护条码',async()=>{
 const ask=serviceConversation();
 for(const [sid,text] of [['scan','是扫码识别不了'],['stock','显示库存不足'],['name','手动输入药名搜不到']]){
  await ask(sid,'库存有货，零售收费时找不到');
  const d=await ask(sid,text);
  if(sid==='name'){assert.equal(d.action,'handoff');continue}
  assert.equal(d.action,'reply');
  if(sid==='scan')assert.match(d.replyText,/条形码/);
  else {assert.match(d.replyText,/规格.*生产厂家/);assert.doesNotMatch(d.replyText,/条形码/)}
 }
});

test('补录处方必须先确认目标，医疗问题继续转人工，病历不套用处方限制',async()=>{
 const ask=serviceConversation();
 for(const [id,text] of [['p','以前的处方'],['m','已有的病历'],['r','以前的处方怎么吃']]){
  await ask(id,'昨天接诊忘了补录');
  const d=await ask(id,text);
  if(id==='p'){assert.equal(d.action,'reply');assert.match(d.replyText,/不能补录/)}
  else assert.equal(d.action,'handoff');
 }
 const isolated=await ask('isolated','以前的处方');assert.equal(isolated.action,'handoff');
 await ask('retail','接诊人怎么选');
 const next=await ask('retail','零售收费');assert.equal(next.action,'reply');assert.match(next.replyText,/零售收费.*接诊人/);
});

test('打印耗材与连接不重复询问已知条件，明确票据后给正式说明',async()=>{
 const ask=serviceConversation();
 assert.doesNotMatch(targetedQuestion('我电脑的打印机要连蓝牙吗').ask??'',/手机还是电脑/);
 assert.doesNotMatch(targetedQuestion('DL-720C打印机用什么打印纸').ask??'',/型号/);
 await ask('p','打印机需要用蓝牙吗');
 const device=await ask('p','用手机');
 assert.equal(device.action,'reply');assert.equal(device.source,'clarify');
 assert.match(device.replyText,/型号/);assert.doesNotMatch(device.replyText,/手机还是电脑/);
 const last=await ask('p','型号是DL-111');assert.equal(last.action,'handoff');
 await ask('paper','要配哪种打印纸');const response=await ask('paper','医疗收费票据');
 assert.equal(response.action,'reply');assert.match(response.replyText,/票据纸.*针式打印机/);
});

test('控制台追问评测集离线逐轮校验动作、流程与答复',async()=>{
 const {TARGETED_SCENARIOS}=await import('../src/evaluation/targetedSet.js');
 const ask=serviceConversation();
 assert.equal(TARGETED_SCENARIOS.length,9);
 for(const s of TARGETED_SCENARIOS){
  assert.equal(s.turns.length,2);
  for(const t of s.turns){
   const d=await ask(s.id,t.userText);
   assert.equal(d.action,'reply',s.title);
   const e=t.expect!;
   assert.equal(d.source==='clarify'?'clarify':'answer',e.action,s.title);
   if(e.workflow)assert.deepEqual(d.workflowIds,[e.workflow],s.title);
   if(e.required)assert.match(d.replyText,e.required,s.title);
   if(e.blocked)assert.doesNotMatch(d.replyText,e.blocked,s.title);
  }
 }
});

import {DIALOGUE_SCENARIOS} from '../src/evaluation/dialogueSet.js';
import {runLongDialogEvaluation} from '../src/evaluation/longDialogMetrics.js';
import {reviewSignal} from '../src/learning/reviewSignals.js';
import {conversationRevision} from '../src/ai/conversation.js';
import type {SessionMessageEntry} from '../src/rpa/runtimeState.js';

test('连续补充、换题及纠正的 8 组回归，首次明确有效期时必须附带可用图文和视频',async()=>{
 const report=await runLongDialogEvaluation({...serviceSetup(),offline:true,scenarios:DIALOGUE_SCENARIOS,
   replyGenerator:{async generateReply(){return '[NEED_HANDOFF]'}}});
 assert.equal(report.totalCheckpoints,22);
 assert.equal(report.passedCheckpoints,22,JSON.stringify(report.scenarios.flatMap(s=>s.turns.filter(t=>!t.passed).map(t=>[s.id,t.failReason]))));
 const media=report.scenarios.find(s=>s.id==='revise-expiry')!.turns.at(-1)!.media;
 assert.deepEqual(media,{expectedImages:1,presentImages:1,expectedVideo:true,presentVideo:true});
});

test('改口必须有已发送的同题上下文，不能把假设、附加风险或旧消息转换成简单修改',async()=>{
 const prior=targetedQuestion('入库多录了怎么办').ask!;
 const h=[{role:'user' as const,content:'入库多录了怎么办',timestamp:10},{role:'assistant' as const,content:prior,timestamp:15}];
 const state={lastReply:prior,updatedAt:15};
 const answer='不是重复入库，是数量填多了';
 assert.match(conversationRevision(h,state,answer,20)!,/入库单数量/);
 assert.equal(conversationRevision(h,state,answer,3_600_010),undefined);
 assert.equal(conversationRevision(h,{...state,editButton:'灰色'},answer,20),undefined);
 assert.equal(conversationRevision(h,{...state,fromStaff:true},answer,20),undefined);
 assert.equal(conversationRevision(h,{...state,lastReply:'新回复'},answer,20),undefined);
 assert.equal(conversationRevision(h,{...state,pendingTopics:[{goal:'打印',query:'打印机',status:'answered'}]},answer,20),undefined);
 for(const text of ['如果'+answer,answer+'吗？',answer+'已经卖了',answer+'，另外退费怎么操作','不是重复入库'])
   assert.equal(conversationRevision(h,state,text,20),undefined,text);
 const ask=serviceConversation();
 await ask('x',h[0].content);
 assert.equal((await ask('x',answer+'，已经卖了')).action,'handoff');
 await ask('y',h[0].content);
 const price=await ask('y','不是重复入库，是进价填错了');
 assert.equal(price.action,'reply');assert.match(price.replyText,/修改进价/);
});

test('现场核对只提取相邻纯文本反馈，跳过超时、隐私、图片和人工插话',()=>{
 const v:SessionMessageEntry={role:'visitor',text:'库存有药，收费选不到',time:1};
 const a:SessionMessageEntry={role:'ai',text:'请问怎么查找药品？',time:2,evidence:{
   source:'clarify',workflows:[],sources:[],expectedImages:0,sentImages:0,hasVideo:false}};
 const f:SessionMessageEntry={role:'visitor',text:'不是扫码，是提示库存不足',time:8};
 assert.equal(reviewSignal([v,a,f],2)?.reason,'客户澄清意图');
 assert.equal(reviewSignal([v,a,{...f,text:'说错了，是扫码'}],2)?.reason,'客户更正信息');
 assert.equal(reviewSignal([v,a,{...f,text:'好的，解决了'}],2),undefined);
 for(const m of [{...f,time:3_600_020},{...f,text:'还是不行，电话13800000000'},{...f,images:['demo']}])
  assert.equal(reviewSignal([v,a,m],2),undefined);
 assert.equal(reviewSignal([v,a,{...a,role:'staff'},f],3),undefined);
 assert.equal(reviewSignal([v,{...a,evidence:{...a.evidence!,hasVideo:true}},f],2),undefined);
});

test('现场核对可复原上轮问答和业务流程，查看不发布任何口语',async t=>{
 const c=cfg();c.kb.dir=await temp(t);
 const runtime=new RpaRuntimeController(c,new InMemorySessionStore(),new KnowledgeBaseRetriever([doc]));
 const app=Fastify();app.register(qualityRoutes,{runtime});t.after(()=>app.close());
 const visit=(text:string)=>runtime.appendSessionMessage('s','test',{role:'visitor',text});
 visit('入库多录了怎么办');
 runtime.recordReply('s','test','入库多录了怎么办',targetedQuestion('入库多录了怎么办').ask!,'clarify');
 visit('做了两次');
 runtime.recordReply('s','test','做了两次','采购入库找到对应单据进行退货','kb_faq_direct',undefined,0,0,['重复入库退货']);
 visit('说错了，只有一张单，数量填错了');
 const data=(await app.inject({url:'/quality/data'})).json();
 const row=data.queue.find((x:{feedback?:unknown})=>x.feedback);
 assert.equal(row.group,'现场核对');assert.equal(row.feedback.length,2);assert.equal(row.feedback[0].clarification,true);
 assert.deepEqual(row.feedback[1].workflowIds,['重复入库退货']);
 const resp=await app.inject({url:'/quality/test',method:'POST',headers:{'x-quality':'local'},payload:{text:row.question,turns:row.feedback}});
 assert.equal(resp.statusCode,200);assert.match(resp.json().text,/修改入库数量/);
 assert.deepEqual(data.corrections,[]);assert.equal(data.evaluation.groups[0].percent,0);
});

test('客户只回答字段名称时沿用刚确认的入库原单，不能跨会话推断',async()=>{
 const ask=serviceConversation();
 for(const field of ['有效期','数量','进价']){
  await ask(field,'入库多录了怎么办');
  const follow=await ask(field,'不是重复入库');
  assert.equal(follow.action,'reply');assert.equal(follow.source,'clarify');
  const d=await ask(field,field);
  assert.equal(d.action,'reply');assert.deepEqual(d.workflowIds,['采购入库纠错']);
  assert.match(d.replyText,new RegExp('修改.*'+field));
  if(field==='有效期')assert.deepEqual(d.replyImages,['demo.png']);
 }
 const isolated=await ask('other','数量');
 assert.equal(isolated.action==='reply'&&isolated.workflowIds?.includes('采购入库纠错')===true,false);
});

test('找不到修改按钮后确认已开原单，直接追问单据状态，收到状态后交接',async()=>{
 const ask=serviceConversation();
 const id='missing-edit';
 await ask(id,'采购入库单数量填错了怎么修改');
 const entry=await ask(id,'找不到修改按钮');
 assert.equal(entry.action,'reply');assert.equal(entry.askedSlot,'orderOpened');
 const next=await ask(id,'已打开原单');
 assert.equal(next.action,'reply');assert.equal(next.askedSlot,'orderStatus');
 assert.match(next.replyText,/状态/);assert.doesNotMatch(next.replyText,/有没有|右侧|点击修改/);
 const last=await ask(id,'显示已审核');
 assert.equal(last.action,'handoff');assert.match(last.handoffSummary??'',/已审核/);
});

test('已说退药未退费时不重复确认，客户表示已解决时不再检索或转人工',async()=>{
 const ask=serviceConversation();
 const d=await ask('refund','退药了还没退费怎么重新收费');
 assert.equal(d.action,'reply');assert.deepEqual(d.workflowIds,['收费与药房']);
 assert.match(d.replyText,/收费页面.*退费/);assert.doesNotMatch(d.replyText,/重新收费/);
 for(const text of ['这下可以了谢谢','可以了，谢谢老师','现在好了','刚才好了','打印出来了，谢谢您']){
  await ask(text,'已退费后怎么重新收费');
  const result=await ask(text,text);
  assert.equal(result.action,'silent',text);assert.equal(result.feedbackKind,'explicit_confirmed');
 }
 await ask('next','已退费后怎么重新收费');
 const next=await ask('next','好了，另外问一下入库多录了怎么办');
 assert.equal(next.action,'reply');assert.equal(next.prevResolved,true);assert.match(next.replyText,/入库/);
});

test('原单追问中的“是的”仅用于确认已打开，不再次要求找修改按钮',async()=>{
 const ask=serviceConversation();
 await ask('opened','采购入库单数量填错了怎么修改');
 await ask('opened','找不到修改按钮');
 const next=await ask('opened','是的');
 assert.equal(next.action,'reply');assert.equal(next.askedSlot,'orderStatus');
 assert.doesNotMatch(next.replyText,/有没有|点击修改/);
});

test('采购原单纠错保留首轮图文视频，已看到修改按钮后直接核对有效期并保存',async()=>{
 const ask=serviceConversation();
 const first=await ask('edit-step','采购入库有效期填错怎么改');
 assert.equal(first.action,'reply');assert.deepEqual(first.replyImages,['demo.png']);
 assert.match(first.replyText,/weixin\.qq\.com/);
 const opened=await ask('edit-step','原单已打开');
 assert.match(opened.replyText,/右侧.*修改/);
 const next=await ask('edit-step','看到了修改按钮，下一步呢');
 assert.deepEqual(next.workflowIds,['采购入库纠错']);
 assert.match(next.replyText,/修改.*有效期.*保存/);
 assert.doesNotMatch(next.replyText,/有没有|打开.*原单|手动入库/);
 await ask('gray','采购入库有效期填错怎么改');
 const blocked=await ask('gray','看到了修改按钮，但是灰色的点不了');
 assert.doesNotMatch(blocked.replyText??'',/修改.*有效期.*保存/);
});

test('有重收诉求且原收费单明确已退费才推进，仍在退款或换题时不套用重收',async()=>{
 const ask=serviceConversation();
 for(const id of ['ok','pending','switch','conditional']){
  const first=await ask(id,'退药了还没退费怎么重新收费');
  assert.deepEqual(first.workflowIds,['收费与药房']);
 }
 const next=await ask('ok','原单显示已退费，下一步呢');
 assert.deepEqual(next.workflowIds,['重新收费']);
 assert.match(next.replyText,/右下角.*重新收费/);
 assert.equal((await ask('pending','原单显示退费中，下一步呢')).action,'handoff');
 for(const [id,q] of [['switch','另外问下采购入库有效期填错怎么改'],['conditional','如果显示已退费，下一步呢']]){
  const result=await ask(id,q);
  assert.doesNotMatch(result.replyText??'',/点击.*重新收费/);
 }
});

test('已发药继续查变动记录，库存不足已核对规格和厂家则带核对结果转人工',async()=>{
 const ask=serviceConversation();
 const d=await ask('s','收费后库存没有变化');
 assert.match(d.replyText,/发药记录/);assert.doesNotMatch(d.replyText,/扫码/);
 const next=await ask('s','药房显示已发药，下一步呢');
 assert.match(next.replyText,/库存信息.*变动记录/);assert.doesNotMatch(next.replyText,/是否.*发药/);
 const end=await ask('s','变动记录里也没有');
 assert.equal(end.action,'handoff');assert.match(end.reason,/变动记录/);
 await ask('stock','库存有药收费选不到');
 await ask('stock','我输入药名能找到，但是提示库存不足');
 const blocked=await ask('stock','规格厂家都一致，还是不足');
 assert.equal(blocked.action,'handoff');assert.match(blocked.reason,/已核对规格和生产厂家一致/);
});

test('复诊、打印和医保追问按上一次的实际操作继续核对',async()=>{
 const ask=serviceConversation();
 await ask('consult','复诊没有生成新的接诊记录');
 const before=await ask('consult','右下角显示保存');
 assert.match(before.replyText,/还在编辑历史处方/);
 const ready=await ask('consult','现在变成编辑了，下一步呢');
 assert.match(ready.replyText,/现在可以点击.*复诊/);
 await ask('print','处方医嘱怎么打印');
 const settings=await ask('print','已经打开打印设置了');
 assert.match(settings.replyText,/勾选.*医嘱.*保存/);
 const failed=await ask('print','已经勾选并保存了还是不显示医嘱');
 assert.equal(failed.action,'handoff');assert.match(failed.reason,/打印预览/);
 await ask('code','医保对码在哪里');
 const warning=await ask('code','提示不合规怎么办');
 assert.deepEqual(warning.workflowIds,['医保对码提醒']);assert.match(warning.replyText,/规格.*厂家/);
});

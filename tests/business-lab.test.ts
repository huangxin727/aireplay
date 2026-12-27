import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createServer} from 'node:http';
import Fastify from 'fastify';
import {loadConfig} from '../src/config/env.js';
import {asksToUnmask,checkAnswer} from '../src/ai/answerCheck.js';
import {traceScreenStep,stockSupport} from '../src/ai/stockSupport.js';
import {traceFacts, cleanTraceProgress, traceSummary} from '../src/domain/traceProgress.js';
import {soldTraceQuery} from '../src/domain/traceability.js';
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
  采购入库纠错:'进入采购入库，打开原采购入库单，点击修改，核对后保存。',
  重复入库退货:'重复入库时进入采购入库，打开单据，在右下角选择退货。',
  重新收费:'在收费页面的右下角点击重新收费即可。',
  收费与药房:'退费同时进行退药，也可在药房退药后返回收费页面点击退费，已执行项目先撤销执行。',
  收费扫码识别药品:'先核对追溯码标识码和条形码，也可以直接输入药品名称查找。',
  药房分次发药:'药房支持分次发药，可以按单个药品核实。',
  收费后库存未变化:'先在药房查看发药记录，已经发药请到库存信息查看变动记录中的出入库明细。',
  处方医嘱打印:'在管理的打印设置，处方打印配置勾选医嘱后保存。',
  复诊未生成新记录:'右下角显示保存说明还在编辑历史处方，显示编辑时再点复诊。',
  医保对码入口:'按规格和两定核对医保码，点击名称输入框选择档案。',
  医保对码提醒:'先核对药品规格，再核对生产厂家。',
  有库存提示库存不足:'请在库存信息核对规格和生产厂家是否一致。',
  入库追溯码:'在库存信息的批次信息中补充追溯码，切换在库或已销售出库，选择包装层级，回车后保存。标识码是前7位。',
  零售扫码:'核对追溯码标识码，在零售收费时扫码。',
  扫码提示不存在:'在库存信息打开库存详情检查追溯码标识码。',
  码上放心发货单:'请向供应商确认是否上传了发货单。',
  码上放心自动上传:'先完成入驻绑定，再在入库和销售时采集追溯码，自动同步上传。',
  补录历史处方:'接诊时间实时生成，无法修改，补录历史处方是不可以的。',
  零售选择接诊人:'零售收费时选择接诊人。',
  医疗收费票据打印:'使用专门的票据纸和针式打印机。',
 };
 const items=Object.entries(sources).map(([id,answer])=>{
  const w=getAllWorkflows().find(w=>w.id===id)!;
  return {id,source:w.source??'光谱云诊标准常见回复库(图文版).docx > '+w.title,
    isFaq:!!w.source,question:w.title,answer,content:w.title+'\n'+answer};
 });
 const title='扫码枪连接后无法扫码或扫码不出数据，应如何排查？';
 const scanner={id:'scanner',isFaq:false,question:title,source:'光谱云诊标准常见回复库(图文版).docx > '+title,
   content:title+'\n打开记事本，扫描条形码，确认能否录入字符。不能则联系扫码枪商家。'};
 const settings={id:'settings',isFaq:false,question:'出库设置',source:'光谱云诊系统操作手册.docx > 出库设置',
   content:'出库设置\n管理→库存设置→出库设置，开出设置可允许开出并提示或不允许开出。收费页面查看批次。'};
 const upload={id:'record',isFaq:true,question:'[追溯码] 变动记录查看',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
   answer:'商品盘存对应入库环节，商品销售对应销售环节。',content:'[追溯码] 变动记录查看\n商品盘存对应入库环节，商品销售对应销售环节。'};
 const saleTitle='药品发货后如何补录追溯码';
 const sale={id:'trace-sale',isFaq:false,question:saleTitle,source:'Playbook(医保追溯码) > '+saleTitle,
  content:saleTitle+'\n在【药房】对该药品退药处理后，在【收费】找到原单点击【退费】，再点【重新收费】，点【追溯码】采集，完成发药操作。'};
 return {config,kbRetriever:new KnowledgeBaseRetriever([doc,scanner,settings,upload,sale,...items])};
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

test('漏扫后保留实际数量和原单语境，客户求助时解释流程，不能代办',async()=>{
 const ask=serviceConversation();
 const stock=await ask('help','我卖了12瓶，没扫追朔码，库存也减了12瓶');
 assert.match(stock.replyText,/出库12瓶.*少12瓶/);
 const next=await ask('help','还能再扫一次吗，帮我弄一下');
 assert.match(next.replyText,/不能替您.*原药盒.*退药.*退费.*重新收费/);
 assert.match((await ask('help','怎么退费退药，我不会')).replyText,/药房.*退药.*收费.*退费/);
 assert.match((await ask('help','这样扫码收费就行了吗')).replyText,/重新收费.*追溯码.*发药出库/);
 const nums=await ask('ambiguous','卖了2瓶和5盒，漏扫追溯码，库存会减少吗');
 assert.doesNotMatch(nums.replyText,/比如|少2瓶|少5盒/);
});

test('复述补采顺序时提醒重新收费，能分步接续退药和退费',async()=>{
 const ask=serviceConversation();
 await ask('order','出库时追溯码漏扫了');
 const d=await ask('order','在药房退药，再到收费退款，再扫码发药对吗？');
 assert.match(d.replyText,/退药.*退费.*重新收费.*追溯码/);
 assert.doesNotMatch(d.replyText,/手机端|电脑端/);
 assert.match((await ask('order','已经退药了')).replyText,/原单.*退费/);
 assert.match((await ask('order','已退费成功')).replyText,/重新收费.*追溯码.*发药出库/);
});

test('已售原药拿走后禁止同批代扫，原码无法核实再升级',async()=>{
 const ask=serviceConversation();
 await ask('pack','药已卖出，漏扫追溯码怎么办');
 const gone=await ask('pack','患者都拿走了');
 assert.match(gone.replyText,/不能.*同批.*原包装/);
 const other=await ask('pack','可以用剩下那盒的码代替吗');
 assert.match(other.replyText,/不能.*代替.*不要.*出库/);
 const stop=await ask('pack','没有原码了，联系不上患者');
 assert.equal(stop.action,'handoff');
 assert.doesNotMatch(stop.replyText,/重新收费/);
});

test('入库漏扫时先回答能否补，再按客户理解程度分步引导',async()=>{
 const ask=serviceConversation();
 await ask('ib','我入库忘扫追溯码了');
 assert.match((await ask('ib','不用退货直接补录可以吗')).replyText,/可以.*还在库.*不用退货/);
 assert.match((await ask('ib','啥意思，不能补录吗')).replyText,/可以补.*先做一步/);
 assert.match((await ask('ib','手动录入的')).replyText,/手动.*批次信息.*保存/);
 const end=await ask('ib','不需要');
 assert.equal(end.action,'silent');
 assert.ok(!end.resolved);
});

test('库存追溯查询与补录分开，平台设置连续截图不当作发药凭证',async()=>{
 const ask=serviceConversation();
 await ask('lookup','忘记扫追溯码，已经收费了');
 const result=await ask('lookup','以前的追溯码还能找到吗？');
 assert.match(result.replyText,/采集过.*批次信息.*不能凭批次/);
 const first=stockSupport('出库时忘了扫追溯码');
 assert.ok(first && 'text' in first);
 const v={page:'码上放心',terminal:'电脑',module:'医保与追溯码',issueType:'user_operation',summary:'设置',errorText:'',reason:''} as const;
 const pic=traceScreenStep(first.text,v);
 assert.ok(pic && 'text' in pic && pic.related==='收费后库存未变化');
 assert.match(pic.text,/不能.*原单.*发药/);
 const second=traceScreenStep(pic.text,v);
 assert.ok(second && 'text' in second && second.text.includes('先不要改设置'));
 assert.equal(traceScreenStep(first.text,{...v,conflict:true}),undefined);
 assert.equal(traceScreenStep(first.text,{...v,errorText:'上传失败'}),undefined);
});

test('普通检索和混合检索都置顶已售补采手册，状态未确认不强推',async()=>{
 const {kbRetriever}=serviceSetup();
 const platform='入库没扫追溯码，马上放心就没有数据吗';
 assert.equal(kbRetriever.search(platform,1)[0]?.item.id,'record');
 assert.ok(checkAnswer('没扫就不会有对应数据',[],[],platform));
 for(const q of ['现金卖了一盒没扫追朔码','药已经发药，漏采追溯码','没扫追溯码直接出库了']){
   assert.equal(kbRetriever.search(q,1)[0]?.item.id,'trace-sale');
   assert.equal((await kbRetriever.searchAsync(q,1))[0]?.item.id,'trace-sale');
 }
 for(const q of ['没有卖出去，入库忘了扫追溯码','已收费还没发药，漏扫追溯码','追溯码漏扫已售出能删除吗']){
   assert.ok(!soldTraceQuery(q));
 }
 for(const answer of ['库存信息里手动补录','只是在系统里做账面冲销','直接用同批的码代替','退费后自动退药','请新建零售单']){
   assert.ok(checkAnswer(answer,[],[],'药已经卖出去但没扫追朔码'),answer);
 }
});

test('单位填不了先定位页面，问自动上传库存变动先确认平台',async()=>{
 const ask=serviceConversation();
 const first=await ask('unit','这个是库存不足？单位不能填写，提交不了');
 assert.match(first.replyText,/采购入库.*档案.*收费/);
 assert.doesNotMatch(first.replyText,/勾选|修改.*保存/);
 assert.match((await ask('unit','采购入库')).replyText,/灰色.*下拉/);
 assert.equal((await ask('unit','灰色不能点')).action,'handoff');
 assert.match((await ask('auto','现在不需要手动上传追溯码是吗？它会自动上传？库存变动之类的？')).replyText,/码上放心.*医保/);
});

test('库存不足影响收费要看原单，找到入口之后继续核实，不套用调价或直接收费',async()=>{
 const ask=serviceConversation();
 const first=await ask('pay','可能库存不足发不了\n那会不会影响收费');
 assert.equal(first.source,'clarify');
 assert.match(first.replyText,/原单.*待收/);
 assert.doesNotMatch(first.replyText,/改价|调价|继续收费|不影响收费/);
 assert.match((await ask('pay','找到了')).replyText,/原收费单/);
 assert.match((await ask('pay','待收')).replyText,/完整提示/);
 assert.match((await ask('pay','只提示库存不足')).replyText,/规格.*厂家/);
 assert.match((await ask('rule','为什么库存不足也让开方子')).replyText,/库存设置.*出库设置.*开出设置/);
});
test('库存扣减与追溯上传分别查证，平台记录不能当作发药明细',async()=>{
 const ask=serviceConversation();
 const answer=await ask('sale','我卖出去一盒药，忘记扫追溯码了，库存会少吗？');
 assert.equal(answer.source,'kb_faq_direct');
 assert.match(answer.replyText,/正常发药出库.*库存.*减少.*不影响正常出入库/);
 assert.doesNotMatch(answer.replyText,/变动记录|退费|人工/);
 const confirmed=await ask('sale','有这笔。');
 assert.match(confirmed.replyText,/扣减库存.*退费.*退药.*重新收费.*追溯码.*发药出库/);
 assert.doesNotMatch(confirmed.replyText,/已上传|交由售后/);
 assert.match((await ask('upload','没有扫追溯码，码上放心平台没有数据吗')).replyText,/商品盘存.*商品销售/);
 assert.match((await ask('upload','找到了')).replyText,/商品盘存.*商品销售/);
 const end=await ask('upload','没有');
 assert.equal(end.action,'handoff');
 assert.match(end.reason,/平台回执/);
 assert.doesNotMatch(end.reason,/已确认发药/);
});
test('已售漏扫按原单补采，已收费但发药状态不明时先核实',async()=>{
 const ask=serviceConversation();
 for(const [i,q] of ['没扫追溯码会影响库存吗','我刚才现金卖了一盒，没扫追朔码，现在看库存也减掉了一盒呢','10盒药品卖出去后，我没有扫追溯码，药房库里的药少了吗'].entries()){
  assert.match((await ask('stock'+i,q)).replyText,/库存会按实际出库数量减少/);
 }
 assert.match((await ask('flow','漏扫追溯码，不会影响正常出入库吧？')).replyText,/不影响正常出入库.*入库后库存会增加/);
 assert.match((await ask('combined','卖出一盒药漏扫追溯码，库存会少吗，怎么补？')).replyText,/库存.*减少.*退费.*退药.*重新收费/);
 const anomaly=await ask('actual','已经发药，忘扫追溯码，库存没有减少');
 assert.match(anomaly.replyText,/变动记录/);
 assert.doesNotMatch(anomaly.replyText,/退费|重新收费/);
 assert.match((await ask('stock0','那怎么补采？')).replyText,/原单.*退费.*退药.*重新收费/);
 assert.match((await ask('stock0','已经退费退药了')).replyText,/重新收费.*采集.*收费.*发药出库/);
 assert.equal((await ask('stock0','重新收费报错了')).action,'handoff');
 assert.match((await ask('charged','我忘记扫追溯码，已经收费了，怎么办？')).replyText,/发药状态/);
 assert.match((await ask('charged','已发药')).replyText,/原单.*退费.*退药.*重新收费/);
 await ask('notyet','已收费没扫追溯码');
 const unissued=await ask('notyet','还没发药');
 assert.equal(unissued.action,'handoff');
 assert.doesNotMatch(unissued.replyText,/重新收费/);
});
test('进货量和已采集数量分开核实，销售后改码转人工',async()=>{
 const ask=serviceConversation();
 const d=await ask('qty','进货量8盒，追溯码7个，在库2个，已销售出库5个');
 assert.match(d.replyText,/在库.*已销售出库.*合计/);
 assert.match((await ask('qty','不一致')).reason,/合计.*不符/);
 assert.match((await ask('fix','药已经卖掉，当时没扫追溯码，怎么补录')).replyText,/退费.*退药.*重新收费.*追溯码.*发药出库/);
 for(const [i,text] of ['已销售出库漏扫追溯码，能把码删掉吗','追溯码录错了，在另一种药上'].entries()){
   const end=await ask('c'+i,text);
   assert.equal(end.action,'handoff',text);
   assert.doesNotMatch(end.replyText,/点击.*保存|点.*退药/);
 }
});
test('分次发药按明细核对，扫码出库没有档案先核对标识码',async()=>{
 const ask=serviceConversation();
 const d=await ask('partial','库存不足的情况下，系统会把有库存的先发\n下面的发药记录里有');
 assert.match(d.replyText,/分次发药.*发药记录/);
 assert.match((await ask('partial','已发药')).replyText,/变动记录/);
 const first=await ask('archive','通过码上放心入库的药品扫码出库没有药品的信息，库存里是在呢');
 assert.match(first.replyText,/标识码.*前 7 位/);
 assert.equal((await ask('archive','不一致')).action,'handoff');
});

test('追溯码无反应连续补充扫码设备后使用已核实的有线排查方法',async()=>{
 const ask=serviceConversation();
 for (const t of ['追溯码扫不上','出库','没反应','扫码枪']) {
   assert.equal((await ask('wired',t)).source,'clarify');
 }
 assert.match((await ask('wired','有线')).replyText,/记事本.*录入字符/);
});

test('入库有效期错填先核实原单，审核后不指导改写',async()=>{
 const ask=serviceConversation();
 for(const id of ['locked','draft']) assert.match((await ask(id,'入库有效期填错了')).replyText,/审核.*出库/);
 assert.equal((await ask('locked','已审核')).action,'handoff');
 assert.match((await ask('draft','未审核，也没出库')).replyText,/采购入库单.*修改.*保存/);
});

test('发货单缺失时核对平台、上游上传和名称，避免误判绑定失败',async()=>{
 const ask=serviceConversation();
 assert.match((await ask('ship','发货单找不到')).replyText,/码上放心.*药师帮/);
 assert.match((await ask('ship','码上放心')).replyText,/供应商.*上传/);
 assert.match((await ask('ship','供应商已经上传了')).replyText,/供应商名称/);
 const end=await ask('ship','一样');
 assert.equal(end.action,'handoff');
 assert.match(end.handoffSummary,/供应商已确认上传.*名称一致/);
});
test('库存不足截图接客户短答，不重复索图',async()=>{
 const store=new InMemorySessionStore();
 const bot=new ReplyOrchestrator({...serviceSetup(),store,
  replyGenerator:{async generateReply(){throw Error('不需要生成模型')}},
  visionAnalyzer:{async analyze(){return {page:'零售收费',terminal:'电脑',module:'收费',errorText:'库存不足',issueType:'user_operation',summary:'库存不足',reason:'页面提示'}}}});
 const first=await bot.decide({sessionId:'s',uid:'u',userText:'怎么办',images:['data:image/png;base64,AAAA'],deferState:true});
 assert.equal(first.action,'reply');
 assert.match(first.replyText,/规格.*厂家/);
 bot.recordExchange('s','怎么办',first.replyText,undefined,true,first.vision,{workflowIds:first.workflowIds,clarification:first.source==='clarify'});
 const end=await bot.decide({sessionId:'s',uid:'u',userText:'厂家规格都一致',deferState:true});
 assert.equal(end.action,'handoff');
 assert.match(end.reason,/规格和生产厂家一致/);
});
test('追溯码未上传与扫码不存在分流，追问能接住短答',async()=>{
 const ask=serviceConversation();
 assert.match((await ask('sync','追溯码未上传')).replyText,/码上放心.*医保/);
 assert.match((await ask('sync','码上放心')).replyText,/已绑定/);
 assert.match((await ask('sync','已绑定')).replyText,/入库和销售/);
 assert.match((await ask('sync','都采集了')).reason,/回执/);
 assert.match((await ask('scan','追溯码扫不上')).replyText,/入库.*收费/);
 assert.match((await ask('scan','出库')).replyText,/没反应.*提示/);
 assert.match((await ask('scan','提示不存在')).replyText,/标识码.*前 7 位/);
 assert.match((await ask('scan','一致')).reason,/核对.*一致/);
});
test('漏采先区分在库和已销售，在库给出批次入口，已售不指导重复发药',async()=>{
 const ask=serviceConversation();
 for(const id of ['sold','batch']) assert.match((await ask(id,'入库忘扫追溯码')).replyText,/在库.*出库/);
 assert.match((await ask('sold','已售出')).replyText,/退费.*退药.*重新收费.*追溯码.*发药出库/);
 assert.match((await ask('batch','还在库里')).replyText,/库存信息.*批次信息.*追溯码/);
 assert.match((await ask('batch','还是不行')).reason,/批次/);
 await ask('unsold','入库漏扫追溯码');
 assert.match((await ask('unsold','还未售出')).replyText,/批次信息/);
 assert.equal((await ask('mixed','追溯码漏扫了，部分已售出部分还在库')).action,'handoff');
 assert.equal((await ask('deleted','药卖出去了追溯码没有扫码，怎么把追溯码删掉')).action,'handoff');
});
test('否定旧意图、跨地区医保参数及已核对的库存条件',async()=>{
 const ask=serviceConversation();
 assert.doesNotMatch((await ask('edit','我不是要删除病历，我是想修改接诊时间')).replyText,/想删除|删除的是/);
 assert.equal((await ask('region','四川医保服务商代码填什么')).action,'handoff');
 assert.match((await ask('unknown','怎么查医保服务商代码')).replyText,/省市/);
 assert.equal((await ask('unknown','四川')).action,'handoff');
 assert.match((await ask('stock-edit','有库存但是提示库存不足')).replyText,/规格.*厂家/);
 assert.match((await ask('stock-edit','规格和厂家都一致')).reason,/核对.*厂家一致/);
});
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
 await ask('ok','收费后库存没变');
 await ask('ok','已发药');
 assert.match((await ask('ok','找到了')).replyText,/入口.*明细/);
 const closed=await ask('ok','有记录，数量也对上了，解决了。');
 assert.equal(closed.action,'silent');
 assert.equal(closed.resolved,true);
 const end=await ask('s','变动记录里也没有');
 assert.equal(end.action,'handoff');assert.match(end.reason,/变动记录/);
 await ask('stock','库存有药收费选不到');
 await ask('stock','我输入药名能找到，但是提示库存不足');
 const blocked=await ask('stock','规格厂家都一致，还是不足');
 assert.equal(blocked.action,'handoff');assert.match(blocked.reason,/已核对规格和生产厂家一致/);
});

test('同样的退药进展不依赖上一次引导措辞，补扫成功后核对发药',async()=>{
 const ask=serviceConversation();
 for(const id of ['direct','detail']){
  await ask(id,'我卖了一盒药，没扫追溯码，库存会少吗');
  await ask(id,'那怎么补扫');
  if(id==='detail')await ask(id,'怎么退费退药，我不会');
  const ret=await ask(id,'已经退药了');
  assert.match(ret.replyText,/尚未退费.*退费/);
  assert.match((await ask(id,'已退费成功')).replyText,/重新收费.*追溯码/);
  assert.match((await ask(id,'扫好了')).replyText,/核对.*发药状态/);
  assert.match((await ask(id,'已完成发药')).replyText,/先不要再次收费或出库/);
 }
});

test('含糊退回先问清，否定、假设和更正不能当作已完成',async()=>{
 const ask=serviceConversation();
 await ask('unclear','药已经卖出去了，漏扫追溯码怎么补扫');
 assert.match((await ask('unclear','退了')).replyText,/退药、退费，还是两项/);
 const sale={task:'sale'} as const;
 for(const q of ['退了','退药退费了吗','退药退费了没','如果已经退药','已退费失败','怎么退费','已退费吗'])
  assert.deepEqual(traceFacts(sale,q),sale,q);
 const some=traceFacts(sale,'已退药还没退费');
 assert.deepEqual(some,{...sale,returned:true,refunded:false});
 const done=traceFacts(some,'两项都完成了');
 assert.deepEqual(traceFacts({...done!,scanned:true},'更正，还没退费'),some);
 assert.equal(traceFacts(done,'换一张单'),undefined);
 assert.equal(traceFacts(done,'说错了，还没发药')?.task,'pending');
 assert.equal(traceFacts(done,'另外问打印'),undefined);
});

test('客户确认才更新，切换发言人隔离原单进度及截图',async()=>{
 const store=new InMemorySessionStore();
 const bot=new ReplyOrchestrator({...serviceSetup(),store,
  replyGenerator:{async generateReply(){return '[NEED_HANDOFF]'}},
  visionAnalyzer:{async analyze(){throw Error('无需视觉')}}});
 const userText='我卖了一盒药，没扫追溯码，怎么补扫';
 const d=await bot.decide({sessionId:'s',uid:'unit',userText,deferState:true});
 assert.equal(d.action,'reply');
 assert.equal(store.getDiagnosisState('s')?.trace,undefined);
 bot.recordExchange('s',userText,d.replyText,undefined,false,undefined,{speaker:'小张',workflowIds:d.workflowIds});
 assert.equal(store.getDiagnosisState('s')?.trace?.task,'sale');
 assert.equal(store.getDiagnosisState('s')?.trace?.returned,undefined);
 bot.recordExchange('s','已经退药了','请核对退费',undefined,false,undefined,{speaker:'小张'});
 assert.equal(store.getDiagnosisState('s')?.trace?.returned,true);
 store.setRecentImages('s',['data:image/jpeg;base64,AAAA'],Date.now());
 bot.recordExchange('s','下一步呢','请说明问题',undefined,false,undefined,{speaker:'小王'});
 assert.equal(store.getDiagnosisState('s')?.trace,undefined);
 assert.ok(!store.getRecentImages('s')?.length);
});

test('追溯进度只保存枚举与真假，原码和无关字段不能进入摘要',()=>{
 const code='12345678901234567890';
 const value=traceFacts({task:'sale'},'有原码'+code);
 assert.equal(value?.original,true);
 const extra={...value!,raw:code};
 assert.deepEqual(cleanTraceProgress(extra),{task:'sale',original:true});
 assert.ok(!traceSummary(extra).includes(code));
});

test('库存明确核对完成的同义回答结束，数量不符继续处理',async()=>{
 const ask=serviceConversation();
 for(const [id,last] of [['a','有记录，数量也对上了，解决了'],['b','有这笔记录，数量也对上了，解决了'],['c','有这笔记录，数量不对，还没解决']]){
  await ask(id,'收费了库存没变');
  await ask(id,'已发药');
  assert.ok(!(await ask(id,'找到了')).resolved);
  const d=await ask(id,last);
  assert.equal(d.resolved===true,id!=='c');
  assert.equal(d.action,id==='c'?'handoff':'silent');
 }
});

test('退费资金影响和原包装无法核实留给人工，拦截绑定即上传与已收费直接补采',async()=>{
 const ask=serviceConversation();
 for(const q of ['会不会真的给患者退钱？','没有原码，联系不上患者','其实还没发药']){
  await ask(q,'我卖了一盒药，没扫追溯码，怎么补扫');
  assert.equal((await ask(q,q)).action,'handoff',q);
 }
 assert.ok(checkAnswer('绑定之后就会自动上传',[],['追溯排查'],'已经绑定了吗'));
 assert.ok(checkAnswer('已收费未发药可以直接补扫',[],[],'追溯码已收费没发药'));
});

test('扫码出库说法不明确时先确认发药，库存差异不能用盘点直接抵消',async()=>{
 const ask=serviceConversation();
 const q='昨天零售忘了扫码出库，库存对不上';
 const d=await ask('mixed',q);
 assert.match(d.replyText,/原单的发药状态/);
 assert.doesNotMatch(d.replyText,/退药|退费|重新收费/);
 const follow=await ask('mixed','那只能盘点了吗');
 assert.match(follow.replyText,/不要.*盘点.*变动记录/);
 assert.equal((await ask('mixed','没有出库明细')).action,'handoff');
 assert.ok(checkAnswer('先把原单退药，再重新收费采集追溯码',[],[],q));
 assert.equal(checkAnswer('先别重复出库。原单是否已发药？',[],[],q),undefined);
});

test('商品扫码、档案标识码与逐盒追溯采集分开',()=>{
 const q='扫69码或者追溯码，选一种就行吗？';
 const either=stockSupport(q);
 assert.ok(either && 'text' in either && /不能替代.*逐盒/.test(either.text));
 assert.ok(checkAnswer('两种都可以，选一种就行',[],[],q));
 const count=stockSupport('只录入一个就行吗？',undefined,'','如何扫追溯码出库');
 assert.ok(count && 'text' in count && /每盒.*完整码/.test(count.text));
 assert.equal(stockSupport('只录入一个就行吗？',undefined,'','登录怎么弄'),undefined);
});

test('核实发药时收到简短应答不推进，不臆测实物为零',async()=>{
 const ask=serviceConversation();
 for(const msg of ['OK','ok','好的，我知道了','谢谢']){
  await ask(msg,'零售忘记扫码出库了');
  const ack=await ask(msg,msg);
  assert.equal(ack.action,'silent');
  assert.ok(!ack.resolved);
 }
 assert.ok(checkAnswer('请在盘点中把实际数量改为0',[],[],'库存对不上怎么办'));
});

test('未核实销售流水不建议报损，追溯报错不删单，找不到药不删档',async()=>{
 const ask=serviceConversation();
 await ask('loss','零售卖了，忘记扫码出库了');
 await ask('loss','数量对不上，只能盘点吗');
 const loss=await ask('loss','报损会影响剩余库存吗');
 assert.equal(loss.action,'handoff');
 assert.match(loss.replyText,/先不要报损/);
 assert.ok(asksToUnmask('方便把遮挡挪开看看吗'));
 assert.ok(asksToUnmask('请发一张未打码的截图'));
 assert.ok(!asksToUnmask('不用去掉遮挡，只发提示文字即可'));
 assert.ok(checkAnswer('只要绑定并扫码就会自动同步。您再勾选上传设置。',[],[],'追溯码上传异常'));
 assert.ok(checkAnswer('直接删掉这张采购单，重新导入',[],[],'码上放心报错了'));
 assert.ok(checkAnswer('将药品档案删除后重新建档',[],[],'处方里搜不到这个药'));
 assert.ok(checkAnswer('说明供应商只上传了三种药',[],[],'发货单只导入三种'));
 const step=stockSupport('码重复流向拦截');
 assert.ok(step && 'text' in step && /商品盘存.*商品销售/.test(step.text));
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

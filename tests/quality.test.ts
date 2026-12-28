import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import Fastify from 'fastify';
import {loadConfig} from '../src/config/env.js';
import {RpaRuntimeController} from '../src/rpa/runtimeState.js';
import {InMemorySessionStore} from '../src/store/memoryStore.js';
import {KnowledgeBaseRetriever} from '../src/kb/retriever.js';
import {clusterHandoffs,pendingReview,qualityRoutes} from '../src/rpa/quality.js';
import {confirmedStockQuestion,planWorkflow} from '../src/domain/workflows.js';

test('质量页的本机截图面板只能出现在正文中，实操图解支持放大预览',async t=>{
  for(const localScreens of [true,false]){
    const app=Fastify();
    t.after(()=>app.close());
    const config=loadConfig();
    config.console.stateFile='';config.console.metricsFile='';
    app.register(qualityRoutes,{runtime:new RpaRuntimeController(config,new InMemorySessionStore()),localScreens});
    const {body,statusCode}=await app.inject('/quality');
    assert.equal(statusCode,200);
    const [head,content]=body.split('</head>');
    assert.doesNotMatch(head,/<section|<main>|screenPanel/);
    assert.match(content,/<dialog id="imageViewer"/);
    assert.match(content,/id="qualityActions"/);
    if(localScreens){
      assert.match(content,/<main>\s*<section id="screenPanel" hidden>/);
      assert.equal(content.match(/id="screenPanel"/g)?.length,1);
      assert.match(content,/add\(el\('qualityActions'\)/);
    }else assert.doesNotMatch(content,/id="screenPanel"/);
  }
});

test('案例审核台入口拒绝跳转到占用端口的其他服务，恢复后可重试',async t=>{
  const desk=Fastify(),app=Fastify();
  let ready=false;
  desk.get('/version',async()=>ready?{generated:1,warning:'',working:''}:{other:true});
  const origin=await desk.listen({host:'127.0.0.1',port:0});
  const previous=process.env.CASE_DESK_PORT;
  t.after(async()=>{
    if(previous===undefined)delete process.env.CASE_DESK_PORT;
    else process.env.CASE_DESK_PORT=previous;
    await app.close();
    await desk.close();
  });
  process.env.CASE_DESK_PORT=new URL(origin).port;
  app.register(qualityRoutes,{runtime:new RpaRuntimeController(loadConfig(),new InMemorySessionStore())});
  const get=(url:string)=>app.inject({url,headers:{host:'127.0.0.1'}});
  assert.ok((await get('/quality')).body.includes('href="/quality/desk"'));
  assert.equal((await get('/quality/desk')).statusCode,503);
  ready=true;
  const response=await get('/quality/desk');
  assert.equal(response.statusCode,302);
  assert.equal(response.headers.location,origin+'/quality/cases');
  assert.equal((await get('/quality/daily')).headers.location,origin+'/quality/cases?day=latest');
});

test('回放复核隐藏已启用的同题纠正，停用后恢复，保留其他问法和会话记录',()=>{
  const entry={question:'已经接诊的患者如何删除',answer:'测试回复',enabled:true};
  const row={group:'回放复核',question:entry.question+'？'};
  const queue=[row,{...row,question:'未接诊的患者如何删除'},{...row,group:'人工回复'}];
  assert.deepEqual(pendingReview(queue,[entry]),queue.slice(1));
  assert.deepEqual(pendingReview(queue,[{...entry,enabled:false}]),queue);
  assert.deepEqual(pendingReview(queue,[]),queue);
});

test('新到货和再次询问走采购入库，不误判纠错、撤销或异常',async t=>{
  const cfg=loadConfig();
  cfg.ai.mode='echo';
  cfg.kb.enabled=true;
  cfg.kb.vectorEnabled=false;
  const app=Fastify();
  t.after(()=>app.close());
  const {title}=planWorkflow('新到货怎么增加库存').rules[0];
  const kb=new KnowledgeBaseRetriever([{id:'stock',question:title,source:'光谱云诊标准常见回复库(图文版).docx > '+title,
    content:title+'\n建档完成通过采购入库可以录入进价等信息完成入库。',isFaq:false}]);
  const runtime=new RpaRuntimeController(cfg,new InMemorySessionStore(),kb);
  app.register(qualityRoutes,{runtime});
  const query=async(payload:object)=>(await app.inject({method:'POST',url:'/quality/test',headers:{'x-quality':'local'},payload})).json();
  const text='店里新到货，怎么增加库存？';
  for(const body of [{text},{text:'已经有药品档案，店内增货可以临时盘点增加盒数吗？'},
    {previous:text,reply:'请使用采购入库',text:'还要重新入库？'}]){
    const result=await query(body);
    assert.equal(result.action,'回答');
    assert.match(result.text,/采购入库/);
    assert.doesNotMatch(result.text,/盘点/);
  }
  for(const q of ['不是新到货，库存不对','新到货已经入库了，库存没增加','新到货入库报错','怎么盘点库存']){
    assert.equal(confirmedStockQuestion(q),false);
  }
  assert.equal((await query({text:'改库存数量那改'})).action,'追问');
  assert.equal((await query({text:'转人工，店里新到货怎么增加库存'})).action,'转人工');
  assert.equal((await query({text,images:['https://example.invalid/img']})).error.includes('问题'),true);
  assert.equal(runtime.getSnapshot().sessions.length,0);
  assert.equal(runtime.getSnapshot().quality.answer,0);
  assert.equal((await app.inject({url:'/quality/data',remoteAddress:'192.0.2.1'})).statusCode,403);
});

test('纠正仅适用于审核后的完整问题，停用后移除，不得覆盖新到货口径',async t=>{
  const cfg=loadConfig();
  cfg.kb.dir=await fs.mkdtemp(path.join(os.tmpdir(),'quality-test-'));
  cfg.kb.vectorEnabled=false;
  cfg.kb.enabled=true;
  cfg.ai.mode='echo';
  const app=Fastify();
  t.after(async()=>{await app.close();await fs.rm(cfg.kb.dir,{recursive:true,force:true})});
  await fs.writeFile(path.join(cfg.kb.dir,'doc.txt'),'基础资料：打印纸张设置说明。');
  const runtime=new RpaRuntimeController(cfg,new InMemorySessionStore());
  app.register(qualityRoutes,{runtime});
  const post=(endpoint:string,payload:object)=>app.inject({method:'POST',url:'/quality/'+endpoint,headers:{'x-quality':'local'},payload});
  const entry={question:'怎样调整打印纸张',answer:'请先核对纸张设置。',enabled:true};
  assert.equal((await post('correct',{...entry,question:'店里新到货怎么增加库存'})).statusCode,400);
  assert.equal((await post('correct',{...entry,answer:'请提供验证码'})).statusCode,400);
  const visit={question:'已经接诊的患者如何删除',answer:'已经完成接诊的病例记录无法删除，可以删除处方的内容',enabled:true};
  assert.equal((await post('correct',visit)).statusCode,200);
  assert.equal((await post('test',{text:visit.question})).json().text,visit.answer);
  const context={previous:'哪里查看历史记录',prior:'请问是哪个单据？',clarification:true};
  const multi={...entry,context,question:'小票',answer:'请核对小票的历史记录。'};
  assert.equal((await post('correct',multi)).statusCode,200);
  assert.equal(runtime.getKbRetriever()?.correctionFor('小票'),undefined);
  const ask=(previous:string)=>post('test',{previous,reply:context.prior,clarification:true,text:'小票'});
  assert.equal((await ask(context.previous)).json().text,multi.answer);
  const reviewed=(await app.inject({url:'/quality/data'})).json().corrections;
  assert.equal(reviewed.find((item:{question:string})=>item.question==='小票').status,'复测通过');
  assert.notEqual((await ask('医保怎么对码')).json().text,multi.answer);
  const row={group:'回放复核',question:'小票',second:true,context};
  assert.deepEqual(pendingReview([row],[{...multi,updatedAt:1}]),[]);
  assert.equal(pendingReview([{...row,context:undefined}],[{...multi,updatedAt:1}]).length,1);
  assert.equal((await post('correct',{...multi,enabled:false})).statusCode,200);
  assert.notEqual((await ask(context.previous)).json().text,multi.answer);
  const medical=await post('correct',{...visit,answer:visit.answer+'，再告诉您药物剂量'});
  assert.equal(medical.statusCode,400);
  assert.match(medical.json().error,/确认后的回复/);
  assert.match((await post('correct',{...visit,question:'怎么吃药'})).json().error,/标准问法/);
  assert.match((await post('correct',{...visit,answer:'请提供验证码'})).json().error,/隐私/);
  assert.match((await post('correct',{...visit,question:'店里新到货怎么增加库存'})).json().error,/采购入库/);
  assert.equal((await post('correct',entry)).statusCode,200);
  assert.equal((await post('test',{text:entry.question+'？'})).json().text,entry.answer);
  assert.equal(runtime.getKbRetriever()?.correctionFor('怎样调整打印纸张大小'),undefined);
  assert.equal((await post('correct',{...entry,enabled:false})).statusCode,200);
  assert.equal(runtime.getKbRetriever()?.correctionFor(entry.question),undefined);
});

test('人工纠错支持近似问法语义召回、定向自纠重写与结构化转人工交接摘要',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const cfg=loadConfig();
  cfg.ai.mode='llm';
  cfg.kb.enabled=true;
  cfg.kb.vectorEnabled=false;
  const kb=new KnowledgeBaseRetriever([
    {
      id:'base-1',
      source:'基础手册.txt',
      isFaq:false,
      content:'系统登录说明：输入诊所手机号与密码即可登录。',
    },
    {
      id:'corr-1',
      source:'人工纠正',
      isFaq:true,
      correction:true,
      question:'怎样调整打印纸张',
      answer:'进入管理里的打印设置，选择对应的纸张规格后保存即可。',
      content:'怎样调整打印纸张\n进入管理里的打印设置，选择对应的纸张规格后保存即可。',
    },
  ]);

  // 1. 近似问法未命中精确 correctionFor，但通过 searchCorrections 召回进入 RAG
  assert.equal(kb.correctionFor('怎样调整打印纸张大小'),undefined);
  const similarHits=await kb.searchCorrections('怎样调整打印纸张大小',0.5);
  assert.equal(similarHits.length,1);
  assert.equal(similarHits[0].item.id,'corr-1');

  // 2. 首版回复未通过 checkAnswer 时，触发 1 次带报错原因的定向自纠重写，通过后正常回复
  let calls=0;
  let sawRetryHint=false;
  const bot=new ReplyOrchestrator({
    config:cfg,
    store:new InMemorySessionStore(),
    kbRetriever:kb,
    replyGenerator:{
      async generateReply(input){
        calls++;
        if(calls===1) return '请先卸载重装打印机驱动，再进入打印设置调整纸张规格。';
        sawRetryHint=Boolean(input.knowledgeContext?.includes('【纠偏要求】') && /重装|卸载/.test(input.knowledgeContext));
        return '进入管理里的打印设置，选择对应的纸张规格后保存即可。';
      },
      async verifyReply(){return {ok:true,source:0};},
    },
  });
  const okDecision=await bot.decide({sessionId:'s1',uid:'u1',userText:'怎样调整打印纸张大小'});
  assert.equal(okDecision.action,'reply');
  assert.equal(calls,2);
  assert.equal(sawRetryHint,true);

  // 3. 转人工决策自动携带结构化 handoffSummary
  const handoffDecision=await bot.decide({sessionId:'s2',uid:'u2',userText:'我要投诉你们客服'});
  assert.equal(handoffDecision.action,'handoff');
  if(handoffDecision.action==='handoff'){
    assert.match(handoffDecision.handoffSummary??'',/【转人工原因】/);
    assert.match(handoffDecision.handoffSummary??'',/【客户原话】/);
  }
});

test('会话级诊断槽位记忆与过期清理，及转人工原因聚类统计',async()=>{
  const store=new InMemorySessionStore();
  const baseTime=1_000_000;
  store.mergeDiagnosisState('s1',{terminal:'手机',module:'收费与药房'},baseTime);
  assert.equal(store.getDiagnosisState('s1',baseTime+60_000)?.terminal,'手机');
  // 合并新槽位不丢失旧槽位
  store.mergeDiagnosisState('s1',{page:'收费单',errorText:'提示异常'},baseTime+120_000);
  assert.equal(store.getDiagnosisState('s1',baseTime+120_000)?.terminal,'手机');
  assert.equal(store.getDiagnosisState('s1',baseTime+120_000)?.page,'收费单');
  // 35 分钟内仍保持诊断记忆，60 分钟后自动过期
  assert.equal(store.getDiagnosisState('s1',baseTime+120_000+35*60_000)?.terminal,'手机');
  assert.equal(store.getDiagnosisState('s1',baseTime+120_000+60*60_000),undefined);

  // 聚类统计验证
  const clusters=clusterHandoffs([
    {question:'问题A',reason:'知识库未检索到高置信资料，无法确认答案，直接转接'},
    {question:'问题B',reason:'大模型判定超出知识库范围'},
    {question:'问题C',reason:'答复复核未通过：资料不支持答案'},
    {question:'问题D',reason:'【疑似系统Bug】模块:问诊 | 报错:500'},
  ]);
  assert.equal(clusters.length,3);
  assert.equal(clusters[0].category,'知识库未覆盖');
  assert.equal(clusters[0].count,2);
  assert.equal(clusters[0].ratio,50);
  assert.equal(clusters[0].samples.length,2);
});

test('P2 外置 SOP 剧本校验、热加载生效及只读查询工具安全注入',async t=>{
  const {compilePlaybook,loadPlaybooks,savePlaybook,validatePlaybook}=await import('../src/domain/sopPlaybooks.js');
  const {setExternalWorkflows,workflows}=await import('../src/domain/workflows.js');
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'sop-test-'));
  t.after(async()=>{
    setExternalWorkflows([]);
    await fs.rm(dir,{recursive:true,force:true});
  });
  const locked=new Set(workflows.map(w=>w.id));

  // 1. 禁止覆盖内置锁定规则或写入高风险/敏感内容
  assert.ok(validatePlaybook({id:'新到货入库',enabled:true,matchAll:['入库'],title:'手动入库如何操作？',evidence:'采购入库',boundary:'测试边界',updatedAt:0},locked));
  assert.ok(validatePlaybook({id:'用药剧本',enabled:true,matchAll:['吃药'],title:'怎么吃药',evidence:'剂量',boundary:'告诉剂量',updatedAt:0},locked));

  // 2. 合法外置 SOP 剧本保存、加载、编译并接入 planWorkflow
  await savePlaybook(dir,{
    id:'示范外置剧本',
    enabled:true,
    matchAll:['自定义示范流程|测试外置剧本','怎么|可以'],
    exclude:['报错','失败'],
    title:'[其他] 变更诊所（修改系统名称）',
    source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
    evidence:'数据迁移',
    boundary:'示范外置剧本边界说明，仅用于验证热加载与排除词生效。',
    updatedAt:0,
  },locked);
  const {initializePlaybooks}=await import('../src/domain/sopPlaybooks.js');
  assert.equal(await initializePlaybooks(dir),1);
  assert.equal(planWorkflow('测试外置剧本怎么用').rules[0]?.id,'示范外置剧本');
  const loaded=await loadPlaybooks(dir,locked);
  assert.equal(loaded.length,1);
  setExternalWorkflows(loaded.filter(p=>p.enabled).map(compilePlaybook));
  assert.deepEqual(planWorkflow('自定义示范流程可以怎么操作').rules.map(r=>r.id),['示范外置剧本']);
  assert.equal(planWorkflow('自定义示范流程报错怎么处理').rules.length,0);

  // 3. 只读查询工具：知识库未命中时可安全注入只读事实并走正常核验，超时不阻塞
  const cfg=loadConfig();
  cfg.ai.mode='llm';
  cfg.kb.enabled=true;
  cfg.kb.vectorEnabled=false;
  const kb=new KnowledgeBaseRetriever([{id:'d1',source:'手册.txt',isFaq:false,content:'系统登录说明。'}]);
  const bot=new ReplyOrchestrator({
    config:cfg,
    store:new InMemorySessionStore(),
    kbRetriever:kb,
    lookupTools:[
      {
        id:'region-medicare',
        description:'地区医保支持表',
        matches:q=>/医保/.test(q)&&/支持|开通/.test(q),
        async lookup(){return {source:'医保地区表',title:'重庆地区医保支持',content:'重庆市目前支持接入光谱云诊医保版。'};},
      },
      {
        id:'slow-tool',
        description:'超时工具',
        matches:()=>true,
        timeoutMs:20,
        async lookup(){await new Promise(r=>setTimeout(r,200)); return {source:'slow',title:'slow',content:'不应返回'};},
      },
    ],
    replyGenerator:{
      async generateReply(input){
        assert.match(input.knowledgeContext??'',/重庆市目前支持接入光谱云诊医保版/);
        return '重庆市目前支持接入光谱云诊医保版。';
      },
      async verifyReply(){return {ok:true,source:0};},
    },
  });
  const decision=await bot.decide({sessionId:'p2-s1',uid:'u1',userText:'重庆支持开通医保版吗'});
  assert.equal(decision.action,'reply');
  if(decision.action==='reply') assert.match(decision.replyText,/重庆市目前支持接入光谱云诊医保版/);
});

test('常见操作回答自动附带正式知识库中的白名单教学视频链接',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const {resolveWorkflowGuideLink}=await import('../src/domain/workflows.js');
  const cfg=loadConfig();
  cfg.ai.mode='echo';
  cfg.kb.enabled=true;
  cfg.kb.vectorEnabled=false;
  const stockRule=planWorkflow('店里新到货，怎么增加库存？').rules[0];
  const kb=new KnowledgeBaseRetriever([
    {
      id:'stock-doc',
      question:stockRule.title,
      source:'光谱云诊标准常见回复库(图文版).docx > '+stockRule.title,
      content:stockRule.title+'\n建档完成通过采购入库可以录入进价等信息完成入库。',
      isFaq:false,
    },
    {
      id:'stock-video',
      question:'[教学视频] 药品手动入库。',
      source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
      answer:'操作视频：https://weixin.qq.com/sph/ALhthrrNQ',
      content:'[教学视频] 药品手动入库。\n操作视频：https://weixin.qq.com/sph/ALhthrrNQ',
      isFaq:true,
    },
  ]);
  const guide=resolveWorkflowGuideLink(kb,stockRule);
  assert.equal(guide?.url,'https://weixin.qq.com/sph/ALhthrrNQ');
  assert.equal(guide?.label,'操作视频参考');

  const bot=new ReplyOrchestrator({
    config:cfg,
    store:new InMemorySessionStore(),
    kbRetriever:kb,
    replyGenerator:{async generateReply(){return 'mock';}},
  });
  const res=await bot.decide({sessionId:'vid-1',uid:'u1',userText:'店里新到货，怎么增加库存？'});
  assert.equal(res.action,'reply');
  if(res.action==='reply'){
    assert.match(res.replyText,/采购入库/);
    assert.match(res.replyText,/操作视频参考：https:\/\/weixin\.qq\.com\/sph\/ALhthrrNQ/);
  }
});

test('扫码枪连接方式依赖近期追问和正式章节，不能用于打印机或过期会话',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const cfg=loadConfig();
  cfg.ai.mode='echo';cfg.kb.enabled=true;cfg.kb.vectorEnabled=false;
  const store=new InMemorySessionStore();
  const title='扫码枪连接后无法扫码或扫码不出数据，应如何排查？';
  const kb=new KnowledgeBaseRetriever([{id:'scanner',isFaq:false,question:title,
    source:'光谱云诊标准常见回复库(图文版).docx > '+title,
    content:title+'\n打开 Word 文档（或记事本），扫描药品条形码或追溯码，查看能否录入字符。如不能录入，请联系扫码枪商家排查。'}]);
  const bot=new ReplyOrchestrator({config:cfg,store,kbRetriever:kb,replyGenerator:{async generateReply(){return '需要补充资料'}}});
  const q='扫码枪怎么连接电脑';
  async function ask(id:string,prev:string,text='有线',expired=false){
    if(prev){
      bot.recordExchange(id,prev,'是有线还是无线？');
      store.incrementClarificationCount(id);
      if(expired)store.getHistory(id)[0].timestamp-=65*60_000;
    }
    const r=await bot.decide({sessionId:id,uid:'test',userText:text});
    return r.action==='reply'?r.replyText:r.action;
  }
  assert.match(await ask('good',q),/记事本/);
  for(const [id,prev,text,expired] of [['printer','打印机怎么连接','有线',false],['empty','','有线',false],
    ['expired',q,'有线',true],['changed',q,'换个问题，打印机是有线的',false]] as const){
    assert.doesNotMatch(await ask(id,prev,text,expired),/记事本/);
  }
  assert.equal(await ask('repeat',q,'还是不行'),'handoff');
  assert.equal(await ask('region','','这个地区能对接医保吗'),'handoff');
  assert.equal(await ask('stock','','刚到了一批新药想增加库存'),'handoff');
});

test('历史抽查回归：收费状态、缺货、模板和硬件故障分别处理',async()=>{
  const {checkOperationContext}=await import('../src/ai/clinicIntent.js');
  const {checkAnswer}=await import('../src/ai/answerCheck.js');
  for(const text of ['预结算以后要改自费','医保码需要重新对码吗','退费后已上传的追溯码退回了吗','商品未入库已经用了']){
    assert.ok(checkOperationContext(text).reason,text);
  }
  for(const text of ['这个要打印盖章发给你们吗','打印机用不了','入库单已经有了没收到货','帮我弄个模板','码上放心帮忙绑定','不想开通医保结算','药品医保码搜不到']){
    assert.ok(checkOperationContext(text).ask,text);
  }
  for(const text of ['已接诊的患者如何删除','如何打印处方模板','打印机无法开机','医保对码流程','刚到了一批货怎么入库']){
    assert.deepEqual(checkOperationContext(text),{},text);
  }
  for(const text of ['需要我远程示范一下吗？','请取消收费单','[资料中的链接]']){
    assert.ok(checkAnswer(text,['系统设置'],[]),text);
  }
});

test('临时等待保留追问，明确解决才清理，包含新问题时继续处理',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const config=loadConfig();config.ai.mode='echo';config.kb.enabled=false;
  const store=new InMemorySessionStore();
  const bot=new ReplyOrchestrator({config,store,replyGenerator:{async generateReply(){return '请说明具体情况'}}});
  bot.recordExchange('s','电脑打印机不管用','请问页面有提示吗？');
  store.incrementClarificationCount('s');
  const ask=(userText:string)=>bot.decide({sessionId:'s',uid:'u',userText});
  assert.equal((await ask('我先看看')).action,'silent');
  assert.equal((await ask('好,我来试试')).action,'silent');
  assert.equal((await ask('行了,谢谢')).action,'silent');
  assert.equal(store.getClarificationCount('s'),1);
  assert.equal((await ask('我找到了 谢谢')).action,'silent');
  assert.equal(store.getClarificationCount('s'),0);
  assert.notEqual((await ask('我找到了，另外问下模板怎么设置')).action,'silent');
});

test('药师帮采购订单、码上放心发货单和异常情况区分处理',()=>{
  const match=(q:string)=>planWorkflow(q).rules.some(w=>w.id==='药师帮订单入库');
  assert.equal(match('药师帮买的药怎么导入库存'),true);
  for(const q of ['药师帮采购入库失败怎么处理','码上放心怎么导入药师帮采购入库单','药师帮怎么解绑']){
    assert.equal(match(q),false);
  }
});

test('二次追问只补缺失条件，保留原问题，避免循环追问',async()=>{
  const {missingDetail}=await import('../src/ai/operationFollowUp.js');
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const config=loadConfig();config.ai.mode='echo';config.kb.enabled=false;
  const store=new InMemorySessionStore();
  const bot=new ReplyOrchestrator({config,store,replyGenerator:{async generateReply(){return '测试'}}});
  const previous='蓝牙连不上打印机',prior='页面显示什么呢？',current='连接失败，找不到打印机';
  assert.match(missingDetail(previous,prior,current)??'',/型号/);
  assert.equal(missingDetail(previous,'什么型号？',current),undefined);
  assert.equal(missingDetail(previous,prior,'安卓手机连接失败'),undefined);
  assert.equal(missingDetail(previous,prior,'另外，医保结算连接失败'),undefined);
  bot.recordExchange('s',previous,prior);store.incrementClarificationCount('s');
  const first=await bot.decide({uid:'u',sessionId:'s',userText:current});
  assert.ok(first.action==='reply'&&first.source==='clarify');
  bot.recordExchange('s',current,first.replyText);
  const second=await bot.decide({uid:'u',sessionId:'s',userText:'不知道'});
  assert.ok(second.action==='handoff');
  assert.match(second.handoffSummary??'',/蓝牙连不上打印机/);
  assert.match(second.handoffSummary??'',/型号/);
});

test('已接诊记录删除需要客户确认对象和正式资料，保留医疗与人工拦截',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const config=loadConfig();config.ai.mode='echo';config.kb.enabled=true;
  const title='[问诊] 接诊记录可以删除吗？';
  const query=async(previous:string,current:string,evidence=true)=>{
    const store=new InMemorySessionStore();
    const answer=evidence?'已经接诊的记录是不能删除的哦':'仅说明如何打印。';
    const kbRetriever=new KnowledgeBaseRetriever([{id:'visit',isFaq:true,question:title,answer,
      content:title+' '+answer,source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]'}]);
    const bot=new ReplyOrchestrator({config,store,kbRetriever,replyGenerator:{async generateReply(){return '测试'}}});
    bot.recordExchange('s',previous,'您是想删除这个就诊记录吗');store.incrementClarificationCount('s');
    return bot.decide({uid:'u',sessionId:'s',userText:current});
  };
  const previous='病历和处方已写了，已保存，怎么删';
  const result=await query(previous,'嗯');
  assert.ok(result.action==='reply'&&result.replyText.includes('不能删除'));
  assert.doesNotMatch(result.replyText,/收费单|处方内容/);
  assert.equal((await query(previous,'嗯',false)).action,'handoff');
  assert.equal((await query(previous,'帮我转人工')).action,'handoff');
  assert.equal((await query(previous+'，药怎么吃','嗯')).action,'handoff');
});

test('无适用版本或双平台依据时保留人工核实',async()=>{
  const {checkOperationContext}=await import('../src/ai/clinicIntent.js');
  for(const q of ['苹果APP找不到打印入口','现病史有模板么','药师帮跟码上放心两个平台都要入出库吗']){
    assert.ok(checkOperationContext(q).reason,q);
  }
  assert.equal(checkOperationContext('处方模板怎么保存').reason,undefined);
});

test('打印机损坏联系厂家，系统打印异常、连接和未明确故障分开处理',async()=>{
  const {printerFault,printerHardware}=await import('../src/domain/workflows.js');
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const config=loadConfig();config.ai.mode='echo';config.kb.enabled=true;config.kb.vectorEnabled=false;
  const kbRetriever=new KnowledgeBaseRetriever([{id:'printer',source:printerHardware.source!,question:printerHardware.title,
    isFaq:true,content:'安装打印机 请找打印机商家处理硬件连接',answer:'请找打印机商家处理硬件连接'}]);
  const store=new InMemorySessionStore();
  const bot=new ReplyOrchestrator({config,store,kbRetriever,replyGenerator:{async generateReply(){return '模拟回答'}}});
  for(const text of ['打印机坏了','老师，小票打印机坏了怎么办？','打印机无法开机','打印机不通电']){
    const d=await bot.decide({sessionId:text,uid:'u',userText:text});
    assert.ok(d.action==='reply'&&d.source==='kb_faq_direct',text);
    assert.match(d.replyText,/厂家.*售后/);
    assert.doesNotMatch(d.replyText,/指示灯|充电|电源|设置/);
  }
  for(const q of ['打印机坏了吗','是不是打印机坏了','打印机没坏','打印机坏了换了新的，怎么设置','打印机蓝牙连接失败','打印机打开没反应','打印机设置坏了','打印机打不开了']){
    assert.equal(printerFault(q),false,q);
  }
  const software=await bot.decide({sessionId:'soft',uid:'u',userText:'其他软件可以正常打印，只有光谱云诊打印不了'});
  assert.ok(software.action==='reply'&&software.source==='clarify');
  assert.match(software.replyText,/预览/);
  assert.doesNotMatch(software.replyText,/厂家/);
  const first=await bot.decide({sessionId:'follow',uid:'u',userText:'打印机不管用'});
  assert.ok(first.action==='reply'&&first.source==='clarify');
  bot.recordExchange('follow','打印机不管用',first.replyText);
  const second=await bot.decide({sessionId:'follow',uid:'u',userText:'无法开机'});
  assert.ok(second.action==='reply'&&second.replyText.includes('厂家'));
  assert.equal((await bot.decide({sessionId:'agent',uid:'u',userText:'打印机坏了，请转人工'})).action,'handoff');
});

test('采购入库有效期首答逐项附带纠错截图和视频，支持文字兜底及人工纠正',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const {editTitle}=await import('../src/domain/workflows.js');
  const config=loadConfig();config.ai.mode='echo';config.kb.enabled=true;config.kb.vectorEnabled=false;
  config.kb.maxReplyImages=0;
  const userText='采购入库这个有效期如何修改？';
  const url='https://weixin.qq.com/sph/editDemo';
  const answer='请打开采购入库单，点击右侧的修改按钮，核对有效期后保存。';
  const video={id:'video',isFaq:true,source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
    question:'[操作小视频] 进价、数量等信息录错了该如何修改？',content:url,answer:url};
  for(const [pictures,link,corrected] of [[true,true,false],[true,false,false],[false,true,false],[false,false,false],[true,true,true]]){
    const images=pictures?['edit1.png','edit2.png']:undefined;
    const kbRetriever=new KnowledgeBaseRetriever([
      {id:'edit',isFaq:false,source:'光谱云诊标准常见回复库(图文版).docx > '+editTitle,question:editTitle,
       content:editTitle+'\n'+answer+(corrected?'\n视频：'+url:''),images},
      {...video,id:'other',question:'[教学视频] 药品手动入库。',answer:url+'Other',content:url+'Other'},
      ...(link?[video]:[]),
      ...(corrected?[{id:'c',source:'人工纠正',isFaq:true,correction:true,question:userText,answer,content:answer}]:[])
    ]);
    const bot=new ReplyOrchestrator({config,kbRetriever,store:new InMemorySessionStore(),
      replyGenerator:{async generateReply(){throw Error('不应依赖自由生成')}}});
    const d=await bot.decide({sessionId:'edit',uid:'u',userText});
    assert.ok(d.action==='reply'&&d.source!=='clarify');
    assert.match(d.replyText,/修改.*有效期.*保存/);
    assert.deepEqual(d.replyImages,images);
    assert.equal(d.replyText.split(url).length-1,link?1:0);
    assert.ok(!d.replyText.includes('Other'));
    if(corrected)assert.ok(d.replyText.startsWith(answer));
  }
});

test('网页端只有同会话出现新回复才确认发送，演练、切换和超时不提交',async()=>{
  const {QiyuWorkbenchRpa}=await import('../src/rpa/qiyuWorkbenchRpa.js');
  for(const mode of ['dry_run','switched','timeout','sent','archived']){
    const runtime={getMode:()=>mode==='dry_run'?'dry_run':'auto',addLog(){},
      getSessionDetail:()=>({status:mode==='archived'?'resolved':'ai'})};
    const rpa=new QiyuWorkbenchRpa({runtime,store:new InMemorySessionStore()} as any);
    let attempts=0;
    Object.assign(rpa,{
      readActiveSessionId:async()=>mode==='switched'&&attempts?'other':'s',
      readMessageTexts:async()=>mode==='sent'&&attempts?['原回复','新回复']:['原回复'],
      findFirstVisible:async()=>({click:async()=>{attempts++}})
    });
    const frame={page(){},waitForTimeout:async()=>{}};
    const input={click:async()=>{},fill:async()=>{},evaluate:async()=>'textarea'};
    if(mode==='archived'){
      await assert.rejects((rpa as any).fillAndOptionallySend(frame,input,'s','新回复'),/已取消发送/);
      assert.equal(attempts,0);
      continue;
    }
    assert.equal(await (rpa as any).fillAndOptionallySend(frame,input,'s','新回复'),mode==='sent');
    assert.equal(attempts,mode==='dry_run'?0:1);
  }
});

test('查找修改入口时的纯截图继承操作目标，不凭图片假定权限',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const config=loadConfig();config.vision.enabled=true;config.kb.strictMode=false;
  const store=new InMemorySessionStore();
  let prompt='';
  const bot=new ReplyOrchestrator({config,store,replyGenerator:{async generateReply(){throw Error('不能盲答')}},
    visionAnalyzer:{async analyze({userText}){
      prompt=userText;
      return {page:'采购入库',module:'库存管理',issueType:'user_operation',summary:'采购入库',errorText:'',reason:''};
    }}});
  bot.recordExchange('img','有效期怎么改','打开采购入库单，点击修改。');
  const input={sessionId:'img',uid:'u',userText:'',images:['data:image/png;base64,AAAA']};
  const first=await bot.decide(input);
  assert.match(prompt,/采购入库单的修改入口/);
  assert.ok(first.action==='reply'&&first.source==='clarify'&&first.replyText.includes('单据状态'));
  bot.recordExchange('img','',first.replyText);
  const second=await bot.decide(input);
  assert.ok(second.action==='handoff'&&second.handoffSummary?.includes('修改入口'));
});

test('多轮进度只在提交后生效，隔离会话、转人工和过期状态',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const {editTitle,printerHardware}=await import('../src/domain/workflows.js');
  const config=loadConfig();config.ai.mode='echo';config.kb.enabled=true;config.kb.vectorEnabled=false;
  const store=new InMemorySessionStore();
  const kbRetriever=new KnowledgeBaseRetriever([
    {id:'edit',source:'光谱云诊标准常见回复库(图文版).docx > '+editTitle,question:editTitle,isFaq:false,
      content:editTitle+' 进入采购入库，打开对应采购入库单，右侧点击修改，保存。'},
    {id:'printer',source:printerHardware.source!,question:printerHardware.title,
      isFaq:true,content:'安装打印机 请找打印机商家处理硬件连接',answer:'请找打印机商家处理硬件连接'}
  ]);
  const bot=new ReplyOrchestrator({config,store,kbRetriever,replyGenerator:{async generateReply(){return '[NEED_HANDOFF]'}}});
  const ask=(sessionId:string,userText:string)=>bot.decide({sessionId,uid:'u',userText,deferState:true});
  const issue='采购入库时把药品有效期填错了，如何修改？';
  const first=await ask('sale',issue);
  assert.ok(first.action==='reply'&&first.replyText.includes('修改'));
  assert.deepEqual(first.workflowIds,['采购入库纠错']);
  assert.equal(store.getDiagnosisState('sale'),undefined);
  bot.recordExchange('sale',issue,first.replyText);
  assert.equal(store.getDiagnosisState('sale')?.progress,'已建议修改入库单');
  const second=await ask('sale','没有这个按钮');
  assert.ok(second.action==='reply'&&second.source==='clarify');
  assert.match(second.replyText,/单据.*状态/);
  assert.equal(store.getDiagnosisState('sale')?.progress,'已建议修改入库单');
  bot.recordExchange('sale','没有这个按钮',second.replyText);
  store.incrementClarificationCount('sale');
  const third=await ask('sale','还是没有');
  assert.ok(third.action==='handoff'&&third.handoffSummary?.includes('待确认入库单状态'));
  store.setHumanTakeover('sale',true);
  assert.equal(store.getDiagnosisState('sale'),undefined);
  assert.equal(store.getClarificationCount('sale'),0);
  bot.recordExchange('expire',issue,first.replyText);
  assert.equal(store.getDiagnosisState('expire',Date.now()+3_600_001),undefined);
  bot.recordExchange('change',issue,first.replyText);
  bot.recordExchange('change','好了，另外怎么打印收费单','请检查打印设置');
  assert.equal(store.getDiagnosisState('change')?.progress,undefined);
  for(const id of ['hardware','software']){
    const q=await ask(id,'打印不出来');
    assert.ok(q.action==='reply'&&q.source==='clarify');
    bot.recordExchange(id,'打印不出来',q.replyText);
    store.incrementClarificationCount(id);
  }
  const power=await ask('hardware','机器完全不通电');
  assert.ok(power.action==='reply'&&power.replyText.includes('厂家'));
  const soft=await ask('software','处方，其他文档能打');
  assert.ok(soft.action==='reply'&&soft.replyText.includes('预览')&&!soft.replyText.includes('厂家'));
  assert.ok(planWorkflow('药品有效期录错了').question);
  assert.ok(planWorkflow('库存里的数量不对').question);
  assert.ok(!planWorkflow('账号有效期不对怎么改').rules.some(r=>r.id==='采购入库纠错'));
  const quantity=await ask('qty','库存里的数量不对');
  assert.ok(quantity.action==='reply'&&quantity.source==='clarify');
  bot.recordExchange('qty','库存里的数量不对',quantity.replyText);
  store.incrementClarificationCount('qty');
  const fix=await ask('qty','刚才那张单把十盒填成一百盒了');
  assert.ok(fix.action==='reply'&&fix.replyText.includes('修改入库数量')&&!fix.replyText.includes('盘点'));
  assert.deepEqual(planWorkflow('刚到货入库数量填错怎么改').rules.map(w=>w.id),['采购入库纠错']);
});

test('图文手册按业务标题和问题定位步骤，不公开本机路径或跨站图片',async t=>{
  const {matchedManual,stepIndex,publicSection}=await import('../src/kb/manual.js');
  const chapter={id:97,title:'药师帮订单一键入库（测试）',module:'库存管理',steps:[
    {text:'先进入采购页面完成账号绑定',images:['private.png']},
    {text:'入库前确认商品与库存资料的匹配关系，未匹配时点击药品框',images:['other.png']}
  ]};
  assert.equal(matchedManual([chapter],['药师帮订单入库']),chapter);
  assert.equal(matchedManual([chapter],['打印机硬件故障']),undefined);
  assert.equal(matchedManual([chapter],['药师帮订单入库','临时盘点']),undefined);
  assert.equal(stepIndex(chapter,'药师帮订单入库时商品未匹配怎么办'),1);
  assert.equal(stepIndex(chapter,'怎么绑定账号'),0);
  const info=publicSection(chapter);
  assert.equal(info.steps[1].images[0],'/quality/manual/97/1/0');
  assert.doesNotMatch(JSON.stringify(info),/private.png|other.png/);
  const app=Fastify();t.after(()=>app.close());
  const index=new KnowledgeBaseRetriever([{id:'test',source:'test',content:'测试资料',isFaq:false,manual:chapter}]);
  const runtime=new RpaRuntimeController(loadConfig(),new InMemorySessionStore(),index);
  app.register(qualityRoutes,{runtime});
  const url=info.steps[0].images[0];
  assert.equal((await app.inject({url})).statusCode,404);
  assert.equal((await app.inject({url,headers:{'sec-fetch-site':'cross-site'}})).statusCode,403);
  assert.equal((await app.inject({url:'/quality/manual/97/10/0'})).statusCode,404);
});

test('手册无匹配词或多组同分时不默认选第一组',async()=>{
  const {stepIndex}=await import('../src/kb/manual.js');
  const chapter={id:1,module:'库存',title:'入库',steps:['商品绑定','商品订单'].map(text=>({text,images:[]}))};
  assert.equal(stepIndex(chapter,'模板'),undefined);
  assert.equal(stepIndex(chapter,'商品'),undefined);
  assert.equal(stepIndex(chapter,'绑定'),0);
  assert.equal(stepIndex(chapter,'订单'),1);
});

test('截图定位隔离审核状态、平台、终端和多图冲突，不留原始字段值',async()=>{
  const {guide,validControls}=await import('../src/kb/screenGuide.js');
  const {labels,imageKey}=await import('../src/kb/manualOcr.js');
  const marks=labels([{t:'匹配关系 订单商品 供应商 13800001234',x:0.5,y:0.5}]);
  assert.equal(marks.some(m=>/138/.test(m.label)),false);
  assert.equal(validControls(['用户输入']),false);
  const screen={id:'one',hash:'test',section:1,step:0,image:0,title:'药师帮订单一键入库',module:'库存',task:'核对商品匹配',text:'示例审核步骤',marks};
  const query='药师帮商品未匹配怎么办';
  const candidate=guide([screen],[marks],query);
  assert.equal(candidate.kind,'候选参考');
  assert.doesNotMatch(candidate.message,/示例审核步骤/);
  const reviewed={...screen,review:{status:'approved' as const,controls:marks.map(m=>m.label),updated:1}};
  assert.equal(guide([reviewed],[marks],query).message,screen.text);
  for(const q of ['码上放心怎么操作','手机端如何操作','这个怎么办']){
    assert.equal(guide([reviewed],[marks],q).kind,'需确认');
  }
  assert.equal(guide([reviewed],[marks],'转人工').kind,'人工核实');
  assert.equal(guide([reviewed],[marks,[]],query).kind,'需确认');
  assert.equal(guide([reviewed,{...reviewed,section:2}],[marks],query).kind,'需确认');
  assert.equal(guide([{...reviewed,review:{...reviewed.review,status:'disabled'}}],[marks],query).kind,'需确认');
  const s={id:1,title:'章节',module:'库存',steps:[{text:'操作步骤',images:['a']}]};
  assert.notEqual(imageKey(s,0,0,'one'),imageKey(s,0,0,'two'));
  assert.notEqual(imageKey(s,0,0,'one'),imageKey({...s,title:'新版'},0,0,'one'));
});

test('同一菜单按明确目标查找入口，歧义和已停用入口不能推荐',async()=>{
 const {guide,locate}=await import('../src/kb/screenGuide.js');
 const marks=['供应商','采购入库','药师帮订单','手动入库'].map(label=>({label,area:'中左'}));
 const manual={id:'a',hash:'a',section:1,step:0,image:0,title:'手动入库',module:'库存',task:'采购入库入口',text:'步骤',marks};
 const platform={...manual,id:'b',section:2,title:'药师帮订单一键入库',task:'药师帮订单入口'};
 const screens=[manual,platform];
 assert.equal(locate([manual],marks),undefined);
 for(const q of ['怎么弄','新到货如何增加库存','不使用药师帮','药师帮还是手动入库','手机上怎么手动入库','药师帮打印机坏了','全量盘点']){
   assert.equal(guide(screens,[marks],q).kind,'需确认',q);
 }
 for(const s of screens){
   const r=guide(screens,[marks],s.title);
   assert.equal(r.kind,'候选参考');
   assert.equal('ref' in r&&r.ref?.id,s.section);
 }
 assert.equal(guide(screens,[[],marks],'手动入库').kind,'需确认');
 assert.equal(guide([platform,{...manual,review:{status:'disabled',controls:[],updated:1}}],[marks],'手动入库').kind,'需确认');
});

test('布局仅作辅助线索，不能独立识别业务',async()=>{
 const {locate}=await import('../src/kb/screenGuide.js');
 const {labels}=await import('../src/kb/manualOcr.js');
 const marks=labels([{t:'侧栏布局 供应商',x:0,y:0}],'modal');
 assert.deepEqual(marks.map(m=>m.label),['弹窗布局','供应商']);
 assert.equal(locate([{id:'b',hash:'b',section:1,step:0,image:0,title:'库存',module:'库存',text:'步骤',marks}],marks),undefined);
});

test('截图多轮跟进只保存界面词，区分目标、步骤、人工核实和失效',async()=>{
 const {screenTurn,lifetime}=await import('../src/kb/screenTurn.js');
 const marks=(labels:string)=>labels.split(' ').map(label=>({label,area:'中左'}));
 const menu=marks('供应商 采购入库 药师帮订单 手动入库');
 const match=marks('订单商品 匹配关系 药品框');
 const print=marks('打印设置 默认打印机 纸张规格');
 const base={id:'menu',hash:'1',section:1,step:0,image:0,module:'库存',title:'药师帮订单一键入库',text:'手册',task:'药师帮订单入口',marks:menu};
 const approved={status:'approved' as const,controls:match.map(m=>m.label),updated:1};
 const item={...base,id:'match',step:2,marks:match,task:'核对商品匹配',review:approved};
 const screens=[base,item,{...base,id:'manual',section:2,title:'手动入库',task:'采购入库入口'},
   {...base,id:'print',section:3,title:'如何打印收费单等资料',task:'设置打印机和尺寸',marks:print}];
 const first=screenTurn(screens,[menu],'店里新到货怎么增加库存？',undefined,1);
 assert.match(first.result.draft,/采购入库/);
 const entry=screenTurn(screens,[],'药师帮',first.context,2);
 assert.equal(entry.context?.step,'药师帮订单入口');
 assert.equal(entry.result.draft,undefined);
 const next=screenTurn(screens,[match],'然后呢',entry.context,3);
 assert.match(next.result.transition,/药师帮订单入口.*核对商品匹配/);
 assert.match(next.result.draft,/药品框/);
 assert.doesNotMatch(JSON.stringify(next.context),/然后呢/);
 assert.equal(screenTurn(screens,[],'然后呢',next.context,3+lifetime).context,undefined);
 assert.equal(screenTurn(screens,[],'入库成功了吗',next.context,5).result.kind,'人工核实');
 assert.equal(screenTurn(screens,[],'今天星期几',next.context,5).context,undefined);
 assert.equal(screenTurn(screens,[print],'下一步',next.context,5).context,undefined);
 assert.equal(screenTurn(screens,[[]],'然后呢',next.context,5).result.draft,undefined);
 assert.equal(screenTurn([{...item,review:undefined}],[match],'如何匹配').result.draft,undefined);
 assert.equal(screenTurn([{...item,review:{...approved,status:'disabled'}}],[],'然后呢',next.context,5).context,undefined);
 const printer=screenTurn(screens,[print],'打印机不管用');
 assert.match(screenTurn(screens,[],'无法开机',printer.context).result.draft,/厂家/);
 assert.equal(screenTurn(screens,[print],'打印机没坏，只有云诊不能打印').result.draft,undefined);
});

test('零售价、有效期和绑定自查只按正式资料起草，保留模型复核与相邻问题分流',async(t)=>{
 const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
 const {loadKnowledgeDirectory}=await import('../src/kb/loader.js');
 const {checkOperationContext}=await import('../src/ai/clinicIntent.js');
 const {checkAnswer}=await import('../src/ai/answerCheck.js');
 const config=loadConfig();config.ai.mode='llm';config.kb.enabled=true;
 const items=(await loadKnowledgeDirectory(config.kb.dir)).filter(x=>!x.correction&&!x.reviewedCase);
 if(items.length===0){t.skip('CI 环境未挂载本地 knowledge/ 文档库，跳过此条实文档校验');return;}
 const kbRetriever=new KnowledgeBaseRetriever(items);
 let reviews=0;
 let allow=true;
 const generator={
   async generateReply(){throw Error('明确操作不应生成猜测步骤')},
   async verifyReply(){reviews++;return allow?{ok:true as const,source:0}:{ok:false as const,reason:'无法确认'}}
 };
 for(const [userText,expected] of [
   ['入库时发现零售价/销售价不对，在哪里修改？',/操作视频参考.*weixin/],
   ['药品销售价在哪改？',/修改零售价/],
   ['采购入库时把药品有效期填错了，如何修改？',/采购入库单.*修改.*有效期.*保存/],
   ['入库效期录错了怎么改',/采购入库单/],
   ['如何确认码上放心平台是否已经绑定成功？',/发货单导入.*供应商.*不能仅凭/],
   ['怎么查码上放心绑定了没',/发货单导入/],
 ] as const){
   const bot=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever,replyGenerator:generator});
   const r=await bot.decide({uid:'test',sessionId:'test',userText});
   assert.equal(r.action,'reply',userText);
   if(r.action==='reply')assert.match(r.replyText,expected);
 }
 assert.equal(reviews,6);
 allow=false;
 const rejected=await new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever,replyGenerator:generator})
  .decide({uid:'test',sessionId:'test',userText:'零售价怎么改'});
 assert.equal(rejected.action,'handoff');
 assert.ok(checkOperationContext('帮我查一下码上放心绑定成功了吗').reason);
 assert.ok(checkOperationContext('入库单的有效期没有修改按钮').ask);
 assert.ok(checkAnswer('能拉到发货单说明已经绑定成功',[],['码上放心绑定核对']));
 for(const q of ['手机采购入库有效期填错','有效期和进价入库同时录错','已收费后修改零售价会影响历史单据吗','码上放心绑定失败怎么办']){
  assert.ok(!planWorkflow(q).rules.some(rule=>rule.draft?.(q)),q);
 }
});

test('已检索但缺少正式依据的案例不会进入提示或计入引用',async()=>{
 const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
 const {reviewedItem}=await import('../src/kb/loader.js');
 const config=loadConfig();config.kb.enabled=true;config.ai.mode='llm';
 const question='药品销售价在哪里修改';
 const title='[操作小视频] 药品录入后如何修改零售价等基础信息';
 const body='药品录入后修改零售价等基础信息，操作视频 https://weixin.qq.com/sph/AcZV1XIyu';
 const q='手机端'+question;
 for(const unsupported of [true,false]){
  const item=reviewedItem({id:'abcdef0123456789',status:'approved',issue:q,scope:'药品录入后',
    evidence:'药品录入操作视频',steps:unsupported?'打开【不存在的菜单】':'参考零售价修改视频'});
  const kbRetriever=new KnowledgeBaseRetriever([item,{id:'doc',source:'七鱼官方常用语知识库.xlsx[七鱼官方常用语]',question:title,isFaq:true,answer:body,content:body}]);
  assert.equal(kbRetriever.searchCases(q,0.7)[0]?.item.id,item.id);
  let used='',context='';
  const bot=new ReplyOrchestrator({config,store:new InMemorySessionStore(),kbRetriever,onCaseIncluded:id=>{used=id},
   replyGenerator:{async generateReply(input){context=input.knowledgeContext??'';return '[NEED_HANDOFF]'}}});
  await bot.decide({uid:'test',sessionId:'test',userText:q});
  assert.match(context,/操作视频/);
  assert.equal(used,unsupported?'':item.id);
  assert.equal(context.includes('辅助排查案例'),!unsupported);
 }
});

test('七鱼和模拟保持同样的长期目标，换题、解决和超时不会回流旧历史',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const config=loadConfig();
  config.ai.mode='echo';
  Object.assign(config.kb,{enabled:true,strictMode:false,vectorEnabled:false,minScore:0});
  config.session.maxHistoryMessages=12;
  const kb=new KnowledgeBaseRetriever([{id:'demo',source:'demo',content:'定位资料 查询页面 操作',isFaq:false}]);
  const queries:string[]=[];
  kb.searchAsync=async(q)=>{queries.push(q);return []};
  const store=new InMemorySessionStore();
  let history:string[]=[];
  const bot=new ReplyOrchestrator({config,store,kbRetriever:kb,replyGenerator:{
    async generateReply(v){history=v.history.map(m=>m.content);return '模拟回复'}
  }});
  const ask=async(sessionId:string,userText:string,deferState=true)=>{
    history=[];queries.length=0;
    return bot.decide({sessionId,userText,uid:'test',deferState});
  };
  const terms:string[]=[];
  for(const id of ['auto','simulate']){
    bot.recordExchange(id,'电脑采购入库有效期修改','请打开原单',undefined,false,undefined,{workflowIds:['采购入库纠错']});
    for(let i=0;i<6;i++)bot.recordExchange(id,'补充'+i,'已了解');
    const before=store.getDiagnosisState(id);
    assert.equal(before?.turn,7);
    assert.equal(store.getHistory(id)[0].content,'补充0');
    await ask(id,'那我现在用的是手机端，已经打开了之前您说的页面，接下来应该怎么操作呢',id==='auto');
    assert.match(queries[0],/采购入库有效期修改/);
    assert.match(queries[0],/采购入库纠错/);
    assert.doesNotMatch(queries[0],/电脑/);
    terms.push(queries[0]);
    if(id==='auto')assert.deepEqual(store.getDiagnosisState(id),before);
  }
  assert.equal(terms[0],terms[1]);
  const next='换个问题，导出数据怎么操作';
  await ask('auto',next);
  assert.equal(history.length,0);
  assert.equal(store.getHistory('auto').length,12);
  bot.recordExchange('auto',next,'请告诉我报表名称',undefined,false,undefined,{clarification:true});
  assert.equal(store.getClarificationCount('auto'),1);
  await ask('auto','那这个可以按月查看吗');
  assert.equal(history.length,2);
  assert.doesNotMatch([...queries,...history].join(' '),/入库|补充/);
  await ask('auto','我先看看',false);
  assert.equal(store.getHistory('auto').length,2);
  await ask('auto','好了，谢谢',false);
  assert.equal(store.getHistory('auto').length,0);
  assert.equal(store.getClarificationCount('auto'),0);
  for(const m of store.getHistory('simulate'))m.timestamp-=65*60_000;
  await ask('simulate','那这个可以按月查看吗');
  assert.equal(history.length,0);
  assert.doesNotMatch(queries.join(' '),/入库/);
  bot.recordExchange('simulate','那这个可以按月查看吗','请核实');
  assert.equal(store.getHistory('simulate').length,2);
  store.setHumanTakeover('simulate',true);
  store.setHumanTakeover('simulate',false);
  assert.equal(store.getHistory('simulate').length,0);
});

test('连续模拟复核原单，否定新增、长句补充和后续转人工摘要不混淆',async t=>{
  const {editTitle}=await import('../src/domain/workflows.js');
  const cfg=loadConfig();cfg.ai.mode='echo';cfg.kb.enabled=true;cfg.kb.vectorEnabled=false;
  const store=new InMemorySessionStore();
  const kb=new KnowledgeBaseRetriever([{id:'edit',source:'光谱云诊标准常见回复库(图文版).docx > '+editTitle,
    question:editTitle,isFaq:false,content:editTitle+' 进入采购入库，打开对应采购入库单，右侧点击修改，保存。'}]);
  const app=Fastify();
  t.after(()=>app.close());
  app.register(qualityRoutes,{runtime:new RpaRuntimeController(cfg,store,kb)});
  const turns=[{question:'店里新到货怎么增加库存',answer:'请走采购入库',clarification:true,workflowIds:['新到货入库']}];
  const ask=async(text:string,previous:unknown=turns)=>app.inject({method:'POST',url:'/quality/test',
    headers:{'x-quality':'local'},payload:{text,turns:previous}});
  const question='不是新货，是原单数量填错了';
  const edit=(await ask(question)).json();
  assert.equal(edit.action,'回答');
  assert.match(edit.text,/修改入库数量/);
  assert.doesNotMatch(edit.text,/新增|盘点/);
  turns.push({question,answer:edit.text,clarification:false,workflowIds:edit.recordedWorkflows});
  const missing='我用的是电脑端，我已经打开了对应的采购入库单，右侧只有查看和打印，跟您说的界面不一样';
  const detail=(await ask(missing)).json();
  assert.equal(detail.action,'追问');
  assert.match(detail.text,/单据.*状态/);
  assert.doesNotMatch(detail.text,/现在打开的是/);
  turns.push({question:missing,answer:detail.text,clarification:true,workflowIds:detail.recordedWorkflows});
  const result=(await ask('显示已完成，我用的是店员账号')).json();
  assert.equal(result.action,'转人工');
  for(const fact of ['电脑','店员','未显示','客户已打开原单','已完成'])assert.ok(result.handoffSummary.includes(fact),result.handoffSummary);
  assert.doesNotMatch(result.handoffSummary,/新到货|权限不足/);
  assert.equal((await ask('下一步',[null])).statusCode,400);
  assert.equal((await ask('下一步',Array(21).fill(turns[0]))).statusCode,400);
  assert.equal(store.getHistory('test').length,0);
});

test('恢复 AI 只用接管期间新增的客户反馈，不把历史或人工建议当结果',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const config=loadConfig();config.ai.mode='echo';config.kb.enabled=false;
  const store=new InMemorySessionStore();
  const runtime=new RpaRuntimeController(config,store);
  const initial=[{role:'visitor' as const,text:'以前能看到打印预览'},{role:'staff' as const,text:'请再看一下打印预览'}];
  for(const id of ['new','old']){
    runtime.setSessionTakeover(id,true);
    runtime.syncDomTimeline(id,'测试',initial);
    if(id==='new'){
      runtime.syncDomTimeline(id,'测试',[...initial,{role:'visitor',text:'现在看不到打印预览'},{role:'staff',text:'请再试试'}]);
    }
    assert.equal(store.getDiagnosisState(id),undefined);
    runtime.setSessionTakeover(id,false);
    assert.equal(store.getHistory(id).length,0);
  }
  assert.equal(store.getDiagnosisState('old'),undefined);
  assert.equal(store.getDiagnosisState('new')?.preview,'未显示');
  let context='';
  const bot=new ReplyOrchestrator({config,store,replyGenerator:{async generateReply(input){
    context=input.knowledgeContext??'';
    return '测试';
  }}});
  await bot.decide({sessionId:'new',uid:'test',userText:'那手机上呢',deferState:true});
  assert.match(context,/打印预览：未显示/);
  assert.doesNotMatch(context,/请再试试|以前/);
});

test('客户改口终端、换图和否定推测时，只保留当前证据',async()=>{
  const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
  const {customerFacts}=await import('../src/ai/conversation.js');
  const store=new InMemorySessionStore();
  const bot=new ReplyOrchestrator({store,config:loadConfig(),replyGenerator:{async generateReply(){return '测试'}}});
  bot.recordExchange('s','电脑端，采购入库有效期填错了','请检查单据状态',undefined,true,
    {page:'采购入库',errorText:'原图提示',module:'库存管理'} as any);
  assert.equal(store.getDiagnosisState('s')?.errorText,'原图提示');
  bot.recordExchange('s','不是电脑，是手机端','好的',undefined,true,{module:'库存管理'} as any);
  const state=store.getDiagnosisState('s');
  assert.equal(state?.terminal,'手机');
  assert.equal(state?.page,undefined);
  assert.equal(state?.errorText,undefined);
  assert.match(state!.goal!,/有效期/);
  assert.deepEqual(customerFacts('我不是管理员账号，单据没显示已审核，如果能看到打印预览怎么办？'),{});
  assert.deepEqual(customerFacts('我已经打开采购入库单，单据显示已完成，我用的是店员账号'),{
    orderOpened:true,orderStatus:'已完成',account:'店员',
  });
});

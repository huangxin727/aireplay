import test from 'node:test';
import assert from 'node:assert/strict';
import { prefix } from '../src/evaluation/replayData.js';
import { summarize } from '../src/evaluation/replayMetrics.js';
import { labels } from '../src/evaluation/replaySet.js';
import { planWorkflow } from '../src/domain/workflows.js';
import { checkAnswer } from '../src/ai/answerCheck.js';
import { analyzeClinicTurn } from '../src/ai/clinicIntent.js';

test('回放只读取当前判断点以前的信息，过滤自动语并拒绝非文本输入',()=>{
  const messages=['问候','客户问题','补充','自动回复','人工追问','第二轮','不应读取的答案'].map((msg,i)=>({
    msg,time:i,autoReply:i===3?1:0,mType:1,from:[0,1,1,0,0,1,0][i],
  })).reverse();
  assert.deepEqual(prefix(messages,false),['客户问题 补充']);
  assert.deepEqual(prefix(messages,true),['客户问题 补充','人工追问','第二轮']);
  assert.throws(()=>prefix([...messages,{time:1,from:1,mType:2,msg:''}],false));
  assert.throws(()=>prefix([...messages,{time:1,from:1,mType:1,msg:'请问验证码'}],false));
});

test('回放清单不接受缺题，不能把采购记录和错误盘点建议判为正确',()=>{
  const rows=labels.map(([key,action])=>({key,action,text:'',ms:10}));
  assert.throws(()=>summarize(rows.slice(1)));
  rows[0].text='需要采购入库记录，在临时盘点中输入购入数量';
  assert.equal(summarize(rows).scores[0].pass,false);
  rows[0].text='本次新增的货物应做采购入库';
  assert.equal(summarize(rows).scores[0].pass,true);
});

test('采购补货、库存核对和部分退费决策边界',()=>{
  const flow=planWorkflow('已有档案，新到货是否临时盘点增加库存？');
  assert.deepEqual(flow.rules.map(r=>r.id),['新到货入库']);
  assert.ok(checkAnswer('盘点增加数量',['采购入库记录'],['新到货入库']));
  assert.ok(checkAnswer('先全部收费然后退费',['收费退费'],['部分退费']));
  assert.ok(checkAnswer('直接退费',['退费说明'],['收费与药房']));
  assert.match(analyzeClinicTurn('怎么改库存数量').question!,/采购入库/);
  assert.match(analyzeClinicTurn('处方打印不出来').question!,/反应/);
  assert.ok(planWorkflow('码上放心都处理完了吗').handoff);
  assert.ok(planWorkflow('打印横向纵向能分别默认吗').handoff);
  assert.ok(!planWorkflow('临时盘点怎么做').rules.some(r=>r.id==='新到货入库'));
  assert.deepEqual(planWorkflow('老师，药物重复入库怎样删除？').rules.map(r=>r.id),['重复入库退货']);
  assert.deepEqual(planWorkflow('像这种药品类型录错了的怎么改呢？').rules.map(r=>r.id),['药品类型修改']);
  assert.deepEqual(planWorkflow('您好昨日入库处方找不到药').rules.map(r=>r.id),['开处方搜不到药']);
  assert.deepEqual(planWorkflow('怎么上传追溯码到码上放心').rules.map(r=>r.id),['码上放心自动上传']);
  assert.equal(planWorkflow('市场监督管理局来说我们码上放心数据还是0，需要手动上传吗').rules.some(r=>r.id==='码上放心自动上传'),false);
  assert.equal(planWorkflow('掌店易怎么解绑药师帮').rules.some(r=>r.id==='解绑药师帮'),false);
  assert.deepEqual(planWorkflow('老系统的库存数据怎么导进去').rules.map(r=>r.id),['数据迁移导入']);
  assert.deepEqual(planWorkflow('完成收费后库存总量没变化是怎么回事').rules.map(r=>r.id),['收费后库存未变化']);
  assert.deepEqual(planWorkflow('扫码提示条形码未绑定商品档案怎么办').rules.map(r=>r.id),['扫码提示不存在']);
  assert.deepEqual(planWorkflow('怎么对接码上放心').rules.map(r=>r.id),['码上放心对接流程']);
});

test('历史回放按时间截断，不读取链接、未来回复或跨十分钟的追问',async()=>{
 const {decisions}=await import('../src/evaluation/historyTurns.js');
 const rows=['上一张图','怎么入库','自动回复','采购入库吗？','新到货','后续答案','退费','验证码'].map((msg,i)=>({
   time:i+(i>=6?600000:0),from:[1,1,0,0,1,0,1,1][i],autoReply:i===2?1:0,mType:i===0?2:1,msg:i===0?'https://invalid.test/img':msg
 }));
 const rounds=[...decisions(rows.slice(0,7).reverse())];
 assert.equal(rounds.length,3);
 assert.equal(rounds[0].current.images,1);
 assert.equal(rounds[1].previous?.text,'怎么入库');
 assert.equal(rounds[1].prior,'采购入库吗？');
 assert.doesNotMatch(JSON.stringify(rounds),/https|后续答案|自动回复/);
 assert.equal(rounds[2].previous,undefined);
 assert.equal([...decisions(rows)].length,2);
});

test('结束语后的收费问题不会带上药师帮入库上下文，真实追问仍保留',async()=>{
 const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
 const {InMemorySessionStore}=await import('../src/store/memoryStore.js');
 const {loadConfig}=await import('../src/config/env.js');
 const config=loadConfig();
 config.kb.enabled=false;
 for(const close of [true,false]){
  const store=new InMemorySessionStore();
  const calls:string[]=[];
  const bot=new ReplyOrchestrator({config,store,replyGenerator:{async generateReply(input){
    calls.push(JSON.stringify([input.userText,input.history]));return '[NEED_HANDOFF]';
  }}});
  bot.recordExchange('case','我想了解采购页面',close?'请问您这边还有什么问题吗？':'您想了解哪个页面呢？');
  store.incrementClarificationCount('case');
  await bot.decide({sessionId:'case',uid:'offline',userText:'诊疗项目怎么收费'});
  assert.ok(calls.length);
  assert.equal(calls[0].includes('采购页面'),!close);
 }
});

test('收费时缺少追溯码先区分入口与数据，不重复入库指引',async()=>{
 const {missingDetail,wasDetailQuestion}=await import('../src/ai/operationFollowUp.js');
 for(const term of ['追遡码','追溯码']){
  const ask=missingDetail('入库时采集过了','是在哪一步看不到？','开方后收费的时候没有'+term);
  assert.match(ask!,/扫码入口/);
  assert.ok(wasDetailQuestion(ask!));
  assert.equal(missingDetail('入库时采集过了',ask!,'收费时没有'+term),undefined);
 }
 assert.equal(missingDetail('采购入库','哪个页面？','退费后收费看不到追溯码'),undefined);
});

test('纯指代缺少截图时先追问，仍无信息转人工',async()=>{
 const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
 const {InMemorySessionStore}=await import('../src/store/memoryStore.js');
 const {loadConfig}=await import('../src/config/env.js');
 const config=loadConfig();config.kb.enabled=false;
 const store=new InMemorySessionStore();
 let called=false;
 const bot=new ReplyOrchestrator({config,store,replyGenerator:{async generateReply(){called=true;return '无依据'}}});
 const turn={sessionId:'demo',uid:'offline',userText:'怎么办？'};
 const r=await bot.decide(turn);
 assert.equal(r.action,'reply');
 if(r.action!=='reply')return;
 assert.equal(r.source,'clarify');
 bot.recordExchange('demo',turn.userText,r.replyText);
 assert.equal((await bot.decide({...turn,userText:'就是这个'})).action,'handoff');
 assert.equal(called,false);
});

test('上轮带图但本轮无法复用时，下一步不能凭空给操作指引',async()=>{
 const {ReplyOrchestrator}=await import('../src/ai/orchestrator.js');
 const {InMemorySessionStore}=await import('../src/store/memoryStore.js');
 const {loadConfig}=await import('../src/config/env.js');
 const config=loadConfig();config.kb.enabled=false;
 const store=new InMemorySessionStore();
 const bot=new ReplyOrchestrator({config,store,replyGenerator:{async generateReply(){throw Error('不应调用模型')}}});
 for(const text of ['然后呢','下一步','怎么弄']){
  bot.recordExchange(text,'请看这张图','您先看一下',undefined,true);
  const saved=store.getHistory(text)[0];
  assert.equal(saved.hadImage,true);
  assert.equal(saved.screenshotUrls,undefined);
  const r=await bot.decide({sessionId:text,uid:'offline',userText:text});
  assert.equal(r.action,'reply');
  assert.equal(r.action==='reply'&&r.source,'clarify');
 }
});

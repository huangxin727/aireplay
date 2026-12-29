import assert from 'node:assert/strict';
import test from 'node:test';
import { findEvidence, needsEvidenceSearch, referenceDraft } from '../src/ai/evidenceAgent.js';
import { runToolCallingLoop, type ReplyGenerator, type ToolCallingLoopClient } from '../src/ai/llm.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { loadConfig } from '../src/config/env.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';

const kb = new KnowledgeBaseRetriever([{
  id:'manual',source:'手册',isFaq:false,question:'查询历史处方',content:'在问诊中查看历史处方。'
}]);
const call = (name:string, args:object) => ({
  id:'request',type:'function',function:{name,arguments:JSON.stringify(args)}
});
const invoke = (...responses:object[]): ReplyGenerator['callEvidenceTools'] => async input => {
  const client = {chat:{completions:{async create(){
    return {choices:[{message:responses.shift()}]};
  }}}} as unknown as ToolCallingLoopClient;
  return runToolCallingLoop({...input,client,model:'test',maxCalls:3,finalize:{after:'read_reference',instruction:'选择依据'}});
};
const ask = (callEvidenceTools:ReplyGenerator['callEvidenceTools']) => findEvidence({
  generator:{callEvidenceTools,async generateReply(){return '';}}, kb, question:'之前用的那些药在哪儿看',history:[],minScore:0.1,
});

test('R21 至 R27 条件性规则可通过工具查阅，不能把规则当本单状态直接发给客户', async()=>{
  // R25 是固定人工分流，不由模型决定。
  for (const id of ['R21','R22','R23','R24','R26','R27']) {
    const hits=await ask(invoke({tool_calls:[call('read_reference',{id})]},{content:JSON.stringify({ids:[id]})}));
    assert.equal(hits[0]?.item.id,'rule:'+id);
    assert.equal(referenceDraft(hits,hits[0]),undefined);
  }
});

test('R01 工具能依据首次空结果换词检索，最终只引用本轮实际查到的条目', async()=>{
  const hits = await ask(invoke(
    {tool_calls:[call('search_knowledge',{query:'xyzABC'})]},
    {tool_calls:[call('search_knowledge',{query:'查询历史处方'})]},
    {content:'{"ids":["K0","K0"]}'},
  ));
  assert.deepEqual(hits.map(h=>h.item.id),['manual']);
  assert.equal(needsEvidenceSearch(hits,'查询历史处方',1),false);
});

test('重复图文版本不会挤掉相关章节，第二轮只返回未查阅的章节',async()=>{
  const titles=['打印','打印','打印','打印','复诊患者查询','门诊记录','候诊','设置'];
  const seen:string[][]=[];
  const hits=await findEvidence({question:'怎么查之前的方子',minScore:0.3,history:[],
    kb:{async searchAsync(){return titles.map((title,i)=>({item:{id:String(i),question:title,content:title,source:'手册',isFaq:false},score:0.9-i*0.02}));}},
    generator:{async generateReply(){return ''},async callEvidenceTools(request){
      const search=request.tools.find(t=>t.name==='search_knowledge')!;
      for(const query of ['查询复诊患者','门诊历史记录']){
        const data=JSON.parse(await search.execute({query}));
        seen.push(data.map((row:{title:string})=>row.title));
      }
      return undefined;
    }}});
  assert.deepEqual(hits,[]);
  assert.equal(seen[0][0],'复诊患者查询');
  assert.equal(new Set(seen.flat()).size,seen.flat().length);
  assert.ok(seen[1].length);
});

test('工具不能凭空选资料、透传回复、查询其他会话或超过预算',async()=>{
  const read=call('read_reference',{id:'R18'});
  for(const actions of [
    [{content:'{"ids":["R18"]}'}],
    [{tool_calls:[read]},{content:'{"ids":["R16"]}'}],
    [{tool_calls:[read]},{content:'直接退款'}],
    [{tool_calls:[call('read_reference',{id:'R18',uid:'other'})]},{content:'{"ids":["R18"]}'}],
    [{tool_calls:[call('order_status_summary',{})]},{content:'{"ids":["R18"]}'}],
    [{tool_calls:Array(4).fill(read)},{content:'{"ids":["R18"]}'}],
  ]) assert.deepEqual(await ask(invoke(...actions)),[]);
  assert.deepEqual(await ask(async()=>{throw Error('provider unsupported')}),[]);
  const timed = await runToolCallingLoop({client:{chat:{completions:{create:()=>new Promise(()=>{})}}},
    model:'test',tools:[],messages:[],totalTimeoutMs:25});
  assert.equal(timed.timedOut,true);
});

test('R01 图文续问带入同一轮状态，速查表受原话地区限制，工具轨迹不留原话',async()=>{
  let payload='', observation='', queried=false;
  const hits=await findEvidence({kb, question:'不是重庆的，能用吗？',minScore:0.3,
    screenshot:'平板，患者姓名：测试，手机号：13900001111',history:[{role:'user',content:'苹果的',timestamp:1}],
    tables:[{id:'readonly',description:'测试',matches:()=>false,lookup:async()=>{queried=true;return undefined},
      references:[{title:'重庆市医保对接参数',source:'速查',content:'地区专用'}]}],
    generator:{async generateReply(){return ''},async callEvidenceTools(request){
      payload=JSON.stringify(request);
      return invoke({content:'{"ids":[]}'})!(request);
    }}}, trace=>{observation=JSON.stringify(trace)});
  assert.equal(queried,false);
  assert.deepEqual(hits,[]);
  assert.match(payload,/苹果的/);
  assert.match(payload,/平板/);
  assert.doesNotMatch(payload,/13900001111|重庆市医保对接参数/);
  assert.doesNotMatch(observation,/苹果的|平板|13900001111/);
});

test('R02 可售不足截图不能凭相似度直接盘点，先核对待办和锁定',async()=>{
  assert.equal(needsEvidenceSearch([{item:{id:'stock',source:'手册',content:'盘点',isFaq:false},score:1}],
    '手上有货，为什么卖不了',0.85,true),true);
  const hits=await ask(invoke({tool_calls:[call('read_reference',{id:'R02'})]},{content:'{"ids":["R02"]}'}));
  const draft=referenceDraft(hits,hits[0],true);
  assert.match(draft ?? '',/药房.*收费.*可售库存.*禁售.*锁定/);
  assert.doesNotMatch(draft ?? '',/盘点|解锁|补发/);
});

test('R07 只问库存变化时规则工具不给补采或退费步骤，也不能把规则当成看图结论',async()=>{
  const hits=await ask(invoke({tool_calls:[call('read_reference',{id:'R07'})]},{content:'{"ids":["R07"]}'}));
  const draft=referenceDraft(hits,hits[0]);
  assert.match(draft ?? '',/发药出库后.*库存.*减少/);
  assert.doesNotMatch(draft ?? '',/退药|退费|重收|补采/);
  assert.equal(referenceDraft(hits,hits[0],true),undefined);
});

test('R18 客服实际调用规则工具，绕过重复目录查询但仍经答复复核，关闭后回退',async()=>{
  for (const enabled of [true,false]) {
    const config=loadConfig();
    Object.assign(config.kb,{enabled:true,dir:'',catalogRoutingEnabled:true,evidenceToolsEnabled:enabled});
    config.ai.mode='llm';
    const steps:string[]=[];
    const bot=new ReplyOrchestrator({config,kbRetriever:kb,store:new InMemorySessionStore(),replyGenerator:{
      async callEvidenceTools(request){
        steps.push('tools');
        return invoke({tool_calls:[call('read_reference',{id:'R18'})]},{content:'{"ids":["R18"]}'})!(request);
      },
      async routeKnowledgeCatalog(){steps.push('catalog');return ['manual'];},
      async generateReply({knowledgeContext}){
        if(enabled)assert.match(knowledgeContext ?? '',/收费小票上的收费员默认/);
        return '收费小票上的收费员默认是收费时登录账号的成员，不能直接修改。';
      },
      async verifyReply(){steps.push('verify');return {ok:false,reason:'独立复核否决'};}
    }});
    const d=await bot.decide({sessionId:'s',uid:'u',userText:'给客人结完账打出来那张纸，上面经手人能换成值班同事的名字不？'});
    assert.deepEqual(steps, [enabled?'tools':'catalog','verify']);
    assert.equal(d.action,'handoff');
  }
});

import { availabilityAction, heldAction, pendingTraceAction, repriceAction, refundAction } from '../src/domain/supportPolicy.js';
import { planFeedback, progressSnapshot, progressTool } from '../src/ai/taskAgent.js';
import { observeProgress } from '../src/ai/taskProgress.js';
import type { TaskBrief } from '../src/store/taskBrief.js';

test('R02 只检查没排除的待办，两项都排除才能继续核对锁定',()=>{
  assert.equal(availabilityAction('pending','clear'),'wait');
  assert.equal(availabilityAction('unknown','clear'),'checkDispense');
  assert.equal(availabilityAction('clear','unknown'),'checkCharge');
  assert.equal(availabilityAction('clear','clear'),'checkLock');
});
test('R04 加项目无需来源，处方药品回问诊，零售直接在挂单加药',()=>{
  assert.equal(heldAction('unknown','project'),heldAction('处方','project'));
  assert.match(heldAction('处方','drug'),/问诊/);
  assert.doesNotMatch(heldAction('零售','drug'),/问诊/);
});
test('R05 明确关闭同步与只看到选项有区别，退回的药不重复退',()=>{
  assert.equal(refundAction({}),undefined);
  assert.match(refundAction({medicine:'issued'})!,/是否提示/);
  assert.doesNotMatch(refundAction({medicine:'issued',simultaneous:false})!,/是否提示/);
  assert.match(refundAction({medicine:'returned'})!,/不用再退/);
});
test('R06 确认改价后根据收费进度推进，不跳过已发药状态',()=>{
  assert.equal(repriceAction({},undefined,false),undefined);
  assert.match(repriceAction({payment:'partial'},undefined,false)!,/只收剩余/);
  assert.match(repriceAction({payment:'paid',medicine:'pending'},'partial',false)!,/不用再退药/);
  assert.match(repriceAction({payment:'paid',medicine:'issued',simultaneous:true},'partial',false)!,/不用另退药/);
  assert.equal(repriceAction({payment:'refunded',medicine:'issued'},'paid',false),undefined);
});
test('R07 截图和已知已收费的短答共用发药前采码策略，已采不能再扫',()=>{
  assert.equal(pendingTraceAction('忘扫影响库存吗','已收费 待发药')?.intent,'stock');
  assert.equal(pendingTraceAction('没发药','没发药',true)?.intent,'collect');
  assert.equal(pendingTraceAction('补采','已收费 待发药 已采集'),undefined);
});
test('R01 进度工具只看本任务白名单，保留显式否定并拒绝传入其他会话',()=>{
  const snapshot=progressSnapshot({updatedAt:1,trace:{task:'sale',issued:false},billing:{task:'price',payment:'partial'},
    lastQuestion:'敏感原话',lastReply:'未确认指令'}, {at:1,facts:{},tried:[],suggested:['刷新页面']});
  const {tool,inspected}=progressTool(snapshot);
  assert.match(String(tool.execute({sessionId:'x'})),/error/);
  assert.equal(inspected(),false);
  const data=String(tool.execute({}));
  assert.doesNotMatch(data,/敏感原话|未确认指令/);
  assert.equal(JSON.parse(data).trace.issued,false);
  assert.equal(JSON.parse(data).billing.payment,'partial');
});

const feedback={slot:'preview',tried:['重启软件'],quote:'照您讲的弄了一轮',blocker:'无法打印'};
const inspect=(data:unknown)=>invoke({tool_calls:[call('inspect_progress',{})]},{content:JSON.stringify(data)});
test('R01 模型先查进度再选缺失条件，拒绝伪造动作、已知或已问的槽位',async()=>{
  const state={updatedAt:1,goal:'打印',actionGoal:'打印',docType:'小票',askedSlots:['errorText']};
  const prior:TaskBrief={at:1,facts:{},tried:[],suggested:['重启软件'],directSuggestion:true};
  const plan=(data:unknown,text='照您讲的弄了一轮，一张都没出')=>planFeedback({
    async generateReply(){return ''},callEvidenceTools:inspect(data)},text,state,prior,observeProgress(prior,state,text,2));
  const chosen=await plan(feedback);
  assert.equal(chosen.question?.slot,'preview');
  assert.deepEqual(chosen.patch?.tried,['重启软件']);
  for(const slot of ['docType','errorText','payment','其他']) assert.equal((await plan({...feedback,slot})).question,undefined);
  assert.deepEqual(await plan({...feedback,tried:['保存']}),{});
  assert.deepEqual(await plan({...feedback,quote:'没说过'}),{});
  assert.deepEqual(await plan(feedback,'还没照您讲的弄了一轮'),{});
  assert.deepEqual(await plan(feedback,'如果照您讲的弄了一轮呢'),{});
});

test('R01 演练草稿不提前写进度，确认发送才提交，换人隔离',async()=>{
  const config=loadConfig();
  config.ai.mode='llm';
  Object.assign(config.kb,{enabled:true,evidenceToolsEnabled:true});
  const store=new InMemorySessionStore();
  const bot=new ReplyOrchestrator({config,store,kbRetriever:kb,replyGenerator:{
    async generateReply(){return ''},callEvidenceTools:inspect(feedback),
  }});
  bot.recordExchange('s','小票打印不了','请先重启软件。',undefined,false,undefined,{speaker:'甲'});
  const userText='照您讲的弄了一轮，一张都没出';
  const d=await bot.decide({sessionId:'s',uid:'u',speaker:'甲',userText,deferState:true});
  assert.ok(d.action==='reply');
  assert.deepEqual(d.progressPatch?.tried,['重启软件']);
  assert.deepEqual(store.getTaskBrief('s')?.tried,[]);
  bot.recordExchange('s',userText,d.replyText,undefined,false,undefined,{speaker:'甲',progressPatch:d.progressPatch});
  assert.deepEqual(store.getTaskBrief('s')?.tried,['重启软件']);
  bot.recordExchange('s','新问题，库存在哪','库存信息。',undefined,false,undefined,{speaker:'乙'});
  assert.deepEqual(store.getTaskBrief('s')?.tried,[]);
});

test('R03 按条件操作的工具结果只提供依据，不直接当回复',async()=>{
  const hits=await ask(invoke({tool_calls:[call('read_reference',{id:'R03'})]},{content:'{"ids":["R03"]}'}));
  assert.equal(hits[0].item.id,'rule:R03');
  assert.equal(referenceDraft(hits,hits[0]),undefined);
});



import { directStockOperation } from '../src/ai/directStockOperation.js';
import { splitMultiQuestions } from '../src/ai/multiQuestion.js';
import { deliveryRules } from '../src/domain/confirmedRules.js';

test('R01 服务续费和有效期不拆成两项，药品有效期仍是独立业务',()=>{
  assert.equal(splitMultiQuestions('云诊续费在哪？怎么看有效期？').length,1);
  assert.equal(splitMultiQuestions('云诊续费在哪？另外想问药品有效期怎么改？').length,2);
});
test('R08 已销售和出库率都不能证明某笔上传成功，不能承诺历史单补传',()=>{
  const sale=directStockOperation('我的药提示追溯码已销售，怎么回事');
  assert.ok(sale && 'text' in sale && sale.text.includes('不能单独证明'));
  const rate=directStockOperation('码上放心出库率的问题');
  assert.ok(rate && 'text' in rate && rate.text.includes('已收费且已采码'));
  const next=directStockOperation('明天就都上传了吗',{updatedAt:1,workflowId:rate.id});
  assert.ok(next && 'text' in next && next.text.includes('不能保证'));
});
test('R19 查询没有入库的单据先核对库存变动防重，不直接引导发货单导入且排除草稿/未到货/部分入库',async()=>{
  const plain=directStockOperation('在哪里看没有入库的单据啊？');
  assert.ok(plain && 'text' in plain);
  assert.equal(plain.id,'未入库单据核对');
  assert.equal(plain.text,deliveryRules.check);
  assert.match(plain.text,/先别重复入库.*【库存信息】.*【变动记录】.*【待入库】.*【已手动入库】/);
  assert.doesNotMatch(plain.text,/发货单导入/);

  const withPlatform=directStockOperation('未入库单据在哪查',{updatedAt:1,visualTrail:[{page:'码上放心',at:1}]});
  assert.ok(withPlatform && 'text' in withPlatform);
  assert.equal(withPlatform.id,'未入库单据核对');
  assert.equal(withPlatform.text,deliveryRules.check);
  assert.doesNotMatch(withPlatform.text,/发货单导入/);

  // 边界排除：草稿、未到货、部分入库等不触发未入库单据直接核对改标分支
  for (const excluded of [
    '未入库的草稿单据在哪查',
    '未到货的未入库单据在哪看',
    '只入库了一部分，未入库单据在哪查',
    '部分入库的未入库发货单怎么看',
  ]) {
    const res=directStockOperation(excluded);
    assert.ok(!res || !('id' in res) || res.id!=='未入库单据核对',`「${excluded}」不应命中未入库单据核对`);
  }

  // evidenceAgent 可选中 R19 且 referenceDraft 返回 deliveryRules.check
  const hits=await ask(invoke({tool_calls:[call('read_reference',{id:'R19'})]},{content:'{"ids":["R19"]}'}));
  assert.equal(hits.length,1);
  assert.equal(hits[0].item.id,'rule:R19');
  assert.equal(referenceDraft(hits,hits[0]),deliveryRules.check);

  // 端到端 ReplyOrchestrator：走真实编排与 checkAnswer 校验返回 deliveryRules.check，不误转人工
  const config=loadConfig();
  config.ai.mode='llm';
  config.kb.enabled=true;
  const r19Title='完成收费之后，库存页面的库存总量没有变化是怎么回事？';
  const r19Kb=new KnowledgeBaseRetriever([{
    id:'stock-change',
    source:`光谱云诊标准常见回复库(图文版).docx > ${r19Title}`,
    isFaq:false,
    question:r19Title,
    content:`${r19Title}\n请在【库存信息】点药品名查看发药记录和【变动记录】，核对日期、批号与数量。`,
  }]);
  const bot=new ReplyOrchestrator({
    config,
    store:new InMemorySessionStore(),
    kbRetriever:r19Kb,
    replyGenerator:{async generateReply(){return '[NEED_HANDOFF]';}},
  });
  const decision=await bot.decide({
    sessionId:'r19-e2e-check',
    uid:'u-r19',
    userText:'在哪里看没有入库的单据啊？',
  });
  assert.equal(decision.action,'reply');
  if (decision.action==='reply') {
    assert.equal(decision.replyText,deliveryRules.check);
  }
});



import { diagnosticFollowUp } from '../src/ai/diagnosticFollowUp.js';
test('R01 库存列表后只问没说的入库字段，客户已给出单位则不再追问',()=>{
  const state={updatedAt:1,visualTrail:[{page:'库存信息',at:1}]};
  const next=(text:string)=>diagnosticFollowUp({state,previous:'你好',text});
  const ask=next('入库信息填错了，不知道怎么改');
  assert.ok(ask && 'slot' in ask && ask.slot==='receiptField');
  const known=next('入库信息单位填错了，怎么改');
  assert.ok(!known || !('slot' in known) || known.slot!=='receiptField');
});
test('R08 进货数量核对不进入单码上传核对',()=>{
  const result=directStockOperation('为什么显示追溯码在库两个已销售五个，进货八盒');
  assert.ok(!result || !('id' in result) || result.id!=='平台上传销售核对');
});

import { checkAnswer } from '../src/ai/answerCheck.js';
test('R14 只看到库存列表规格不能引导删档重建，禁止性提醒仍可保留',()=>{
  for(const phrase of ['删掉这个错误的档案重新建','删除旧档案','把这个档案直接删除']){
    assert.match(checkAnswer('库存的包装规格不对，需要'+phrase,[],[])??'',/重建/);
  }
  assert.doesNotMatch(checkAnswer('库存里的包装规格还需核对，先别删药品档案。',[],[])??'',/重建/);
});

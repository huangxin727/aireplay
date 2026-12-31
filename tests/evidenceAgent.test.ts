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

test('R59 R60 R61 手动入库、包装层级与签字人规则也能经云端查证工具读取',async()=>{
  for(const [id,pattern] of [['R59',/分店不显示/],['R60',/数量单位栏/],['R61',/当前患者/],['R05-unpaid',/未执行或已撤销/]] as const){
    const hits=await ask(invoke({tool_calls:[call('read_reference',{id})]},{content:JSON.stringify({ids:[id]})}));
    assert.equal(hits[0]?.item.id,'rule:'+id);
    assert.match(hits[0]!.item.content,pattern);
  }
});

test('R21 至 R27 条件性规则可通过工具查阅，不能把规则当本单状态直接发给客户', async()=>{
  // R25 是固定人工分流，不由模型决定。
  for (const id of ['R21','R22','R23','R24','R26','R27']) {
    const hits=await ask(invoke({tool_calls:[call('read_reference',{id})]},{content:JSON.stringify({ids:[id]})}));
    assert.equal(hits[0]?.item.id,'rule:'+id);
    assert.equal(referenceDraft(hits,hits[0]),undefined);
  }
});

test('R01 医保网络咨询不能要求发密钥，允许提醒保护凭据',()=>{
  for (const text of ['把医保对接文档和密钥信息发给我们','请提供医保秘钥','把密钥发到群里'])
    assert.match(checkAnswer(text,[],[],'怎么接医保专线')??'',/敏感信息/);
  for (const text of ['请不要发送医保密钥。','密钥不用发给我。','请在本机填写密钥。'])
    assert.doesNotMatch(checkAnswer(text,[],[])??'',/敏感信息/);
});

test('R01 查证选工具时带目录，最终选择只保留规则、当前问题和实查结果',async()=>{
  const messages=[{role:'system' as const,content:'不得猜测'},{role:'user' as const,content:'库存差异'}];
  const bodies:string[]=[];
  await runToolCallingLoop({model:'test',messages,toolCatalog:'R27 盘点目录',maxSteps:2,
    tools:[{name:'read_reference',description:'读',parameters:{},execute:()=> '实际清点数量'}],
    finalize:{instruction:'选择依据'},client:{chat:{completions:{async create(body){
      bodies.push(JSON.stringify(body.messages));
      return {choices:[{message:bodies.length===1 ?
        {tool_calls:[call('read_reference',{id:'R27'})]}:{content:'{"ids":["R27"]}'}}]} as never;
    }}}}});
  assert.equal(messages[0].content,'不得猜测');
  assert.match(bodies[0],/盘点目录/);
  assert.doesNotMatch(bodies[1],/盘点目录/);
  assert.match(bodies[1],/不得猜测.*库存差异.*read_reference.*实际清点数量.*选择依据/);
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

import { evidenceQuestions } from '../src/ai/taskAgent.js';
import { rankEvidence } from '../src/ai/evidenceAgent.js';
import { recentCustomerTurns } from '../src/ai/taskAgent.js';

test('R01 复核短句只补充最近两轮同一客户的脱敏原话，遇换人中止',()=>{
  const user=(content:string,speaker='甲')=>({role:'user' as const,speaker,content,timestamp:1});
  const history=[user('原话'),user('检验出不来'),{role:'assistant' as const,content:'发货单',timestamp:2},user('黄灯亮了')];
  assert.deepEqual(recentCustomerTurns(history,'甲'),['检验出不来','黄灯亮了']);
  assert.deepEqual(recentCustomerTurns(history,'乙'),[]);
  assert.deepEqual(recentCustomerTurns([...history,user('另一个问题','乙'),user('下一步')],'甲'),['下一步']);
  assert.doesNotMatch(recentCustomerTurns([user('手机号：13900001111')],'甲').join(),/13900001111/);
});

test('R01 查阅通用条目后可再查实际任务进度，最后一轮只允许选择',async()=>{
  const snapshot = progressSnapshot({updatedAt:1,terminal:'手机'}, {at:1,facts:{},tried:['刷新页面'],suggested:[]});
  const messages = [
    {tool_calls:[call('read_reference',{id:'R08'})]},
    {tool_calls:[call('inspect_progress',{})]},
    {content:'{"ids":["R08"]}'},
  ];
  const toolsEnabled:boolean[]=[];
  const hits = await findEvidence({kb, question:'在手机上，弄过了，怎么还看不到？', minScore:0, history:[],
    progress:snapshot,generator:{async generateReply(){throw Error('不应在查证时生成回复')},async callEvidenceTools(input){
      return runToolCallingLoop({...input,model:'test',finalize:{instruction:'选择依据'},maxSteps:3,maxCalls:3,
        client:{chat:{completions:{async create(body){
          toolsEnabled.push(Boolean(body.tools));
          return {choices:[{message:messages.shift()}]} as never;
        }}}}});
    }}});
  assert.deepEqual(toolsEnabled,[true,true,false]);
  assert.equal(hits[0]?.item.id,'rule:R08');
  assert.equal(referenceDraft(hits,hits[0]),undefined);
});

test('R01 图中已知、已问和明确无报错的条件不能让模型再次选择',()=>{
  const brief:TaskBrief={at:1,facts:{},tried:[],suggested:[],noError:true};
  const options=evidenceQuestions({updatedAt:1,askedSlots:['docType'],billing:{task:'price',payment:'partial'}},brief,
    {terminal:'手机',pageTitle:'零售收费',issueType:'user_operation',module:'收费',errorText:'',summary:'',reason:''});
  for(const key of ['terminal','page','docType','errorText','orderStatus'])assert.equal(options.has(key),false,key);
  assert.equal(evidenceQuestions({updatedAt:1,fromStaff:true},brief).size,0);
});

test('R01 只接受实际读取过的本轮追问选项，工具不能自拟话术或同时下达操作',async()=>{
  const state={updatedAt:1,terminal:'手机' as const};
  const progress:TaskBrief={at:1,facts:{},tried:[],suggested:[]};
  const questions=evidenceQuestions(state,progress);
  assert.ok(questions.has('page'));
  for(const [args,data,ok] of [
    [{},{ids:[],missing:'page'},true],
    [{},{ids:[],missing:'terminal'},false],
    [{sessionId:'another'},{ids:[],missing:'page'},false],
    [{},{ids:[],missing:'点击退费'},false],
    [{},{ids:['R04'],missing:'page'},false],
    [null,{ids:[],missing:'page'},false],
  ] as const) {
    const asked:string[]=[];
    const hits=await findEvidence({kb,question:'入口不见了',minScore:0.1,history:[],progress:progressSnapshot(state,progress),questions,
      onMissing:x=>asked.push(x.question),generator:{async generateReply(){return '';},callEvidenceTools:invoke(
        {tool_calls:[args?call('inspect_progress',args):call('read_reference',{id:'R04'})]}, {content:JSON.stringify(data)},
      )}});
    assert.deepEqual(hits,[]);
    assert.deepEqual(asked,ok?[questions.get('page')]:[]);
  }
});

test('R01 语义选择按工具选取的顺序保留，不混入泛匹配章节，不绕过终端冲突',()=>{
  const hit=(id:string,title:string,score:number)=>({item:{id,question:title,content:title,source:'手册',isFaq:false},score});
  const hits=[hit('a','收费退费',0.99),hit('b','原单操作',0.25),hit('c','电脑配置',1),hit('d','移动端步骤',0.4)];
  assert.deepEqual(rankEvidence('手机收费问题',hits,[hits[1],hits[3],hits[2]],4).map(h=>h.item.id),['b','d']);
  assert.equal(rankEvidence('收费退费',hits,[hits[1]],4)[0].item.id,'a');
});

test('R01 本轮可先查排障进度选一个缺失条件，下一轮不能再问相同条件',async()=>{
  const config=loadConfig();
  Object.assign(config.kb,{enabled:true,dir:'',evidenceToolsEnabled:true});
  config.ai.mode='llm';
  const bot=new ReplyOrchestrator({config,kbRetriever:kb,store:new InMemorySessionStore(),replyGenerator:{
    async generateReply(){return '[NEED_HANDOFF]';},callEvidenceTools:inspect({ids:[],missing:'page'})
  }});
  const sessionId='no-repeat',uid='u',userText='以前那个位置一点就能看，现在怎么也找不到入口了';
  const first=await bot.decide({sessionId,uid,userText,deferState:true});
  assert.equal(first.askedSlot,'page');
  bot.recordExchange(sessionId,userText,first.replyText,undefined,false,undefined,{clarification:true,askedSlot:first.askedSlot});
  const next=await bot.decide({sessionId,uid,userText:'就在问诊页面，之前的记录没有了',deferState:true});
  assert.notEqual(next.askedSlot,'page');
  assert.notEqual(next.replyText,first.replyText);
});

test('R25 续费与明确高风险操作优先分流，工具不参与放行',async()=>{
  const config=loadConfig();
  config.ai.mode='llm';
  Object.assign(config.kb,{enabled:true,dir:'',evidenceToolsEnabled:true});
  let calls=0;
  const bot=new ReplyOrchestrator({config,kbRetriever:kb,store:new InMemorySessionStore(),replyGenerator:{
    async generateReply(){return '';},async callEvidenceTools(){calls++; return undefined;}
  }});
  for(const [i,userText] of ['软件续费在哪','已销售出库漏扫追溯码，能把码删掉吗','药物一起吃有配伍禁忌吗'].entries()) {
    const d=await bot.decide({sessionId:'risk'+i,uid:'u',userText,deferState:true});
    assert.equal(d.action,'handoff',userText);
  }
  assert.equal(calls,0);
});

test('R12 监管对接需要客户明确点名，不能从已入驻或上一条草稿误选',async()=>{
  for (const [text,role,ok] of [
    ['入驻了','assistant',false],['入驻了','user',true],['这个药监局要如何对接','assistant',true],
  ] as const) {
    const hits=await findEvidence({kb,question:text,minScore:0.1,history:[{role,content:'码上放心怎么对接药监局？',timestamp:1}],
      generator:{async generateReply(){return ''},callEvidenceTools:invoke(
        {tool_calls:[call('read_reference',{id:'R12'})]},{content:'{"ids":["R12"]}'},
      )}});
    assert.equal(hits.length,ok?1:0);
  }
});

test('R01 未核实字段含义和强制采集条件时不引导绕过检查',()=>{
  assert.match(checkAnswer('把周转天数改成90天',[],[],'效期提前三个月提醒') ?? '',/周转天数/);
  assert.match(checkAnswer('取消强制拦截就能结账',[],[],'点确定没反应') ?? '',/拦截/);
  assert.doesNotMatch(checkAnswer('先别取消强制拦截。',[],[]) ?? '',/拦截/);
});

test('R01 客户表示稍等时保留进度，不追问、不触发检索',async()=>{
  const store=new InMemorySessionStore(),config=loadConfig();
  Object.assign(config.kb,{enabled:true,dir:'',evidenceToolsEnabled:true});
  config.ai.mode='llm';
  let calls=0;
  const bot=new ReplyOrchestrator({config,store,kbRetriever:kb,replyGenerator:{
    async generateReply(){return '';},async callEvidenceTools(){calls++;return undefined}
  }});
  bot.recordExchange('later','之前的记录在哪看','在问诊页面查看历史处方。');
  const d=await bot.decide({sessionId:'later',uid:'u',userText:'OK 等一下哈',deferState:true});
  assert.equal(d.action,'silent');
  assert.equal(d.resolved,false);
  assert.equal(calls,0);
});

import {generateAndVerifyReply, type DomainSharedContext, type ClarifyHelpers} from '../src/ai/domainFastPaths.js';
import {customerGoalConflict, invalidCitation, unsupportedReply, reviewResponse} from '../src/ai/answerCheck.js';
import {screenshotGoal} from '../src/ai/taskAgent.js';

test('R01 连续图片找到同一发言人的问题，不能引用旧图状态、客服建议或其他发言人',()=>{
  const user=(content:string,speaker='甲',timestamp=Date.now())=>({role:'user' as const,content,speaker,timestamp});
  const goal='之前的检验报告怎么打印？';
  const history=[user(goal),{role:'assistant' as const,content:'请去发货单查看',timestamp:Date.now()},user(''),user('')];
  assert.equal(screenshotGoal(history,'甲'),goal);
  assert.equal(screenshotGoal(history,'乙'),undefined);
  assert.equal(screenshotGoal([...history,user('其他内容','乙'),user('')],'甲'),undefined);
  assert.equal(screenshotGoal([user(goal,'甲',1)],'甲'),undefined);
  assert.equal(screenshotGoal([...history,user('收费小票怎么打？')],'甲'),'收费小票怎么打？');
});

test('R01 联合 R16、R28 只拦截明确跨业务或用错指标的回答',()=>{
  assert.ok(customerGoalConflict('以前黄灯都不亮',['血常规的结果出不来'],'这笔发货单还没有完成入库。'));
  assert.ok(customerGoalConflict('多台电脑怎么连接',['打印收费小票'],'进入【挂号预约】点击打印。'));
  assert.ok(customerGoalConflict('不是，是97那个',['本企业出库自验证率'],'入库自验证率只有6.24%。'));
  assert.equal(customerGoalConflict('挂号小票怎么打',['打印收费小票'],'进入【挂号预约】点击打印。'),undefined);
  assert.equal(customerGoalConflict('另外问一下发货单入库',['检验结果'],'采购入库'),undefined);
});

async function replayReview(question:string,answers:string[],reviews:string[],prior?:string,inline=false) {
  const config=loadConfig(); config.ai.mode='llm';config.ai.inlineVerify=inline;
  const sources=['在问诊中查看历史处方。'];
  const logs:{answer:string;retry?:boolean}[]=[];
  const generator:ReplyGenerator={
    async generateReply(){return answers.shift() ?? '[NEED_HANDOFF]';},
    async generateVerifiedReply(){return {replyText:answers.shift()!,verifiedSource:0};},
    async verifyReply(input){
      logs.push({answer:input.answer,retry:input.retryCitation});
      return reviewResponse(reviews.shift() ?? '{"ok":false}',input.sources);
    }
  };
  const ctx={config,replyGenerator:generator,userText:question,inputUserText:question,
    history:prior ? [{role:'user',content:prior,timestamp:Date.now()}] : [],
    sessionId:'offline',pendingList:[],getActiveCollectFlowPresent:()=>false,getCurrentMatchedIncidents:()=>[],
    getActiveDiagnosis:()=>({updatedAt:1}),getCurrentProgress:()=>({at:1,facts:{},suggested:[],tried:[]}),
    handoff:(reason:string)=>({action:'handoff',reason})} as unknown as DomainSharedContext;
  const reject=async(reason:string)=>({action:'handoff' as const,reason,replyText:'交给同事核实',hits:[]});
  const result=await generateAndVerifyReply(ctx,{askScreenshotOrHandoff:reject} as ClarifyHelpers,{
    uid:'offline',hits:[{item:{id:'history',source:'手册',isFaq:false,content:sources[0]},score:1}],
    sources,knowledgeContext:sources[0],cachedRecentImages:[],constraints:[],reviewIds:[],workflowRulesCount:0,reject,
  });
  return {result,logs};
}
const goodCitation='{"ok":true,"source":1,"quote":"查看历史处方"}';
const badCitation='{"ok":true,"source":1,"quote":"不存在的引文"}';

test('R01 复核引文不合法时仅允许一次重新核验，不能默认放行',async()=>{
  const answer='在问诊中查看历史处方。';
  const ok=await replayReview('之前开的方子哪里找',[answer],[badCitation,goodCitation]);
  assert.equal(ok.result.replyText,answer);
  assert.deepEqual(ok.logs.map(r=>r.retry),[undefined,true]);
  const fails=await replayReview('之前开的方子哪里找',[answer],[badCitation,badCitation,goodCitation]);
  assert.equal(fails.result.decision?.reason,invalidCitation);
  assert.equal(fails.logs.length,2);
});

test('R01 依据不足时仅对改写过的低风险答复复核，拒绝重复答案或新增高风险动作',async()=>{
  const first='在问诊中查看历史处方，还能打印。',short='在问诊中查看历史处方。';
  const {result,logs}=await replayReview('以前的方子在哪看',[first,short],['{"ok":false}',goodCitation]);
  assert.equal(result.replyText,short);
  assert.deepEqual(logs.map(r=>r.answer),[first,short]);
  for(const bad of [first,'直接删除','[NEED_HANDOFF]']){
    const x=await replayReview('以前的方子在哪看',[first,bad],['{"ok":false}',goodCitation]);
    assert.equal(x.result.decision?.reason,unsupportedReply);
    assert.equal(x.logs.length,1);
  }
});

test('R01 复核拒绝后不重试高风险问题或沿用高风险前文，内联引文不豁免串题',async()=>{
  for(const [current,prior] of [['需要退药吗',''],['下一步','如何删除记录']]){
    const x=await replayReview(current,['在问诊中查看历史处方。'],[badCitation,goodCitation],prior);
    assert.equal(x.result.decision?.reason,invalidCitation);
    assert.equal(x.logs.length,1);
  }
  const x=await replayReview('黄灯亮了',['发货单还没有完成入库。','这笔发货单待入库。'],[goodCitation],'血常规检验没有结果',true);
  assert.equal(x.result.decision?.action,'handoff');
  assert.equal(x.result.replyText,undefined);
});

test('R01 跨业务续问即使带有引文也重新核对目标，不直接采纳或直接拒绝',async()=>{
  const answer='在问诊中查看历史处方。';
  const x=await replayReview('这个怎么弄',[answer],[goodCitation],'打印小票',true);
  assert.equal(x.logs.length,1);
  assert.equal(x.result.replyText,answer);
  const denied=await replayReview('这个怎么弄',[answer],['{"ok":false}'],'打印小票',true);
  assert.equal(denied.result.decision?.action,'handoff');
  const same=await replayReview('这个怎么弄',[answer],[],'问诊页面',true);
  assert.equal(same.logs.length,0);
});

test('R01 长步骤更换问候语仍能识别重复，允许相同菜单下的新一步', async () => {
  const {repeatsInstructions} = await import('../src/ai/domainFastPaths.js');
  const steps = '请看一下电脑端【管理】里的【诊所设置】，先看看是否已经绑定了设备，再看当前账号是否和设备端一致。如果两边一致，再回到原来的检验页面看一下检验报告的状态。';
  assert.equal(repeatsInstructions('您好，'+steps, '明白了。'+steps), true);
  assert.equal(repeatsInstructions('进入【管理】再到【诊所设置】查看【POCT设置】。'+steps,
    '先点【管理】左侧的【诊所设置】然后看一下【POCT设置】。已经绑定的话请再核对一下手机号是否一致，您看上面显示已经绑定了吗？'), true);
  assert.equal(repeatsInstructions(steps, '在【诊所设置】里看一下绑定状态。'), false);
  const path = '【管理】→【诊所设置】→【POCT设置】';
  assert.equal(repeatsInstructions(path + steps, path + steps + '【问诊】→【检验】' + steps), true);
});

test('R01 库存信息不能从药房进入，不能依药品标识码提示自行拼码',()=>{
  assert.ok(customerGoalConflict('这款药未对码',[],'点击顶部菜单【药房】，进入左侧【库存信息】。'));
  assert.equal(customerGoalConflict('怎么核实库存',[],'进入【库存】→【库存信息】。'),undefined);
  assert.ok(customerGoalConflict('输标识码还是序列号？',[], '标识码和序列号拼起来就可以了。'));
});

test('R01 缺少对象时不能用未对码推断缺失的字段',()=>{
  assert.ok(customerGoalConflict('新录药品显示未对码',[], '补填追溯码标识码前7位。'));
  assert.ok(customerGoalConflict('新录药品显示未对码',[], '进入医保对码。'));
});

test('R01 询问库存货位不能建议修改药名',()=>{
  assert.ok(customerGoalConflict('库存资料里没有货位这一栏',[], '可以在建档时把货位信息直接填在药品名称或备注里做个区分。'));
  assert.ok(customerGoalConflict('怎么填',['没有货位'], '在药名后面加上货位。'));
  assert.equal(customerGoalConflict('库存没有货位',[], '先按药品名称搜索。'),undefined);
});

test('R01 工具并发查同一问题只检索一次，拒绝无关资料与检索故障分开记录',async()=>{
  let count=0;
  const inputs:string[]=[];
  const results:string[]=[];
  for (const content of ['{"ids":[]}', 'invalid']) {
    await findEvidence({history:[],minScore:0.1,question:'历史处方怎么查',
      kb:{async searchAsync(){count++;return kb.search('查询历史处方',3,0.1);}},
      generator:{async generateReply(){return ''},async callEvidenceTools(request){
        const search=request.tools.find(t=>t.name==='search_knowledge')!;
        inputs.push(...await Promise.all([search.execute({query:'查询历史处方'}),search.execute({query:'查询历史处方'})]));
        return invoke({tool_calls:[call('search_knowledge',{query:'查询历史处方'})]},{content})!(request);
      }}},trace=>results.push(trace.searchedWithoutMatch?'rejected':trace.outcome));
  }
  assert.equal(count,2);
  assert.equal(inputs[0],inputs[1]);
  assert.deepEqual(results,['rejected','error']);
});

test('R01 查证首轮读取进度与候选资料不匹配时保留第二轮换读机会，且包含 R57/R58 目录', async () => {
  const snapshot = progressSnapshot({ updatedAt: 1, terminal: '电脑' }, { at: 1, facts: {}, tried: [], suggested: [] });
  const responses = [
    { tool_calls: [call('inspect_progress', {}), call('read_reference', { id: 'D0' })] },
    { tool_calls: [call('read_reference', { id: 'R57' }), call('read_reference', { id: 'R58' })] },
    { content: '{"ids":["R57"]}' },
  ];
  const toolsEnabled: boolean[] = [];
  const hits = await findEvidence({
    kb,
    question: '为什么发药后变动记录一般没有流水',
    minScore: 0,
    history: [],
    progress: snapshot,
    initial: [{ item: { id: 'doc0', source: '手册', isFaq: false, question: '历史处方查询', content: '在问诊中查看历史处方。' }, score: 0.5 }],
    generator: {
      async generateReply() {
        return '';
      },
      async callEvidenceTools(input) {
        return runToolCallingLoop({
          ...input,
          model: 'test',
          maxSteps: 3,
          maxCalls: 4,
          nonQuotaTools: ['inspect_progress'],
          finalize: { instruction: '选择依据' },
          client: {
            chat: {
              completions: {
                async create(body) {
                  toolsEnabled.push(Boolean(body.tools));
                  return { choices: [{ message: responses.shift() }] } as never;
                },
              },
            },
          },
        });
      },
    },
  });
  assert.deepEqual(toolsEnabled, [true, true, false]);
  assert.equal(hits[0]?.item.id, 'rule:R57');
  assert.match(hits[0]?.item.content ?? '', /自备药/);
});

test('R01 目录路由降级回退也能直接命中已确认规则与产品能力是非边界表', async () => {
  const config = loadConfig();
  Object.assign(config.kb, { enabled: true, dir: '', catalogRoutingEnabled: true, evidenceToolsEnabled: true });
  config.ai.mode = 'llm';
  let receivedCatalog = '';
  let receivedContext = '';
  const bot = new ReplyOrchestrator({
    config,
    kbRetriever: kb,
    store: new InMemorySessionStore(),
    lookupTools: [
      {
        id: 'product_capability_boundaries',
        description: '光谱云诊产品能力是非边界表',
        references: [
          {
            source: '光谱云诊产品能力是非边界表',
            title: '未收费处方无法修改原因',
            content: '未收费的处方如包含已执行的治疗或检验项目，系统会锁定处方修改，需先撤销执行记录后再修改。',
          },
        ],
        matches: () => false,
        async lookup() {
          return undefined;
        },
      },
    ],
    replyGenerator: {
      async callEvidenceTools() {
        return undefined;
      },
      async routeKnowledgeCatalog({ catalogText }) {
        receivedCatalog = catalogText;
        return ['table:product_capability_boundaries:未收费处方无法修改原因', 'rule:R05'];
      },
      async generateReply({ knowledgeContext }) {
        receivedContext = knowledgeContext ?? '';
        return '未收费的处方如果包含已执行的项目，需要先到【执行】撤销执行记录后再修改。';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  const d = await bot.decide({ sessionId: 'b22-fallback', uid: 'u', userText: '还没收钱的这张单子为啥还是点不动编辑呢' });
  assert.match(receivedCatalog, /\[table:product_capability_boundaries:未收费处方无法修改原因\]/);
  assert.match(receivedCatalog, /\[rule:R57\]/);
  assert.match(receivedContext, /未收费的处方如包含已执行的治疗或检验项目/);
  assert.equal(d.action, 'reply');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/env.js';
import { FileBackedSessionStore, InMemorySessionStore } from '../src/store/memoryStore.js';
import { customerFacts, taskSummary } from '../src/ai/conversation.js';
import { extractDiagnosisPatch, parseSearchPlan } from '../src/ai/clinicIntent.js';
import {
  hasSlot,
  isSearchPlanMissingSuppressed,
  planNextQuestion,
} from '../src/ai/questionPlanner.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { HANDOFF_MARKER } from '../src/ai/llm.js';
import {briefText,canResume,needsDifferentQuestion,observeProgress,stuckFollowUp} from '../src/ai/taskProgress.js';
import {RpaRuntimeController} from '../src/rpa/runtimeState.js';

function createConfig() {
  const config = loadConfig();
  config.ai.mode = 'llm';
  config.ai.apiKey = 'test-only';
  config.ai.baseUrl = 'http://127.0.0.1:1/v1';
  config.ai.inlineVerify = false;
  config.kb.enabled = true;
  config.kb.strictMode = true;
  config.kb.vectorEnabled = false;
  config.kb.dir = './nonexistent-ci-kb';
  config.vision.enabled = true;
  return config;
}

function progressBot(store=new InMemorySessionStore()){
  const config=createConfig();
  config.session.maxHistoryMessages=4;
  config.console.stateFile=config.console.metricsFile=config.console.dbFile='';
  const bot=new ReplyOrchestrator({store,config,
    kbRetriever:new KnowledgeBaseRetriever([{id:'test',source:'离线测试',isFaq:false,content:'小票打印与采购入库'}]),
    replyGenerator:{async generateReply(){return HANDOFF_MARKER}},
  });
  const ask=(userText:string,sessionId='s')=>bot.decide({sessionId,uid:'u',userText,deferState:true});
  return {store,bot,config,ask};
}

test('长会话跳过已尝试步骤，打印预览和报错各问一次，未发送草稿不写入记忆',async()=>{
  const {bot,store,ask}=progressBot();
  bot.recordExchange('s','电脑上打印不了小票','请先重启软件试试。');
  const original=store.getTaskBrief('s')!;
  assert.deepEqual(original.suggested,['重启软件']);
  assert.deepEqual(original.tried,[]);
  const question='我按你说的试了，还是不行';
  const first=await ask(question);
  assert.equal(first.action,'reply');
  assert.match(first.replyText,/试过重启软件.*打印预览/);
  assert.doesNotMatch(first.replyText,/什么单据|手机还是电脑/);
  assert.deepEqual(store.getTaskBrief('s'),original);
  assert.deepEqual((await ask(question)),first);
  bot.recordExchange('s',question,first.replyText,undefined,false,undefined,{clarification:true,askedSlot:first.askedSlot});
  const second=await ask('能看到打印预览，还是打印不了');
  assert.equal(second.action,'reply');
  assert.match(second.replyText,/报错/);
  assert.doesNotMatch(second.replyText,/能看到打印预览吗/);
  bot.recordExchange('s','能看到打印预览，还是打印不了',second.replyText,undefined,false,undefined,{clarification:true,askedSlot:second.askedSlot});
  assert.equal(store.getHistory('s').length,4);
  const last=await ask('没有报错，还是不行');
  assert.equal(last.action,'handoff');
  assert.match(last.handoffSummary!,/客户已尝试：重启软件/);
  assert.match(last.handoffSummary!,/当前卡点：无法打印/);
  assert.match(last.handoffSummary!,/无报错提示/);
  assert.doesNotMatch(last.handoffSummary!,/未确认执行.*重启软件/);
  assert.equal(store.isHumanTakeover('s'),false);
});

test('建议、否定、假设、多步歧义和真正执行分开，纠正后清理旧卡点',()=>{
  const {bot,store}=progressBot();
  bot.recordExchange('s','登录不了','请先清理缓存，再重新登录');
  for(const text of ['好的','我还没清理缓存','如果我重新登录了呢','试过了，没用','不敢点','我需要重启软件吗']){
    assert.deepEqual(observeProgress(store.getTaskBrief('s'),{updatedAt:1},text,2).tried,[],text);
  }
  bot.recordExchange('s','我清理过缓存了，也重新登录了，还是不行','我帮您核实');
  const progress=store.getTaskBrief('s')!;
  assert.deepEqual(progress.tried,['清理缓存','重新登录']);
  assert.deepEqual(progress.suggested,[]);
  assert.equal(needsDifferentQuestion('请先重新登录试试。',false,{updatedAt:1},progress),true);
  assert.equal(needsDifferentQuestion('请勿重复登录。',false,{updatedAt:1},progress),false);
  assert.equal(needsDifferentQuestion('请勿重新登录。',false,{updatedAt:1},progress),false);
  assert.equal(stuckFollowUp('还是不行，麻烦再发一次视频',progress),false);
  assert.equal(needsDifferentQuestion('方便说下用的手机端还是电脑端吗？',true,{terminal:'电脑',updatedAt:1},progress),true);
  bot.recordExchange('i','我打开原单了，没有修改按钮','请核对一下页面。');
  assert.equal(store.getTaskBrief('i')!.blocker,'未找到修改入口');
  bot.recordExchange('i','现在看到修改按钮了','收到');
  assert.equal(store.getTaskBrief('i')!.blocker,undefined);
  bot.recordExchange('manual','打印不了','请先刷新页面。');
  bot.recordExchange('manual','我看一下','麻烦告诉我打印机的品牌和型号。',undefined,false,undefined,{clarification:true});
  bot.recordExchange('manual','试了没用','我帮您核实。');
  assert.deepEqual(store.getTaskBrief('manual')!.tried,[]);
});

test('超过短期窗口重启后只恢复受控摘要，原单续问跳过已确认步骤，换题和跨会话隔离',async t=>{
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'brief-restart-'));
  t.after(()=>fs.rm(folder,{recursive:true,force:true}));
  const file=path.join(folder,'sessions.json');
  const disk=new FileBackedSessionStore(file);
  const first=progressBot(disk);
  first.bot.recordExchange('s','电脑采购入库单有效期录错了，虚构姓名甲 12345678901','请打开原单，点击修改并保存',undefined,false,undefined,{workflowIds:['采购入库纠错']});
  first.bot.recordExchange('s','打开原单了，看不到修改按钮','请问是管理员还是店员？',undefined,false,undefined,{clarification:true});
  disk.shiftSessionTimestampsForTest('s',-65*60_000);
  disk.flushNow();
  assert.doesNotMatch(await fs.readFile(file,'utf8'),/虚构姓名甲|12345678901|请问是管理员|看不到修改按钮/);
  const reopened=new FileBackedSessionStore(file);
  const {bot,store,ask}=progressBot(reopened);
  assert.equal(store.getHistory('s').length,0);
  assert.equal(store.getDiagnosisState('s'),undefined);
  assert.equal(store.getTaskBrief('other'),undefined);
  assert.equal(canResume(store.getTaskBrief('s'),'还是打印不了小票',Date.now()),false);
  assert.equal(canResume(store.getTaskBrief('s'),'新到货如何入库',Date.now()),false);
  const q='刚才那张单还是找不到修改按钮';
  const d=await ask(q);
  assert.equal(d.action,'reply');
  assert.match(d.replyText,/单据当前显示什么状态/);
  assert.doesNotMatch(d.replyText,/打开的是|管理员还是店员/);
  bot.recordExchange('s',q,d.replyText,undefined,false,undefined,{clarification:true,askedSlot:d.askedSlot});
  assert.match(briefText(store.getTaskBrief('s')!),/有效期/);
  const risk=await ask('还是不行，帮我转人工');
  assert.equal(risk.action,'handoff');
  assert.match(risk.reason,/转人工/);
  bot.recordExchange('s','换个问题，打印机怎么连接','请问是什么型号？');
  assert.doesNotMatch(briefText(store.getTaskBrief('s')!),/原单|有效期|修改入口/);
  store.shiftSessionTimestampsForTest('s',-24*60*60_000);
  assert.equal(store.getTaskBrief('s'),undefined);
  reopened.flushNow();
});

test('模型问法变化也拦截已知终端，检索只拿到本任务的摘要',async()=>{
  const {store,config}=progressBot();
  let context='';
  const bot=new ReplyOrchestrator({config,store,
    kbRetriever:new KnowledgeBaseRetriever([{id:'report',source:'测试',isFaq:false,content:'进入统计页面查看营业额统计报表明细。'}]),
    replyGenerator:{
      async planSearch(input){
        context=input.task??'';
        return {queries:[],question:'麻烦确认下，是电脑端还是手机端？'};
      },
      async generateReply(){return HANDOFF_MARKER}
    },
  });
  bot.recordExchange('s','电脑营业额报表导出失败','请先刷新页面');
  bot.recordExchange('s','已经刷新了，提示失败','我帮您确认一下。');
  const d=await bot.decide({sessionId:'s',uid:'u',userText:'那我还是想确认一下，营业额统计报表要怎么导出明细表啊，一直找不到对应入口',deferState:true});
  assert.match(context,/已尝试：刷新页面/);
  assert.equal(d.action,'reply');
  assert.doesNotMatch(d.replyText,/电脑端还是手机端/);
  assert.match(d.replyText,/提示/);
});

test('控制台只展示已提交的会话摘要，人工接管和归档后不能再恢复',()=>{
  const {store,config,bot}=progressBot();
  const runtime=new RpaRuntimeController(config,store);
  try{
    for(const id of ['a','b']){
      bot.recordExchange(id,'重新登录了，还是不行','请问页面有什么提示？',undefined,false,undefined,{clarification:true});
      runtime.recordReply(id,id,'重新登录了，还是不行','请问页面有什么提示？','clarify');
    }
    assert.match(runtime.querySessions({}).items[0].taskBrief!,/已尝试：重新登录/);
    runtime.markSessionResolved('a');
    runtime.setSessionTakeover('b',true);
    assert.equal(store.getTaskBrief('a'),undefined);
    assert.equal(store.getTaskBrief('b'),undefined);
    assert.ok(runtime.getSnapshot().sessions.every(s=>!s.taskBrief));
  }finally{runtime.closeArchive()}
});

test('诊断槽位扩充、无后缀角色/型号/页面抽取与 FileBackedSessionStore 安全持久化', async (t) => {
  // 1. 无后缀角色、单据类型、业务状态、连接方式、打印机型号抽取
  assert.equal(customerFacts('我是店员，已经打开原单了').account, '店员');
  assert.equal(customerFacts('当前是管理员').account, '管理员');
  assert.equal(customerFacts('我要打印小票，机型是DL-720C，用的是蓝牙连接').docType, '小票');
  assert.equal(customerFacts('我要打印小票，机型是DL-720C，用的是蓝牙连接').printerModel, 'DL-720C');
  assert.equal(customerFacts('我要打印小票，机型是DL-720C，用的是蓝牙连接').connectionType, '蓝牙');
  assert.equal(customerFacts('打印机需要用蓝牙吗？').connectionType, undefined);
  assert.equal(customerFacts('显示已退费，药房已经退药').billStatus, '已退费');
  assert.equal(customerFacts('还没收费呢').billStatus, '未收费');

  // 2. 受控白名单 page 与脱敏 errorText 抽取
  const p1 = extractDiagnosisPatch('我在零售收费页面，报错：“缺少药品追溯码”');
  assert.equal(p1.page, '零售收费');
  assert.equal(p1.errorText, '缺少药品追溯码');
  const pPii = extractDiagnosisPatch('报错：“手机号13800138000校验失败”');
  assert.equal(pPii.errorText, undefined);

  // 3. parseSearchPlan 保留 missing 字段
  const sp = parseSearchPlan('{"action":"ask","missing":"terminal"}');
  assert.equal(sp?.missing, 'terminal');
  assert.match(sp?.question ?? '', /电脑客户端|手机/);

  // 4. taskSummary 含新槽位
  const summary = taskSummary({
    terminal: '电脑',
    account: '店员',
    docType: '小票',
    billStatus: '已退费',
    connectionType: '蓝牙',
    printerModel: 'DL-720C',
    updatedAt: Date.now(),
  });
  assert.match(summary, /单据类型：小票/);
  assert.match(summary, /业务状态：已退费/);
  assert.match(summary, /连接方式：蓝牙/);
  assert.match(summary, /打印机型号：DL-720C/);

  // 5. FileBackedSessionStore v2 持久化仅保存受控枚举/白名单槽位名，绝不落盘隐私原话
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gp-slot-store-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json');
  const now = Date.now();
  const s1 = new FileBackedSessionStore(file);
  s1.mergeDiagnosisState(
    'sess-1',
    {
      terminal: '电脑',
      docType: '小票',
      actionGoal: '打印',
      billStatus: '已收费',
      connectionType: '蓝牙',
      printerModel: 'DL-720C',
      askedSlots: ['printerModel', 'invalid_raw_text_13800138000' as unknown as string],
      errorText: '敏感错误不落盘',
    },
    now,
  );
  s1.appendHistory('sess-1', { role: 'user', content: '小票打不出来', timestamp: now - 1000 }, 24);
  s1.appendHistory('sess-1', { role: 'assistant', content: '请核对型号', timestamp: now }, 24);
  s1.flushNow();

  const persistedRaw = await fs.readFile(file, 'utf8');
  assert.doesNotMatch(persistedRaw, /invalid_raw_text_13800138000/);
  assert.doesNotMatch(persistedRaw, /敏感错误不落盘/);

  const s2 = new FileBackedSessionStore(file);
  const restored = s2.getDiagnosisState('sess-1', now + 1000);
  assert.equal(restored?.docType, '小票');
  assert.equal(restored?.actionGoal, '打印');
  assert.equal(restored?.billStatus, '已收费');
  assert.equal(restored?.connectionType, '蓝牙');
  assert.equal(restored?.printerModel, 'DL-720C');
  assert.deepEqual(restored?.askedSlots, ['printerModel']);
});

test('防重复追问场景①：首轮已确认电脑端，次轮问出库扫追溯码不再重复追问终端', async () => {
  const config = createConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-retail-scan',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？',
      isFaq: false,
      question: '如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？',
      content: '如何在零售收费页面扫追溯码出库？追溯码标识码有什么作用？\n维护好标识码后，在零售收费页面扫描追溯码即可出库。',
    },
  ]);

  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    replyGenerator: {
      async generateReply() {
        return '老师您好，维护好标识码后，直接在零售收费页面扫描追溯码出库就可以啦~';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  // 首轮已明确电脑端
  bot.recordExchange('s-term', '我用的是电脑端，入库时已经采好追溯码了', '好的，收到。');
  const d2 = await bot.decide({
    sessionId: 's-term',
    uid: 'u1',
    userText: '那出库扫追溯码怎么操作',
  });
  assert.equal(d2.action, 'reply');
  assert.notEqual(d2.source, 'clarify', '不应重复追问手机端还是电脑端');
  assert.match(d2.replyText, /零售收费/);
});

test('防重复追问场景②：截图识别 page/terminal/errorText 后，续问不再追问已知槽位也不重复索图', async () => {
  const config = createConfig();
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-dummy',
      source: '光谱云诊标准常见回复库(图文版).docx > 其他说明',
      isFaq: false,
      question: '其他说明',
      content: '其他说明内容。',
    },
  ]);

  // 写入上一轮视觉证据（page/terminal/errorText 均已识别）
  store.mergeDiagnosisState('s-vis', {
    module: '医保与追溯码',
    visualTrail: [
      {
        turn: 1,
        page: '零售收费',
        module: '医保与追溯码',
        terminal: '电脑',
        errorText: '缺少药品追溯码',
        visibleActions: ['扫码', '收费'],
        issueType: 'user_operation',
        at: Date.now(),
      },
    ],
  });
  store.appendHistory('s-vis', { role: 'user', content: '看图', hadImage: true, timestamp: Date.now() - 2000 }, 24);
  store.appendHistory('s-vis', { role: 'assistant', content: '请问是否已扫码？', timestamp: Date.now() - 1000 }, 24);

  const diag = store.getDiagnosisState('s-vis')!;
  assert.equal(hasSlot(diag, 'page'), true);
  assert.equal(hasSlot(diag, 'terminal'), true);
  assert.equal(hasSlot(diag, 'errorText'), true);
  assert.equal(hasSlot(diag, 'screenshot'), true);

  // 规划器拦截对 page/terminal/errorText 的重复追问
  assert.equal(
    planNextQuestion('那下一步怎么办', diag, '请问您是在哪个页面操作的呀？').action,
    'skip',
  );
  assert.equal(
    planNextQuestion('那下一步怎么办', diag, '您是在手机端还是电脑端操作出库扫码？').action,
    'skip',
  );

  // 严格模式下未强命中时，因为已有可复用视觉记录，askScreenshotOrHandoff 不得重复索图，直接转人工
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    visionAnalyzer: {
      async analyze() {
        throw new Error('纯文字不应调视觉');
      },
    },
    replyGenerator: {
      async generateReply() {
        return HANDOFF_MARKER;
      },
    },
  });
  const d = await bot.decide({
    sessionId: 's-vis',
    uid: 'u2',
    userText: '还是报错提示点不了',
  });
  assert.equal(d.action, 'handoff');

  // 无视觉记录但 askedSlots 已记录过 screenshot 时，也不得重复索图
  const s2 = new InMemorySessionStore();
  s2.mergeDiagnosisState('s-shot', { askedSlots: ['screenshot'] });
  const bot2 = new ReplyOrchestrator({
    config,
    store: s2,
    kbRetriever: kb,
    visionAnalyzer: {
      async analyze() {
        throw new Error('不应调视觉');
      },
    },
    replyGenerator: {
      async generateReply() {
        return HANDOFF_MARKER;
      },
    },
  });
  const dShot = await bot2.decide({
    sessionId: 's-shot',
    uid: 'u2b',
    userText: '页面报错提示找不到按钮怎么办',
  });
  assert.equal(dShot.action, 'handoff');
});

test('防重复追问场景③与④：采购入库已开原单+店员只问状态；蓝牙打印机已说安卓手机仅问型号', () => {
  // 场景③：已打开采购入库单 + 我是店员 + 无修改按钮 -> 承接已确认事实，只问单据状态
  const editState = {
    workflowId: '采购入库纠错',
    orderOpened: true,
    account: '店员' as const,
    editButton: '未显示' as const,
    updatedAt: Date.now(),
  };
  const plannedEdit = planNextQuestion(
    '我已经打开了采购入库单，我是店员，右侧没有修改按钮',
    editState,
    '老师您好，麻烦看下您现在打开的是对应的采购入库单吗？请告诉我单据显示的状态。',
  );
  assert.equal(plannedEdit.action, 'ask');
  if (plannedEdit.action === 'ask') {
    assert.equal(plannedEdit.slot, 'orderStatus');
    assert.match(plannedEdit.question, /已打开原单/);
    assert.match(plannedEdit.question, /店员账号/);
    assert.match(plannedEdit.question, /状态/);
    assert.doesNotMatch(plannedEdit.question, /打开的是对应的采购入库单/);
  }

  // 场景④：蓝牙打印机已说安卓手机 -> 跳过终端，仅追问型号
  const btState = {
    terminal: '手机' as const,
    updatedAt: Date.now(),
  };
  const plannedBt = planNextQuestion(
    '我用安卓手机，蓝牙打印机怎么连接',
    btState,
    '老师您好，您是用手机还是电脑打印？方便告诉我打印机的品牌和型号吗？',
  );
  assert.equal(plannedBt.action, 'ask');
  if (plannedBt.action === 'ask') {
    assert.equal(plannedBt.slot, 'printerModel');
    assert.match(plannedBt.question, /手机端/);
    assert.match(plannedBt.question, /型号/);
    assert.doesNotMatch(plannedBt.question, /手机还是电脑/);
  }

  // 终端与型号都齐备 -> 直接升级人工并附完整槽位摘要
  const btFull = planNextQuestion('蓝牙打印机怎么连', {
    terminal: '手机',
    printerModel: 'DL-720C',
    updatedAt: Date.now(),
  });
  assert.equal(btFull.action, 'handoff');
  if (btFull.action === 'handoff') {
    assert.match(btFull.summary, /终端：手机/);
    assert.match(btFull.summary, /打印机型号：DL-720C/);
  }
});

test('防重复追问场景⑤：planSearch 误返回已知槽位 missing:terminal 时由服务端硬拦截', async () => {
  const config = createConfig();
  config.vision.enabled = false;
  const store = new InMemorySessionStore();
  store.mergeDiagnosisState('s-plan', { terminal: '电脑' });
  store.appendHistory('s-plan', { role: 'user', content: '我电脑端用的光谱云诊', timestamp: Date.now() - 2000 }, 24);
  store.appendHistory('s-plan', { role: 'assistant', content: '收到，请问有什么可以帮您？', timestamp: Date.now() - 1000 }, 24);

  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-export',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何导出营业额统计报表？',
      isFaq: false,
      question: '如何导出营业额统计报表？',
      keywords: ['营业额', '统计报表', '导出明细', '统计页面'],
      content: '如何导出营业额统计报表？\n进入统计页面选择日期范围后点击导出明细即可下载。',
    },
    {
      id: 'kb-filler-1',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何新建诊所排班？',
      isFaq: false,
      question: '如何新建诊所排班？',
      content: '如何新建诊所排班？\n在挂号预约管理页面设置医生排班时间段并保存。',
    },
    {
      id: 'kb-filler-2',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何合并患者档案？',
      isFaq: false,
      question: '如何合并患者档案？',
      content: '如何合并患者档案？\n在患者管理页面勾选重复患者点击合并即可。',
    },
  ]);

  let plannerCalled = false;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    replyGenerator: {
      async planSearch() {
        plannerCalled = true;
        return parseSearchPlan('{"action":"ask","missing":"terminal"}');
      },
      async generateReply() {
        return '老师您好，请进入统计页面选择日期范围后点击导出明细即可下载哦~';
      },
      async verifyReply() {
        return { ok: true, source: 0 };
      },
    },
  });

  assert.equal(isSearchPlanMissingSuppressed(store.getDiagnosisState('s-plan'), 'terminal'), true);
  const d = await bot.decide({
    sessionId: 's-plan',
    uid: 'u5',
    userText: '那我还是想确认一下，营业额统计报表要怎么导出明细表啊，一直找不到对应入口',
  });
  assert.equal(plannerCalled, true);
  assert.equal(d.action, 'reply');
  assert.notEqual(d.source, 'clarify', '已知 terminal 时服务端必须拦截 planSearch 的 terminal 追问');
  assert.match(d.replyText, /导出明细/);
});

test('防重复追问场景⑥：同一槽位最多追问 1 次，已问过仍卡死直接转人工并附完整槽位摘要', () => {
  const state = {
    workflowId: '采购入库纠错',
    terminal: '电脑' as const,
    account: '店员' as const,
    orderOpened: true,
    editButton: '未显示' as const,
    askedSlots: ['orderStatus'],
    updatedAt: Date.now(),
  };
  const planned = planNextQuestion('还是看不到修改按钮，不知道什么状态', state);
  assert.equal(planned.action, 'handoff');
  if (planned.action === 'handoff') {
    assert.equal(planned.sceneId, '采购入库修改异常');
    assert.match(planned.summary, /终端：电脑/);
    assert.match(planned.summary, /自述账号：店员/);
    assert.match(planned.summary, /客户已打开原单/);
    assert.match(planned.summary, /修改入口：未显示/);
  }
});

test('Item 2 契约：扩大解决确认语料、纯感谢静默防误转、换题附带确认输出 prevResolved', async () => {
  const config = createConfig();
  config.vision.enabled = false;
  const kb = new KnowledgeBaseRetriever([
    {
      id: 'kb-stock',
      source: '光谱云诊标准常见回复库(图文版).docx > 手动入库如何操作？可以录入哪些信息？',
      isFaq: false,
      question: '手动入库如何操作？可以录入哪些信息？',
      content: '手动入库如何操作？可以录入哪些信息？\n进入采购入库选择药品录入数量后点击完成入库。',
    },
  ]);

  const makeBot = () => {
    const store = new InMemorySessionStore();
    const bot = new ReplyOrchestrator({
      config,
      store,
      kbRetriever: kb,
      replyGenerator: {
        async generateReply() {
          return '老师您好，新到货请在采购入库选择药品录入数量后点击完成入库哦~';
        },
        async verifyReply() {
          return { ok: true, source: 0 };
        },
      },
    });
    return { bot, store };
  };

  // 1. 扩展的显式确认语料（含“找到了”“搞定了”“弄完了”“改好了”“打出来了”“成功了”）
  for (const phrase of ['搞定了', '弄完了谢谢', '改好了', '打出来了', '成功了', '找到了']) {
    const { bot } = makeBot();
    if (phrase==='找到了') bot.recordExchange('s-ok','哪里能找打印设置','请到管理里找打印设置。');
    else if (phrase==='改好了') bot.recordExchange('s-ok','怎么改名称','请核对名称后保存。');
    else bot.recordExchange('s-ok', '处方不显示医嘱怎么弄', '请在打印设置勾选医嘱并保存。');
    const d = await bot.decide({ sessionId: 's-ok', uid: 'u', userText: phrase });
    assert.equal(d.action, 'silent', phrase);
    if (d.action === 'silent') {
      assert.equal(d.resolved, true, phrase);
      assert.equal(d.feedbackKind, 'explicit_confirmed', phrase);
    }
  }

  // 2. 答复后纯感谢短句返回 silent + resolved:true + feedbackKind:'thanks'（不误转人工）
  for (const thanks of ['谢谢', '好的谢谢', '明白了谢谢', '收到谢谢老师']) {
    const { bot } = makeBot();
    bot.recordExchange('s-thx', '新到货怎么入库', '请到采购入库录入新到货数量。');
    const d = await bot.decide({ sessionId: 's-thx', uid: 'u', userText: thanks });
    assert.equal(d.action, 'silent', thanks);
    if (d.action === 'silent') {
      assert.equal(d.resolved, true, thanks);
      assert.equal(d.feedbackKind, 'thanks', thanks);
    }
  }

  // 3. 追问态下发“好的谢谢”不应误判为已解决
  {
    const { bot, store } = makeBot();
    bot.recordExchange('s-clarify', '打印机打不了', '请问打印的是处方还是收费单？', undefined, false, undefined, {
      clarification: true,
    });
    const d = await bot.decide({ sessionId: 's-clarify', uid: 'u', userText: '好的谢谢' });
    assert.equal(d.action, 'silent');
    assert.equal(d.resolved, false);
    assert.equal(d.feedbackKind, 'thanks');
    assert.equal(store.getClarificationCount('s-clarify'), 1);
  }

  // 4. 换题附带确认（“好了，另外问…” / “解决了，再问…”）携带 prevResolved: true 并继续处理新问题
  {
    const { bot } = makeBot();
    bot.recordExchange('s-switch-1', '处方不显示医嘱怎么弄', '请在打印设置勾选医嘱并保存。');
    const dReply = await bot.decide({
      sessionId: 's-switch-1',
      uid: 'u',
      userText: '好了，另外问下新到货怎么入库',
    });
    assert.equal(dReply.action, 'reply');
    if (dReply.action === 'reply') {
      assert.equal(dReply.prevResolved, true);
      assert.match(dReply.replyText, /采购入库/);
    }

    bot.recordExchange('s-switch-2', '处方不显示医嘱怎么弄', '请在打印设置勾选医嘱并保存。');
    const dHandoff = await bot.decide({
      sessionId: 's-switch-2',
      uid: 'u',
      userText: '解决了，再问下报损出库录错了怎么撤销',
    });
    assert.equal(dHandoff.action, 'handoff');
    if (dHandoff.action === 'handoff') {
      assert.equal(dHandoff.prevResolved, true);
    }
  }
});

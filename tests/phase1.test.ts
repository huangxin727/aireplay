import test from 'node:test';
import assert from 'node:assert/strict';
import { splitMultiQuestions } from '../src/ai/multiQuestion.js';
import { stockSupport } from '../src/ai/stockSupport.js';
import { regionApplicable } from '../src/ai/readOnlyTools.js';
import { loadConfig } from '../src/config/env.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { checkAnswer } from '../src/ai/answerCheck.js';
import { visitorTurn, resolveTurnImages } from '../src/rpa/visitorTurn.js';
import { RpaRuntimeController } from '../src/rpa/runtimeState.js';
import { AlertNotifier, formatHandoffTicketMarkdown } from '../src/rpa/alertNotifier.js';

const invoice = {
  id: 'invoice_request',
  title: '开票',
  module: '发票',
  triggerKeywords: ['开发票'],
  requiredMaterials: ['公司/诊所名称', '纳税人识别号', '接收邮箱或手机号'],
  collectPrompt: '开票需名称、税号和联系方式',
  handoffConfirmReply: '收到',
};
function setup() {
  const config = loadConfig();
  config.ai.mode = 'llm';
  config.kb.enabled = true;
  const store = new InMemorySessionStore();
  const kbRetriever = new KnowledgeBaseRetriever([
    { id: 'a', source: 'test', question: '开票', isFaq: false, content: '测试专用资料' },
  ]);
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever,
    collectHandoffFlows: [invoice],
    replyGenerator: {
      async generateReply() {
        return '[NEED_HANDOFF]';
      },
    },
  });
  const ask = async (userText: string, speaker?: string) => {
    const d = await bot.decide({ sessionId: 'test', uid: 'test', userText, speaker, deferState: true });
    if (d.action === 'reply')
      bot.recordExchange('test', userText, d.replyText, undefined, false, undefined, {
        speaker,
        clarification: d.source === 'clarify',
        workflowIds: d.workflowIds,
        collectHandoffId: d.collectHandoffId,
      });
    return d;
  };
  return { bot, store, ask };
}
test('只收到联系方式不算齐备，逐轮补齐且不回显原始号码', async () => {
  const { ask } = setup();
  await ask('帮我开发票');
  const d = await ask('收票手机号13800000000');
  assert.equal(d.action, 'reply');
  assert.match(d.replyText, /名称/);
  assert.doesNotMatch(d.replyText, /手机号|138000/);
  const more = await ask('抬头：测试门诊部');
  assert.match(more.replyText, /识别号/);
  assert.doesNotMatch(more.replyText, /名称/);
  const done = await ask('税号：91440100123456789X');
  assert.equal(done.action, 'handoff');
  assert.match(done.reason, /收齐/);
  assert.doesNotMatch(JSON.stringify(done.handoffTicket), /914401|138000/);
  assert.equal((await setup().ask('我要开发票，请问抬头怎么填')).action, 'reply');
});
test('明确换人后短答不继承前一位的收料和截图', async () => {
  const { ask } = setup();
  await ask('帮我开发票', '甲医生');
  assert.equal((await ask('是的', '乙医生')).collectHandoffId, undefined);
  const a = { speaker: '甲医生', text: '原单', imageUrls: ['A'], afterStaff: true };
  const b = { speaker: '乙医生', text: '打印', imageUrls: [], afterStaff: true };
  const turn = visitorTurn([a, b]);
  assert.equal(turn.text, '打印');
  assert.deepEqual(turn.imageUrls, []);
  assert.ok(turn.mixedSpeakers);
  assert.notEqual(turn.fingerprint, visitorTurn([a, { ...b, speaker: '甲医生' }]).fingerprint);
  assert.deepEqual(
    resolveTurnImages(
      turn,
      { role: 'user', content: '旧图', timestamp: Date.now(), screenshotUrls: ['A'], speaker: a.speaker },
      true,
    ),
    [],
  );
});
test('找到按钮和设置完成需接着验证目标', async () => {
  const { bot, ask } = setup();
  bot.recordExchange(
    'test',
    '采购入库有效期填错了',
    '您能找到右侧的修改按钮吗？',
    undefined,
    false,
    undefined,
    { clarification: true, workflowIds: ['采购入库纠错'] },
  );
  const d = await ask('找到了');
  assert.equal(d.action, 'reply');
  assert.match(d.replyText, /效期|有效期|审核/);
  const print = setup();
  print.bot.recordExchange('test', '打印不显示医嘱', '请在打印设置中勾选医嘱后保存，再看打印预览。');
  assert.match((await print.ask('设置好了')).replyText, /预览/);
});
test('高影响动作不接受否定来源或无关章节拼接', () => {
  assert.ok(checkAnswer('已接诊的记录可以直接删除。', ['已接诊的记录不能删除。'], []));
  assert.ok(checkAnswer('请删除病历。', ['病历可查看。', '可以删除模板。'], []));
  assert.equal(checkAnswer('不能删除病历。', ['不能删除病历。'], []), undefined);
});
test('内部交接群不包含敏感原文', () => {
  const html = formatHandoffTicketMarkdown({
    sessionId: 's',
    reason: '需核实',
    customerQuery: '手机号13800000000',
    handoffSummary: '测试用户 test@example.org',
    collectedFacts: ['税号：91440100123456789X'],
  });
  assert.doesNotMatch(html, /138000|example.org|914401/);
});
test('目录在条数受限时保留主题相关的手册与审核流程', () => {
  const items = Array.from({ length: 300 }, (_, i) => ({
    id: 'q' + i,
    source: '七鱼官方常用语知识库',
    question: '客服常用语' + i,
    isFaq: true,
    content: '本条为客服常用语的正文',
  }));
  for (const [id, source] of [
    ['m', '光谱云诊系统操作手册'],
    ['p', 'Playbook(库存)'],
  ]) {
    items.push({
      id,
      source,
      question: source + '追溯码',
      content: '在库存批次信息核对药品追溯码',
      isFaq: false,
    });
  }
  const kb = new KnowledgeBaseRetriever(items);
  const catalog = kb.buildCatalogSummary(20, '入库追溯码');
  assert.equal(catalog.split('\n').length, 20);
  assert.ok(catalog.includes('[m]') && catalog.includes('[p]'));
  assert.equal(regionApplicable('重庆市医保对接参数', '四川医保服务商代码'), false);
  assert.equal(regionApplicable('重庆市医保对接参数', '不是重庆医保了，是惠州'), false);
  assert.equal(regionApplicable('惠州智能审核', '不是重庆医保了，是惠州'), true);
});

test('区分已导入无库存与发货单缺失，复杂政策问题不套库存话术', () => {
  const d = stockSupport('码上放心发货单导入完了，没有库存');
  assert.ok(d && 'text' in d && /完成入库/.test(d.text));
  const policy = stockSupport('库存不足会不会影响收费');
  assert.ok(policy && 'text' in policy && /原单/.test(policy.text));
  assert.doesNotMatch(policy.text, /厂家|可以继续收费/);
  const bulk = stockSupport('追溯码能否批量补录');
  assert.ok(bulk && 'text' in bulk && /不能确认支持整批/.test(bulk.text));
  assert.equal(stockSupport('手机端追溯码扫不上'), undefined);
});
test('只对确实包含高影响操作的生成结果强制独立复核', async () => {
  const config = loadConfig();
  config.ai.mode = 'llm';
  config.ai.inlineVerify = true;
  config.kb.enabled = true;
  config.kb.minScore = 0.01;
  const kbRetriever = new KnowledgeBaseRetriever([
    {
      id: 'q',
      source: 'test',
      question: '标签整理',
      content: '标签整理时允许删除已停用的标签。',
      isFaq: false,
    },
  ]);
  let reviews = 0;
  const bot = new ReplyOrchestrator({
    config,
    kbRetriever,
    store: new InMemorySessionStore(),
    replyGenerator: {
      async generateReply() {
        return '[NEED_HANDOFF]';
      },
      async generateVerifiedReply() {
        return { replyText: '可以删除这个标签。', verifiedSource: 0 };
      },
      async verifyReply() {
        reviews++;
        return { ok: false, reason: '状态未确认' };
      },
    },
  });
  const d = await bot.decide({ sessionId: 'check', uid: 'test', userText: '标签整理该怎么做' });
  assert.equal(reviews, 1);
  assert.ok(d.action !== 'reply' || !d.replyText.includes('可以删除'));
});

test('网关失败只补发一次，同会话并发和成功后重复通知均去重', async () => {
  let calls = 0;
  const notifier = new AlertNotifier(
    () => 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    () => 600000,
    async () => new Response('', { status: ++calls === 1 ? 503 : 200 }),
  );
  const ticket = { sessionId: 'retry', customerQuery: '', reason: '测试' };
  const sent = notifier.notifyHandoffTicket(ticket);
  assert.equal(await notifier.notifyHandoffTicket(ticket), false);
  assert.equal(await sent, true);
  assert.equal(await notifier.notifyHandoffTicket(ticket), false);
  assert.equal(calls, 2);
});

test('人工待办五分钟提醒一次，已回复或已转组停止提醒', (t) => {
  const config = loadConfig();
  Object.assign(config.console, { alertWebhookUrl: '', metricsFile: '', stateFile: '', dbFile: '' });
  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(config, store);
  const ids: string[] = [];
  t.mock.method(runtime['alertNotifier'], 'notifyHandoffTicket', async (ticket: { sessionId: string }) => {
    ids.push(ticket.sessionId);
    return true;
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const id of ['待接', '已答', '已转']) runtime.setSessionTakeover(id, true, '待核实');
  runtime.appendSessionMessage('已答', '客服', { role: 'staff', text: '我来核对' });
  runtime.markSessionTransferred('已转', '售后');
  now += 299000;
  runtime.recordPollHeartbeat();
  assert.deepEqual(ids, []);
  now += 11000;
  runtime.recordPollHeartbeat();
  now += 310000;
  runtime.recordPollHeartbeat();
  assert.deepEqual(ids, ['待接']);
  assert.equal(store.isHumanTakeover('待接'), true);
});

test('同一个库存现象的补充说明不拆分，独立问题仍分开', () => {
  for (const q of [
    '库存不足发不了\n会不会影响收费',
    '采购入库明明有货\n扫码发药显示库存不足',
    '追溯码结算扫不出来\n提示未绑定商品档案',
  ]) {
    assert.deepEqual(splitMultiQuestions(q), [q]);
  }
  for (const q of ['1、库存不足能收费吗？\n2、打印机怎么连接？', '追溯码扫不出来？另外问下怎么开票？']) {
    assert.equal(splitMultiQuestions(q).length, 2);
  }
});
test('库存问题纠偏不允许直接结算、改价答非所问或在库补已售', () => {
  assert.ok(checkAnswer('可以继续收费。', [], [], '库存不足收不了费吗'));
  assert.ok(checkAnswer('修改价格后不影响以前的收费单。', [], [], '库存不足会影响收费吗'));
  assert.ok(checkAnswer('请在批次信息里补录。', [], [], '已经售出，漏扫追溯码'));
  assert.equal(checkAnswer('请查看原收费单状态。', [], [], '库存不足能收费吗'), undefined);
});
test('已售补采缺少正式流程时不提供退药重收操作', async () => {
  const d = await setup().ask('我已经卖掉药品，忘扫追溯码，怎么补录？');
  assert.equal(d.action, 'handoff');
  assert.match(d.reason, /缺少可核实的正式资料.*已售追溯补采/);
  assert.doesNotMatch(d.replyText ?? '', /重新收费/);
});

test('出库设置缺少正式依据时不自行指导改设置', async () => {
  const d = await setup().ask('库存不足时为什么允许开出');
  assert.equal(d.action, 'handoff');
  assert.match(d.reason, /缺少可核实的正式资料/);
});

test('库存不足后删除记录要重开处方、监管端缺记录均须人工核实', async () => {
  const rx = await setup().ask('开药库存不足我删掉了，在哪里再新增处方或者修改处方');
  assert.equal(rx.action, 'handoff');
  assert.match(rx.reason, /原处方.*发药/);
  const report = await setup().ask('我在云诊上码上放心入库出库，药监局看不到');
  assert.equal(report.action, 'handoff');
  assert.match(report.reason, /监管端/);
});

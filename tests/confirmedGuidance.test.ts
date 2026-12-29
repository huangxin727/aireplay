import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmedGuidance, renewalRequest } from '../src/ai/confirmedGuidance.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import type { VisionAnalysis } from '../src/ai/vision.js';
import { loadConfig } from '../src/config/env.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';

const screen = (fields: Partial<VisionAnalysis>): VisionAnalysis => ({
  module: '库存管理',
  issueType: 'user_operation',
  reason: '',
  summary: '',
  errorText: '',
  ...fields,
});

function conversation(previous?: [string, string]) {
  const config = loadConfig();
  Object.assign(config.kb, { enabled: true, dir: '' });
  config.vision.enabled = true;
  const store = new InMemorySessionStore();
  let snapshot: VisionAnalysis | undefined;
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: new KnowledgeBaseRetriever([{ id: 'guide', source: '手册', isFaq: false, content: '库存' }]),
    replyGenerator: {
      async generateReply() {
        return '';
      },
    },
    visionAnalyzer: {
      async analyze() {
        assert.ok(snapshot);
        return snapshot;
      },
    },
  });
  if (previous) bot.recordExchange('s', ...previous);
  return async (userText: string, image?: VisionAnalysis) => {
    snapshot = image;
    const d = await bot.decide({
      sessionId: 's',
      uid: 'same',
      userText,
      deferState: true,
      images: image ? ['data:image/png;base64,AA=='] : undefined,
      expectedImages: image ? 1 : 0,
    });
    if (d.action === 'reply')
      bot.recordExchange('s', userText, d.replyText, undefined, !!image, d.vision, {
        clarification: d.source === 'clarify',
        workflowIds: d.workflowIds,
        askedSlot: d.askedSlot,
        progressPatch: d.progressPatch,
      });
    return d;
  };
}

test('R21 软件操作分方开具，追问才展开打印设置，临床用药仍拦截', async () => {
  const ask = conversation();
  assert.match((await ask('口服和针剂不能开一张处方，我怎么操作')).replyText!, /成药处方.*输液处方.*默认分开打印/);
  const next = await ask('还是打在一张纸上');
  assert.match(next.replyText!, /管理.*打印设置.*取消.*多个处方打印一张.*保存/);
  assert.doesNotMatch(next.replyText!, /成药处方/);
  assert.equal((await conversation()('口服药和针剂分开开处方，有没有配伍禁忌？')).action, 'handoff');
});

test('R22 删除追溯码只问页面，不再重复追问，定位后不猜删除条件', async () => {
  const ask = conversation();
  const first = await ask('那药品的追溯码能删除吗？');
  assert.equal(first.askedSlot, 'traceDeletePage');
  const more = await ask('因为有些药品用完了追溯码还保留着');
  assert.equal(more.askedSlot, undefined);
  assert.match(more.replyText!, /页面顶部/);
  const known = await ask('药品档案');
  assert.equal(known.action, 'handoff');
  assert.match(known.replyText!, /药品档案.*保留/);
});

test('R22 页面可见就不再询问，平台报错保留原单核实', async () => {
  const d = await conversation()('这里的追溯码能删吗', screen({ page: '库存信息', pageTitle: '药品档案' }));
  assert.equal(d.action, 'handoff');
  assert.match(d.replyText!, /药品档案.*保留/);
  const risky = await conversation()('追溯码上传失败，能删除重新建单吗');
  assert.equal(risky.action, 'handoff');
  assert.match(risky.replyText!, /原单/);
  for (const text of ['药卖出去了追溯码没有扫码，怎么把追溯码删掉', '已销售出库漏扫追溯码，能把码删掉吗']) {
    assert.equal((await conversation()(text)).action, 'handoff');
  }
  assert.equal(
    confirmedGuidance({ text: '追溯码能删吗', state: { updatedAt: 1, trace: { task: 'sale' } } }),
    undefined,
  );
  assert.equal(confirmedGuidance({ text: '怎么删除病历', previous: '追溯码还能删吗' }), undefined);
});

test('R23 手机现金收费实收变零，置灰的欠费选项不代表已欠费', async () => {
  const ask = conversation();
  assert.match((await ask('手机APP上现金收费，输入金额怎么不变动？')).replyText!, /可以修改.*零售价/);
  const picture = screen({
    module: '收费与药房',
    page: '零售收费',
    terminal: '手机',
    state: '现金收款，实收金额为0，会员和欠费选项置灰',
    formAnomaly: '总金额0元',
  });
  const second = await ask('', picture);
  assert.deepEqual(second.workflowIds, ['R23']);
  assert.match(second.replyText!, /零售价.*没填.*补/);
  assert.doesNotMatch(second.replyText!, /没选|没有商品|不能改|？/);
  assert.match((await ask('输入数字不行，马上输入后立即变0')).replyText!, /零售价.*已经设置/);
  for (const state of ['部分收费', '已扣款', '已欠费', '已退费']) {
    assert.equal(confirmedGuidance({ text: '手机现金收费金额变0', image: { ...picture, state } }), undefined);
  }
  assert.equal(confirmedGuidance({ text: '电脑现金收费金额归零' }), undefined);
  assert.equal(
    confirmedGuidance({
      text: '手机现金收费实收归零',
      state: { updatedAt: 1, billing: { task: 'debt', payment: 'owed' } },
    }),
    undefined,
  );
  assert.equal(confirmedGuidance({ text: '手机现金收费实收能改吗' })?.id, 'R23');
});

test('R24 零售上下文沿用，手机分两次扫，电脑不套用手机限制', async () => {
  const ask = conversation(['老师，有顾客急着买药回去，这个平台怎样操作方便省时？', '到【收费】新建零售单选药。']);
  const scan = await ask('追溯码和条形码不用扫了吗？');
  assert.match(scan.replyText!, /手机.*先扫条形码.*再扫.*追溯码.*不会自动回填.*绑定.*开启.*自动上传/);
  assert.doesNotMatch(scan.replyText!, /采购/);
  const pc = await conversation()('电脑零售收费时条形码和追溯码怎么扫');
  assert.match(pc.replyText!, /识别药品/);
  assert.doesNotMatch(pc.replyText!, /手机|回填/);
  assert.equal(confirmedGuidance({ text: '手机采购入库扫条形码还是追溯码' }), undefined);
  assert.equal(confirmedGuidance({ text: '手机零售已出库漏扫追溯码怎么扫' }), undefined);
  assert.equal(confirmedGuidance({ text: '手机零售扫条形码还是追溯码', image: screen({ conflict: true }) }), undefined);
});

test('R25 软件有效期和续费转人工，不干扰药品效期查询', async () => {
  for (const t of ['云诊续费在哪？怎么看有效期？', '软件打不开了怎么续费', '系统使用期限在哪查']) {
    const d = await conversation()(t);
    assert.equal(d.action, 'handoff');
    assert.match(d.replyText!, /售后/);
  }
  assert.equal(renewalRequest('系统里怎么查库存批号有效期'), false);
});

test('R26 药师帮缺失批号等供应商字段，其他订单正常不重复排障', async () => {
  const ask = conversation();
  const d = await ask(
    '这一单药师帮入库的，不能自动识别',
    screen({ page: '采购入库', formAnomaly: '生产日期、批号、有效期空白' }),
  );
  assert.match(d.replyText!, /供应商.*自动带出.*补齐/);
  assert.match((await ask('大部分都会显示。')).replyText!, /其他订单不用改/);
  for (const text of [
    '药师帮追溯码没带出',
    '药师帮入库数量对不上',
    '药师帮入库不能自动匹配药品',
    '药师帮订单显示待入库',
  ]) {
    assert.equal(confirmedGuidance({ text }), undefined);
  }
});

test('R27 盘亏填实物数，盘点报损不重复，区分过期和原单异常', async () => {
  const ask = conversation();
  assert.match((await ask('中药饮片电脑库存多，实货少，是不是盘亏？')).replyText!, /盘亏.*盘点.*实际/);
  assert.match((await ask('数量是不是还是原来那个')).replyText!, /不填原来/);
  assert.match((await ask('然后是不是还要报损')).replyText!, /不用再报损/);
  assert.match((await conversation()('药品过期了，报损还是盘点？')).replyText!, /过期.*报损.*不要再报损/);
  for (const text of [
    '待发药，库存比实物多',
    '库存实物多，系统少',
    '采购入库录错，库存实物少',
    '没有过期药，怎么报损',
    '可售库存比实物多',
  ]) {
    assert.equal(confirmedGuidance({ text }), undefined);
  }
});

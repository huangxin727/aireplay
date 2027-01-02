import test from 'node:test';
import assert from 'node:assert/strict';
import {
  stockScreenGuide,
  mobileStockGuide,
  stockIntegrityRisk,
  stockVisualCheck,
} from '../src/ai/stockScreenGuide.js';
import { loadConfig } from '../src/config/env.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import type { VisionAnalysis } from '../src/ai/vision.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';

const page: VisionAnalysis = {
  page: '采购入库',
  terminal: '电脑',
  module: '库存管理',
  issueType: 'user_operation',
  summary: '采购入库',
  errorText: '',
  reason: '',
};
function prompt(t: string, prev = '', v?: VisionAnalysis) {
  const s = stockScreenGuide(t, prev, v);
  assert.ok(s && 'text' in s, t);
  return s.text;
}
function setup(evidence = true) {
  const config = loadConfig();
  config.ai.mode = 'echo';
  config.kb.enabled = true;
  config.vision.enabled = true;
  const title = '采购入库提醒编码未匹配如何处理？';
  const kbRetriever = new KnowledgeBaseRetriever([
    {
      id: '1',
      source: '光谱云诊标准常见回复库(图文版).docx > ' + title,
      question: title,
      isFaq: false,
      content: title + (evidence ? ' 编码未匹配 点击药品名称 下拉列表 + 新增 关联后变成数字编码' : ' 资料缺失'),
    },
  ]);
  let v = { ...page };
  const store = new InMemorySessionStore();
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever,
    replyGenerator: {
      async generateReply() {
        return '[NEED_HANDOFF]';
      },
    },
    visionAnalyzer: {
      async analyze() {
        return v;
      },
    },
  });
  async function ask(userText: string, visual?: Partial<VisionAnalysis>) {
    v = { ...page, ...visual };
    const images = visual ? ['data:image/png;base64,AA=='] : undefined;
    const d = await bot.decide({
      userText,
      sessionId: 's',
      uid: 'u',
      images,
      expectedImages: images?.length,
      deferState: true,
    });
    if (d.action === 'reply')
      bot.recordExchange('s', userText, d.replyText, undefined, !!images, d.vision, {
        workflowIds: d.workflowIds,
        clarification: d.source === 'clarify',
      });
    return d;
  }
  return { ask, store };
}
test('补图给出未匹配，接住短答并检查编码，未承诺已完成入库', async () => {
  const { ask } = setup();
  const a = await ask('药师帮能直接入库吗', { errorText: '请完善入库单信息并再次入库' });
  assert.ok(a.action === 'reply' && a.source === 'clarify' && a.replyText.includes('必填项'));
  const b = await ask('是这里的问题吗', { formAnomaly: '编码未匹配', stepTransition: 'next_step' });
  assert.ok(b.action === 'reply' && b.replyText.includes('药品名称'));
  const c = await ask('有');
  assert.ok(c.action === 'reply' && c.replyText.includes('变成数字'));
  assert.doesNotMatch(c.replyText, /新增|点.*入库/);
});
test('核对资料后才能给出建档入口，其他业务的未匹配不能触发', async () => {
  const first = prompt('入库不了', '', { ...page, state: '未匹配' });
  assert.match(prompt('怎么建档', first), /下拉列表底部.*新增/);
  assert.ok('reason' in stockScreenGuide('规格不一致', first)!);
  const d = await setup(false).ask('采购入库未匹配', { state: '未匹配' });
  assert.ok(d.action === 'handoff' && /正式资料/.test(d.reason));
  for (const patch of [
    { conflict: true },
    { terminal: '手机' as const },
    { issueType: 'system_bug' as const },
    { stepTransition: 'unrelated' as const },
    { page: '医保对码' as const },
  ])
    assert.equal(stockScreenGuide('采购入库未匹配', '', { ...page, ...patch }), undefined);
  assert.equal(stockScreenGuide('医保未匹配', '', page), undefined);
});
test('客户确认收到只等待，解决必须单独确认', async () => {
  const { ask, store } = setup();
  await ask('采购入库未匹配', { state: '未匹配' });
  for (const t of ['好', '好👌', '收到']) {
    const d = await ask(t);
    assert.ok(d.action === 'silent' && !d.resolved && d.feedbackKind === 'checking');
  }
  assert.equal(store.getHistory('s').length, 2);
  const d = await ask('没有');
  assert.ok(d.action === 'reply' && /下拉列表底部/.test(d.replyText));
});
test('库存修改先区分原单和账实差异，避免旁边的对码提示带偏', () => {
  const first = prompt('在哪里修改药品库存', '', {
    ...page,
    page: '库存信息',
    formAnomaly: '医保目录无法对码',
  });
  assert.match(first, /采购入库.*盘点/);
  const locate = prompt('在哪里改动呢', first, { ...page, page: '库存信息' });
  assert.doesNotMatch(locate, /医保/);
  assert.match(prompt('实物对不上', locate), /已有采购入库记录.*实际数量/);
  const edit = prompt('原单填错', first);
  assert.match(edit, /销售或出库/);
  const verify = prompt('我修改了还是没变', edit);
  assert.ok('reason' in stockScreenGuide('保存后还是没变', verify)!);
  assert.equal(stockScreenGuide('已经报损错了要撤销', '', page), undefined);
});
test('R82 采集与档案标识分开核实，错绑及已售不能按在库补录', () => {
  const first = prompt('扫不出来', '', {
    ...page,
    page: '零售收费',
    popupErrorText: '条形码/追溯码未绑定商品档案',
  });
  assert.match(prompt('每盒都要扫吗', first), /7 位.*每盒/);
  assert.ok('reason' in stockScreenGuide('不一致', first)!);
  assert.match(prompt('空的', first), /先核对.*前 7 位/);
  const q = prompt('追溯码在哪里看');
  const d = prompt('只显示一盒', q, { ...page, page: '库存信息' });
  assert.match(prompt('追溯码如何采集', d), /仍在库.*修改原采购入库单.*只补缺少/);
  assert.equal(stockScreenGuide('已销售追溯码如何采集', d), undefined);
});
test('待入库和上传记录都不能证明库存情况，确认绑定后仍要检查开关与采集', () => {
  assert.match(prompt('已经入库了还显示待入库', '', page), /不要重复入库/);
  const source = prompt('别的渠道进的货走码上放心入库吗', '', page);
  const sync = prompt('能同步吗', source);
  assert.match(prompt('绑定好了', sync), /自动上传.*不能确定/);
  const record = prompt('码上放心怎么看已入库数据', '', { ...page, page: '码上放心' });
  assert.equal(prompt('码上放心怎么看已入库数据', '', {
    ...page, page:'码上放心', state:'采购入库 / 已上传 / 暂无数据',
  }),record);
  const uploads = prompt('平台里面', record);
  assert.match(
    prompt('', uploads, { ...page, page: '码上放心', pageTitle: '追溯码', state: '在库 0' }),
    /不能说明药品没有入库/,
  );
});

test('空列表上方的匹配说明不能当成存在未匹配药品行', () => {
  const text = prompt('导入后没有数据', '', {
    ...page,
    state: '暂无数据',
    errorText: '未匹配的可点击药品框搜索',
  });
  assert.match(text, /订单.*明细为空/);
  assert.doesNotMatch(text, /点击.*药品名称|新增/);
  assert.match(prompt('打开订单也没数据', text), /绑定.*网络/);
  const cancelled = prompt('货没到，取消了入库还显示', '', { ...page, state: '待入库' });
  assert.match(prompt('会自动消失吗', cancelled), /不能确认/);
  assert.equal(stockScreenGuide('采购退货怎么撤销', '', page), undefined);
});
test('移动端功能与收款页扫码分开，不能将药盒识别用于付款码', () => {
  const app = { ...page, terminal: '手机' as const, page: '未知' as const };
  const start = mobileStockGuide('没有码上放心', '', app);
  assert.ok(start && 'text' in start && start.text.includes('电脑端'));
  const retry = mobileStockGuide('还是没有', start.text);
  assert.ok(retry && 'text' in retry && retry.text.includes('重新登录') && !retry.question);
  const stuck = mobileStockGuide('还是没有', retry.text);
  assert.ok(stuck && 'reason' in stuck);
  const separate = mobileStockGuide('是另外一个app吗', start.text);
  assert.ok(separate && 'text' in separate && separate.text.includes('第三方平台'));
  const sale = { ...app, page: '收费单' as const };
  assert.equal(mobileStockGuide('付款码扫码不出来', '', sale), undefined);
  const first = mobileStockGuide('码上放心导入的扫码不出来', '', sale);
  assert.ok(first && 'text' in first);
  const second = mobileStockGuide('输入名字可以', first.text);
  assert.ok(second && 'text' in second && second.text.includes('7 位'));
  const final = mobileStockGuide('怎么绑定呢', second.text);
  assert.ok(final && 'text' in final && final.text.includes('先别覆盖'));
});
test('未录入只反映当前环节，出库前可以逐步定位输入框', () => {
  const q = prompt('是不是追溯码没有录入', '', { ...page, page: '收费单', state: '未录入' });
  assert.match(q, /不能据此判断/);
  const next = prompt('我要先录入才能出库', q);
  assert.match(next, /应采和已采/);
  assert.match(prompt('怎么操作', next), /输入框.*数量/);
  assert.equal(stockScreenGuide('已经出库了', q), undefined);
});
test('原单药品与实物不符、删码变多，提示暂停并交接', async () => {
  assert.ok(stockIntegrityRisk('票据上是甲药，入库就变乙药'));
  assert.equal(stockIntegrityRisk('库存有点多', '追溯码在哪里看'), undefined);
  const { ask } = setup();
  assert.ok(stockIntegrityRisk('删掉保存越来越多', '追溯码数量不对'));
  const d = await ask('追溯码删掉保存越来越多', { page: '库存信息', terminal: '手机' });
  assert.ok(d.action === 'handoff' && d.replyText?.includes('暂停改码'));
});

test('截图问录入库存，确认新到货以后回到采购入库', () => {
  const enter = prompt('库存数量在哪里填写', '', { ...page, page: '库存信息' });
  const next = prompt('新录入的', enter);
  assert.match(next, /新增采购入库.*手动入库/);
  assert.doesNotMatch(next, /盘点/);
});

test('批次预警只核对该批次，不能用库存总量修改入库单或报损', () => {
  const a = stockVisualCheck('近效期药品库存不对', '', { ...page, page: '库存信息', terminal: '手机' });
  assert.ok(a && 'text' in a && a.text.includes('剩余数量'));
  const b = stockVisualCheck('我只有总量', a.text, { ...page, page: '库存信息' });
  assert.ok(b && 'text' in b && b.text.includes('批次信息'));
  const c = stockVisualCheck('这些需要报损吗', b.text);
  assert.ok(c && 'text' in c && c.text.includes('暂时不要提交'));
  assert.equal(stockVisualCheck('我需要撤销报损', b.text), undefined);
});
test('错误编码应对照原模板，新的无关截图不能继承前一个检查', () => {
  const a = stockVisualCheck('盘点导入出错', '', { ...page, errorText: '第7行库存编码不存在' });
  assert.ok(a && 'text' in a && a.text.includes('行号'));
  assert.equal(stockVisualCheck('', a.text, { ...page, summary: '收费' }), undefined);
  assert.ok('reason' in stockVisualCheck('编码完全一致', a.text)!);
});
test('已绑定的追溯码禁止依据同名药品直接换绑', async () => {
  const d = await setup().ask('扫码提示这个', { popupErrorText: '当前标识码已绑定以下药品' });
  assert.ok(d.action === 'handoff' && d.replyText?.includes('先不要换绑'));
});
test('采购列表空白不能判断追溯上传失败，出库补图出现库存错误后转向核对档案', () => {
  const a = stockVisualCheck('追溯码未上传吗', '', { ...page, state: '暂无数据', terminal: '手机' });
  assert.ok(a && 'text' in a);
  const b = stockVisualCheck('出库的时候显示的', a.text);
  assert.ok(b && 'text' in b);
  const c = stockVisualCheck('', b.text, { ...page, errorText: '未匹配到相关库存' });
  assert.ok(c && 'text' in c && c.text.includes('库存'));
});

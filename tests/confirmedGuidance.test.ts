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

test('R28 客户问出入库率后连续补图，沿用查看目标，不询问重复信息', async()=>{
  const ask=conversation();
  const start=await ask('我想问一下从我这边能看见出入库率吗');
  assert.match(start.replyText,/云诊里看不到.*码上放心/);
  const rate=screen({module:'医保与追溯码',page:'码上放心',state:'入库自验证率 6.24% 出库自验证率 97.1%'});
  const first=await ask('',rate);
  assert.match(first.replyText,/追溯码合规中心.*药品品种数据概况.*未上传/);
  const second=await ask('',{...rate,stepTransition:'next_step',pageTitle:'药品品种数据概况'});
  assert.equal(second.action,'reply',second.reason);
  assert.notEqual(first.replyText,second.replyText);
  assert.doesNotMatch(second.replyText,/？|上传记录|商品盘存/);
});

test('R28 出库率不套入库指标，客户纠正数字后不倒推上传结论',async()=>{
  const ask=conversation();
  const first=await ask('这个本企业出库自验证率按正常应该是100%呀，我查了我都入库了');
  assert.match(first.replyText,/出库自验证率.*药品品种数据概况/);
  const next=await ask('不是，是97那个，97.1%');
  assert.equal(next.action,'reply',next.reason);
  assert.doesNotMatch(next.replyText,/入库自验证率|说明.*上传|补传/);
  const inbound=conversation();
  assert.match((await inbound('码上放心入库自验证率怎么提升')).replyText,/入库自验证率/);
  assert.match((await inbound('都是扫码出库为什么还提升不了')).replyText,/出库自验证率.*未上传明细/);
  for (const text of ['单笔上传记录怎么看','上传失败如何重新上传','库存周转率','自验证率低能不能删除单据'])
    assert.equal(confirmedGuidance({text}),undefined,text);
});

test('R29 从职责追问到手机拍照入库，不引入盘点或电脑端路径',async()=>{
  const ask=conversation();
  const first=await ask('药，主要是她负责进出的');
  assert.equal(first.askedSlot,'actionGoal');
  const next=await ask('他想手机拍照入库');
  assert.match(next.replyText,/手机.*【库存】.*【拍单入库】/);
  assert.doesNotMatch(next.replyText,/电脑|盘点|采购入库|？/);
  for(const text of ['手机拍照入库失败','电脑怎么拍单入库','手机拍单入库已入库了想修改','手机拍单入库重复入库'])
    assert.equal(confirmedGuidance({text}),undefined,text);
});

test('R28 从未验证筛选页进入概况，记住查看比例的目标，不套单笔上传', async()=>{
  const ask=conversation();
  await ask('我想问一下从我这边能看见出入库率吗');
  const list=await ask('',screen({module:'医保与追溯码',page:'码上放心',pageTitle:'上下游出入库单',state:'筛选条件 未验证',summary:'左侧有追溯合规中心'}));
  assert.match(list.replyText,/追溯合规中心.*药品品种数据概况/);
  assert.doesNotMatch(list.replyText,/商品销售|上传记录/);
  const ratio=await ask('',screen({page:'码上放心',state:'本企业出库自验证率',pageTitle:'药品品种数据概况'}));
  assert.match(ratio.replyText,/未上传明细/);
  assert.doesNotMatch(ratio.replyText,/云诊里看不到/);
  assert.equal(confirmedGuidance({text:'',state:{workflowId:'R28',updatedAt:1},image:screen({page:'码上放心',popupErrorText:'上传失败'})}),undefined);
});

test('R01 纯问候不转接，不抢带有实际问题的消息',async()=>{
  const ask=conversation();
  assert.equal((await ask('有老师在吗')).source,'greeting');
  assert.match((await ask('码上放心入库自验证率怎么提升')).replyText,/药品品种数据概况/);
  assert.notEqual((await conversation()('有老师在吗，手机怎么拍单入库')).source,'greeting');
});

test('R01 打印改名仅给姓名不能推定已收费，退货类型不明不指导患者退药',async()=>{
  const ask=conversation();
  const one=await ask('打印结果，怎么把名字修改一下，重新打印');
  assert.equal(one.askedSlot,'docType');
  const next=await ask('原姓名改成新姓名');
  assert.equal(next.action,'handoff');
  assert.doesNotMatch(next.replyText||'',/重新收费|退药|退费/);
  const refund=await conversation()('退货收到，可以退款了吧？');
  assert.equal(refund.source,'clarify');
  assert.match(refund.replyText,/患者.*供应商.*设备/);
});

test('R30 只在码上放心网页入库可补录，追问同一笔去重不重复问状态', async () => {
  const ask = conversation();
  const first = await ask('我这个单号已经在码上放心网页成功入库了，你们平台的上游推送单还是显示未入库');
  assert.match(first.replyText!, /云诊还没入库.*补录.*去重/);
  const next = await ask('那会不会出现同一批药品两个单据？');
  assert.match(next.replyText!, /同步到码上放心.*平台会去重/);
  assert.notEqual(next.replyText, first.replyText);
  assert.match((await conversation()('云诊入库后还要在码上放心入库吗？')).replyText!, /只需在云诊入库.*同步到码上放心/);
  const supplier = conversation();
  await supplier('云诊入库后还要在码上放心入库吗？');
  assert.match((await supplier('我还没有入，大部分是药师帮入库')).replyText!, /药师帮.*供应商维护.*补齐/);
});

test('R30 云诊已入库、单据报错和关闭同步不承诺去重或重复录入', () => {
  for (const text of ['云诊已经入库，码上放心网页显示未入库', '码上放心网页已经入库，云诊同步失败',
    '关闭了追溯码入库开关还会同步到码上放心吗', '码上放心批量同步历史库存怎么入库']) {
    assert.notEqual(confirmedGuidance({text})?.id, 'R30');
  }
});

test('R31 问诊字段只解释设置，混合临床和明确转人工需求保留拦截', async () => {
  const both = await conversation()('系统问诊，没有填写过敏史那位置，也没有智能审方，药开的冲突或者剂量不对，都有提示');
  assert.match(both.replyText!, /问诊模式.*勾选.*过敏史.*智能审方默认开启/);
  assert.doesNotMatch((await conversation()('问诊过敏史在哪填写')).replyText!, /智能审方/);
  assert.match((await conversation()('智能审方默认开启吗')).replyText!, /^智能审方默认开启/);
  for (const text of ['问诊过敏史在哪填写，有过敏史能吃什么药？','有过敏史可以用阿莫西林吗',
    '问诊过敏史怎么显示，帮我转人工','智能审方怎么开启，儿童用量多少合适？']) {
    assert.equal((await conversation()(text)).action, 'handoff', text);
  }
});

test('R01 客户表示好了但没用熟练时结束引导，保留未解决及换题', async () => {
  const ask = conversation();
  await ask('问诊过敏史在哪里填写');
  assert.equal((await ask('好了,谢谢,还是没用熟练[抱拳]')).action, 'silent');
  const {classifyResolutionFeedback} = await import('../src/ai/resolutionFeedback.js');
  assert.equal(classifyResolutionFeedback('试过了，还是没用'), 'explicit_unresolved');
  assert.notEqual(classifyResolutionFeedback('谢谢，我还没用熟练，怎么打印？'), 'ack_thanks');
});

test('R32 效期预警统一设置，不把截图角标当成预警天数或更改批次效期', async () => {
  const ask = conversation();
  const first = await ask('效期武警能设置吗？设置三个月提示', screen({pageTitle:'库存信息',summary:'最近有效期 30'}));
  assert.match(first.replyText!, /默认.*三个月.*统一.*管理.*库存设置.*预警周期.*保存/);
  assert.doesNotMatch(first.replyText!, /30天|单个药品/);
  assert.match((await ask('怎样设置')).replyText!, /已经是三个月.*不用改/);
  assert.notEqual(confirmedGuidance({text:'怎么改最近有效期'})?.id,'R32');
});

test('R33 历史库存按原发货单导入，不能和单笔去重或已入库混淆', async () => {
  const ask = conversation();
  assert.match((await ask('码上放心的库存怎么与光谱同步？')).replyText!, /发货单导入.*同一供应商/);
  assert.match((await ask('码上放心的订单在哪里下载')).replyText!, /供应商和日期.*云诊没入库/);
  assert.match((await ask('没有新采购，想把码上放心平台的货跟光谱库存同步')).replyText!, /原来的货.*拦截重复上传/);
  assert.notEqual(confirmedGuidance({text:'云诊已经入库了，码上放心历史库存一起入库吗'})?.id,'R33');
});

test('R34 有码采集，手机卡住重启后仍失败转人工，电脑不套用', async () => {
  const ask = conversation();
  assert.match((await ask('注射器和输液器也要追溯码吗，录不进去就结不了账')).replyText!, /有追溯码.*可以扫/);
  assert.match((await ask('点确定没反应',screen({terminal:'手机',module:'医保与追溯码'}))).replyText!, /重启.*App/);
  assert.equal((await ask('手机重启了还是不行')).action, 'handoff');
  const again = conversation();
  await again('手机上注射器追溯码点确定没反应');
  assert.match((await again('手机不行，电脑可以')).replyText!, /重启后/);
  assert.equal((await again('是的')).action, 'handoff');
  assert.notEqual(confirmedGuidance({text:'电脑上输液器追溯码点不动'})?.id,'R34');
  assert.notEqual(confirmedGuidance({text:'注射器追溯码点不动，手机已经扣款'})?.id,'R34');
});

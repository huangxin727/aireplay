import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadLocalLookupTools, runReadOnlyLookups } from '../src/ai/readOnlyTools.js';
import { loadKnowledgeDirectory, type KnowledgeItem } from '../src/kb/loader.js';
import { KnowledgeBaseRetriever, type KbSearchHit } from '../src/kb/retriever.js';
import { extractCase, sanitizeCaseText, unsafe } from '../src/learning/cases.js';

const REPO_KB_DIR = path.resolve(process.cwd(), 'knowledge');

test('knowledge/.similar-questions.json 已彻底清除泛句、错配和隐私投毒', async (t) => {
  const target = path.join(REPO_KB_DIR, '.similar-questions.json');
  if (!existsSync(target)) {
    t.skip('CI 环境无本地 knowledge/ 资产');
    return;
  }
  const raw = JSON.parse(await fs.readFile(target, 'utf8')) as Record<string, string[]>;

  const allEntries = Object.entries(raw);
  assert.ok(allEntries.length > 0 && allEntries.length < 150);

  const allPhrases = allEntries.flatMap(([, list]) => list);
  assert.ok(allPhrases.length > 100 && allPhrases.length < 400);

  const bannedPhrases = [
    '这个什么情况',
    '这是什么情况',
    '这个是怎么回事',
    '这是怎么回事',
    '老师早上好！',
    '这个点了没反应',
    '现在就可以的',
    '客户需要数据迁移',
    '患者要是来退药呢',
    '你好，有上班吗',
  ];
  for (const bad of bannedPhrases) {
    assert.equal(allPhrases.includes(bad), false, `不应再残留脏问法: ${bad}`);
  }
  for (const phrase of allPhrases) {
    assert.ok(phrase.length >= 7, `不应残留过短泛句: ${phrase}`);
    assert.doesNotMatch(phrase, /\[抱拳\]|\[玫瑰\]|\[强\]|安氏诊所|春播云诊所|龙安百草园/);
  }
  assert.equal(raw['光谱云诊系统操作手册.docx > 如何退号'], undefined);
});

test('loader.ts 将 .similar-questions 独立存放，retriever.ts 不再触发 +0.28 关键词硬加权投毒', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave1-kb-sim-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  await fs.writeFile(
    path.join(tmpDir, 'guide.md'),
    '# 系统的出库原则\n\n优先出快过期批次，再按先进先出原则。',
    'utf8',
  );
  await fs.writeFile(
    path.join(tmpDir, '.similar-questions.json'),
    JSON.stringify({
      'guide.md': ['这个什么情况', '系统药品优先出哪个批次'],
    }),
    'utf8',
  );

  const items = await loadKnowledgeDirectory(tmpDir);
  assert.equal(items.length, 1);
  // 绝不并入高权重 keywords
  assert.equal(items[0].keywords, undefined);
  assert.deepEqual(items[0].similarQuestions, ['这个什么情况', '系统药品优先出哪个批次']);

  const retriever = new KnowledgeBaseRetriever(items);
  // 即使人为塞入泛句“这个什么情况”，也不得通过 +0.28 硬加权命中无关文档
  const poisonHits = retriever.search('这个什么情况', 3, 0.25);
  assert.equal(poisonHits.length, 0);

  // 真实业务问题依然正常高分召回
  const realHits = retriever.search('系统的出库原则是什么', 3, 0.25);
  assert.equal(realHits.length, 1);
  assert.ok(realHits[0].score >= 0.45);
});

test('retriever.ts 扩充停用词与常见口语同义词覆盖（开不了单/打不出小票/到期日/刷不了医保）', () => {
  const items: KnowledgeItem[] = [
    {
      id: 'd-open',
      source: 'doc > 开处方搜不到药',
      isFaq: false,
      question: '问诊开处方搜不到药品怎么办',
      content: '请核对库存信息中的药品类型是否与当前处方类型一致。',
    },
    {
      id: 'd-ticket',
      source: 'doc > 收费小票打印',
      isFaq: false,
      question: '如何打印收费单与小票',
      content: '在打印设置中核对默认打印机与收费小票纸张规格。',
    },
    {
      id: 'd-exp',
      source: 'doc > 采购入库有效期修改',
      isFaq: false,
      question: '采购入库单有效期填错了怎么修改',
      content: '打开采购入库单，点击右侧修改按钮更正有效期后保存。',
    },
    {
      id: 'd-medicare',
      source: 'doc > 医保对码与读卡',
      isFaq: false,
      question: '医保结算与医保对码排查',
      content: '核对药品医保编码对码及医保读卡插件状态。',
    },
  ];
  const retriever = new KnowledgeBaseRetriever(items);

  assert.equal(retriever.search('老师开不了单怎么回事', 2, 0.2)[0]?.item.id, 'd-open');
  assert.equal(retriever.search('打不出小票了怎么办', 2, 0.2)[0]?.item.id, 'd-ticket');
  assert.equal(retriever.search('到期日填错了怎么改', 2, 0.2)[0]?.item.id, 'd-exp');
  assert.equal(retriever.search('刷不了医保怎么处理', 2, 0.2)[0]?.item.id, 'd-medicare');
});

test('buildCatalogSummary 与 mergeRoutedHits 满足云端目录直选契约且隔离审核案例', () => {
  const items: KnowledgeItem[] = [
    {
      id: 'std#1',
      source: '光谱云诊标准常见回复库(图文版).docx > 如何退费退药',
      isFaq: false,
      question: '如何退费退药',
      keywords: ['退费', '退药'],
      content: '如何退费退药\n已发药需先在药房退药再到收费页退费，或勾选退费同时退药。',
    },
    {
      id: 'faq#1',
      source: '七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
      isFaq: true,
      question: '[打印] 打印医疗收费票据',
      answer: '打印医疗收费票据需要专门的票据纸和针式打印机，普通激光打印机无法打印。',
      keywords: ['针式打印机', '票据纸'],
      content: '所属模块：打印\n问题现象：打印医疗收费票据\n标准回复：需要专门的票据纸和针式打印机。',
    },
    {
      id: 'stub#empty',
      source: '疑难问题.docx > 库存',
      isFaq: false,
      question: '库存',
      content: '库存',
    },
    {
      id: 'case-abcdef0123456789',
      source: '已审核案例 abcdef0123456789',
      isFaq: false,
      reviewedCase: true,
      question: '私有审核案例不应进入主目录',
      content: '问题 私有审核案例\n排查 仅辅助',
    },
  ];

  const retriever = new KnowledgeBaseRetriever(items);
  const catalog = retriever.buildCatalogSummary(50);
  const lines = catalog.split('\n').filter(Boolean);

  // 应包含正式条目且过滤 2 字空占位节与私有 reviewedCase
  assert.equal(lines.length, 2);
  assert.ok(lines.some((l) => l.startsWith('[std#1] ') && l.includes('如何退费退药')));
  assert.ok(lines.some((l) => l.startsWith('[faq#1] 打印 | 打印医疗收费票据 | 针式打印机/票据纸')));
  assert.ok(!catalog.includes('stub#empty'));
  assert.ok(!catalog.includes('case-abcdef0123456789'));

  // mergeRoutedHits: 融合排序 + 同命中加分 + 忽略未知ID与reviewedCase + 截断 topK
  const baseHits: KbSearchHit[] = [{ item: items[1], score: 0.42 }];
  const merged = retriever.mergeRoutedHits(
    baseHits,
    ['faq#1', 'std#1', 'nonexistent-id', 'case-abcdef0123456789'],
    2,
  );
  assert.equal(merged.length, 2);
  // faq#1 在 baseHits 中且排第 0 位 -> max(0.42, 0.78) + 0.04 = 0.82
  assert.equal(merged[0].item.id, 'faq#1');
  assert.equal(merged[0].score, 0.82);
  // std#1 排第 1 位 -> 0.78 - 0.03 = 0.75
  assert.equal(merged[1].item.id, 'std#1');
  assert.equal(merged[1].score, 0.75);
});

test('knowledge/.lookup-tables.json 可被 readOnlyTools 正确加载并命中核心产品边界与医保速查', async (t) => {
  const target = path.join(REPO_KB_DIR, '.lookup-tables.json');
  if (!existsSync(target)) {
    t.skip('CI 环境无本地 knowledge/ 资产');
    return;
  }
  const tools = await loadLocalLookupTools(REPO_KB_DIR);
  assert.equal(tools.length, 2);

  const cases: Array<[string, RegExp]> = [
    ['苹果电脑怎么下载光谱云诊客户端', /zs\.guangpuyun\.cn/],
    ['已经接诊记录可以删除吗', /不支持直接删除/],
    ['普通激光打印机打票据可以吗', /针式打印机/],
    ['重庆医保服务商代码是多少', /HS00032/],
    ['颗粒机传单报错药柜没有这个药品怎么办', /HIS 编码/],
    ['建档提示药品档案重复怎么办', /成分含量/],
  ];

  for (const [query, expected] of cases) {
    const facts = await runReadOnlyLookups(tools, {
      sessionId: 'lookup-test',
      uid: 'u1',
      userText: query,
    });
    assert.ok(facts.length >= 1, `查询应命中只读表: ${query}`);
    assert.match(facts[0].content, expected, `查询内容应匹配预期依据: ${query}`);
  }
});

test('cases.ts sanitizeCaseText 精准脱敏实体并放行系统UI词，同时保持高危红线严格拦截', () => {
  const raw =
    '@光谱云诊-宇宇 阳光中医诊所的采购入库单 2026120100123，管理员账号登录看不到修改按钮，主诉和诊断保存不了，视频 https://weixin.qq.com/sph/abc 手机号 13812345678';
  const cleaned = sanitizeCaseText(raw);

  assert.ok(!cleaned.includes('13812345678'));
  assert.ok(!cleaned.includes('2026120100123'));
  assert.ok(!cleaned.includes('阳光中医诊所'));
  assert.ok(!cleaned.includes('https://'));
  assert.ok(cleaned.includes('[手机号]'));
  assert.ok(cleaned.includes('[单号]'));
  assert.ok(cleaned.includes('[诊所]'));
  assert.ok(cleaned.includes('[链接]'));
  // 保留关键系统 UI 词
  assert.ok(cleaned.includes('管理员账号'));
  assert.ok(cleaned.includes('主诉和诊断'));
  assert.equal(unsafe(cleaned), false);

  // 含 @、单号、诊所名、UI词「账号/诊断」的高质量真实排障对话不再被入口误杀
  const turns = [
    {
      from: 1,
      mType: 1,
      time: 1000,
      msg: '@宇宇 阳光诊所单号 2026120100123 用管理员账号打开问诊页，主诉和诊断保存后怎么看不到修改入口？',
    },
    {
      from: 0,
      mType: 1,
      time: 2000,
      msg: '请进入管理页面选择打印设置或核对右下角编辑按钮后点击保存，参考 https://weixin.qq.com/sph/demo',
    },
    { from: 1, mType: 1, time: 3000, msg: '可以了，谢谢老师' },
  ];
  const cand = extractCase(turns);
  assert.ok(cand, '脱敏后的正常系统排障会话应被保留提取');
  assert.ok(!cand.conversation.includes('2026120100123'));
  assert.ok(!cand.conversation.includes('阳光诊所'));
  assert.ok(cand.conversation.includes('管理员账号'));

  // 高危敏感与临床红线仍严格拦截
  assert.equal(unsafe('把密码和验证码发我'), true);
  assert.equal(unsafe('账号123456789'), true);
  assert.equal(unsafe('管理员账号看不到修改按钮'), false);
  assert.equal(unsafe('加我微信远程看看'), true);
  assert.equal(unsafe('患者姓名张三，药品剂量吃几片'), true);
  assert.equal(unsafe('电话 13800000000'), true);
});

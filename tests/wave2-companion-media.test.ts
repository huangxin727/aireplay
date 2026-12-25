import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config/env.js';
import { pickCompanionMedia, ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { KnowledgeBaseRetriever, type KnowledgeHit } from '../src/kb/retriever.js';

function createTestConfig() {
  const cfg = loadConfig();
  cfg.ai.mode = 'llm';
  cfg.ai.inlineVerify = false;
  cfg.kb.enabled = true;
  cfg.kb.strictMode = true;
  cfg.kb.catalogRoutingEnabled = false;
  cfg.kb.minScore = 0.28;
  cfg.kb.topK = 6;
  cfg.kb.maxReplyImages = 3;
  cfg.vision.enabled = false;
  return cfg;
}

const VIDEO_URL = 'https://weixin.qq.com/sph/AbCdEf12345';
const YUQUE_URL = 'https://gpyzh.yuque.com/org-wiki-gpyzh-kfygh3/cwdo8e/member-guide';
const PRINT_VIDEO_URL = 'https://weixin.qq.com/sph/PrintVideo999';

test('场景1：Playbook 主命中无图 + 同次 hits 含同主题手册截图与微信视频 → 自动同时附带截图与视频链接', async () => {
  const hits: KnowledgeHit[] = [
    {
      score: 0.92,
      item: {
        id: 'pb-add-operator',
        source: 'Playbook(账号权限)',
        isFaq: false,
        question: '管理员添加操作员账号',
        keywords: ['添加操作员', '操作员账号', '管理员'],
        content: '管理员在管理-成员管理中点击邀请成员，输入新操作员手机号并选择角色后保存即可生效。',
      },
    },
    {
      score: 0.76,
      item: {
        id: 'faq-invite-video',
        source: '七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
        isFaq: true,
        question: '如何邀请成员并进行管理？',
        keywords: ['邀请成员', '成员管理'],
        answer: `邀请成员教学视频：${VIDEO_URL}`,
        content: `如何邀请成员并进行管理？\n邀请成员教学视频：${VIDEO_URL}`,
      },
    },
    {
      score: 0.72,
      item: {
        id: 'manual-invite-img',
        source: '光谱云诊系统操作手册.docx > 如何邀请成员并进行管理',
        isFaq: false,
        question: '如何邀请成员并进行管理',
        keywords: ['邀请成员', '成员管理', '添加账号'],
        content: '顶部【管理】→ 左侧【成员管理】→ 点击【邀请成员】输入手机号并分配角色。',
        images: ['/kb-img/member-1.png', '/kb-img/member-2.png'],
      },
    },
  ];

  // 纯函数直接校验
  const picked = pickCompanionMedia({
    userText: '管理员怎么添加一个新的操作员账号？',
    replyText: '老师您好，管理员进入【管理】-【成员管理】，点击【邀请成员】输入手机号并选择角色保存即可生效哦~',
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 3,
    hasExistingImages: false,
  });
  assert.deepEqual(picked.images, ['/kb-img/member-1.png', '/kb-img/member-2.png']);
  assert.deepEqual(picked.link, { label: '操作视频参考', url: VIDEO_URL });

  // 端到端 ReplyOrchestrator 集成校验（模拟生产云端目录直选同时召回 Playbook + 官方视频 FAQ + 官方图文节）
  const config = createTestConfig();
  config.kb.catalogRoutingEnabled = true;
  const store = new InMemorySessionStore();
  const kb = new KnowledgeBaseRetriever(hits.map((h) => h.item));
  const bot = new ReplyOrchestrator({
    config,
    store,
    kbRetriever: kb,
    collectHandoffFlows: [],
    replyGenerator: {
      async routeKnowledgeCatalog() {
        return ['pb-add-operator', 'faq-invite-video', 'manual-invite-img'];
      },
      async generateReply() {
        return '老师您好，管理员进入【管理】-【成员管理】，点击【邀请成员】输入新操作员手机号并选择角色保存即可生效哦~';
      },
      async verifyReply({ sources }) {
        const idx = sources.findIndex((s) => s.includes('新操作员手机号'));
        return { ok: true, source: idx >= 0 ? idx : 0 };
      },
    },
  });

  const decision = await bot.decide({
    sessionId: 'comp-1',
    uid: 'u1',
    userText: '管理员怎么添加新的操作员账号？',
  });
  assert.equal(decision.action, 'reply');
  if (decision.action !== 'reply') return;
  assert.deepEqual(decision.replyImages, ['/kb-img/member-1.png', '/kb-img/member-2.png']);
  assert.ok(decision.replyText.includes(`操作视频参考：${VIDEO_URL}`), '应自动补附官方视频号链接');
});

test('场景2：正文已包含链接时不重复追加；无视频号时降级补附语雀操作文档链接', () => {
  const hits: KnowledgeHit[] = [
    {
      score: 0.9,
      item: {
        id: 'pb-1',
        source: 'Playbook(账号权限)',
        isFaq: false,
        question: '管理员添加操作员账号',
        content: '管理员在成员管理中点击邀请成员。',
      },
    },
    {
      score: 0.78,
      item: {
        id: 'doc-yuque',
        source: '光谱云诊标准常见回复库(图文版).docx > 如何邀请成员并进行管理',
        isFaq: false,
        question: '如何邀请成员并进行管理',
        content: `操作文档参考：${YUQUE_URL}`,
      },
    },
  ];

  // 正文已含链接 -> 绝不重复追加
  const alreadyHas = pickCompanionMedia({
    userText: '怎么添加操作员账号',
    replyText: `老师您好，请进入【管理】-【成员管理】点击邀请成员，详细参考：${VIDEO_URL}`,
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 3,
    hasExistingImages: false,
  });
  assert.equal(alreadyHas.link, undefined, '正文已有链接时不得重复追加');

  // 正文无链接且同主题只有语雀链接 -> 补附 操作文档参考
  const yuqueFallback = pickCompanionMedia({
    userText: '怎么添加操作员账号',
    replyText: '老师您好，请进入【管理】-【成员管理】点击邀请成员并填写手机号保存即可。',
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 3,
    hasExistingImages: false,
  });
  assert.deepEqual(yuqueFallback.link, { label: '操作文档参考', url: YUQUE_URL });
});

test('场景3：跨主题无关次命中（添加操作员 vs 打印故障带图/视频）严格拒借，绝不张冠李戴', () => {
  const hits: KnowledgeHit[] = [
    {
      score: 0.9,
      item: {
        id: 'pb-op',
        source: 'Playbook(账号权限)',
        isFaq: false,
        question: '管理员添加操作员账号',
        content: '在管理-成员管理里添加操作员账号。',
      },
    },
    {
      score: 0.85,
      item: {
        id: 'manual-print',
        source: '光谱云诊系统操作手册.docx > 如何打印收费单等资料',
        isFaq: false,
        question: '如何打印收费单和排查打印故障',
        keywords: ['打印设置', '打印机', '收费单'],
        content: `打印故障排查视频：${PRINT_VIDEO_URL}`,
        images: ['/kb-img/print-1.png'],
      },
    },
    {
      score: 0.40, // 低于 0.45 分数门槛，即便同主题也不得借用
      item: {
        id: 'low-score-member',
        source: '光谱云诊系统操作手册.docx > 如何邀请成员并进行管理',
        isFaq: false,
        question: '如何邀请成员并进行管理',
        content: `视频：${VIDEO_URL}`,
        images: ['/kb-img/member-low.png'],
      },
    },
  ];

  const picked = pickCompanionMedia({
    userText: '管理员怎么添加操作员账号',
    replyText: '老师您好，管理员在【管理】-【成员管理】点击【邀请成员】录入手机号保存即可。',
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 3,
    hasExistingImages: false,
  });
  assert.equal(picked.images, undefined, '跨主题无关图片与低分候选均应被严格拒借');
  assert.equal(picked.link, undefined, '跨主题无关视频链接应被严格拒借');
});

test('场景4：纯追问句不附带截图与视频链接', () => {
  const hits: KnowledgeHit[] = [
    {
      score: 0.9,
      item: {
        id: 'pb-op',
        source: 'Playbook(账号权限)',
        isFaq: false,
        question: '管理员添加操作员账号',
        content: '添加操作员说明',
      },
    },
    {
      score: 0.82,
      item: {
        id: 'manual-member',
        source: '光谱云诊系统操作手册.docx > 如何邀请成员并进行管理',
        isFaq: false,
        question: '如何邀请成员并进行管理',
        content: `视频：${VIDEO_URL}`,
        images: ['/kb-img/member-1.png'],
      },
    },
  ];

  const picked = pickCompanionMedia({
    userText: '添加操作员',
    replyText: '老师您好，请问您当前登录的是管理员账号还是店员账号呀？',
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 3,
    hasExistingImages: false,
  });
  assert.equal(picked.images, undefined, '纯追问句不应附带截图');
  assert.equal(picked.link, undefined, '纯追问句不应附带视频链接');
});

test('场景5：主命中自带图时保持原图不被覆盖', () => {
  const hits: KnowledgeHit[] = [
    {
      score: 0.95,
      item: {
        id: 'primary-with-img',
        source: '光谱云诊系统操作手册.docx > 如何邀请成员并进行管理',
        isFaq: false,
        question: '如何邀请成员并进行管理',
        content: '在管理-成员管理中点击邀请成员。',
        images: ['/kb-img/primary-1.png'],
      },
    },
    {
      score: 0.88,
      item: {
        id: 'other-with-img',
        source: '光谱云诊标准常见回复库(图文版).docx > 成员管理与账号添加',
        isFaq: false,
        question: '成员管理与账号添加',
        content: '邀请成员操作说明',
        images: ['/kb-img/other-1.png', '/kb-img/other-2.png'],
      },
    },
  ];

  const picked = pickCompanionMedia({
    userText: '如何邀请成员',
    replyText: '老师您好，进入【管理】-【成员管理】点击【邀请成员】即可。',
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 3,
    hasExistingImages: true,
  });
  assert.equal(picked.images, undefined, '主命中已有图时不得覆盖原图');
});

test('场景6：借图受 maxReplyImages 上限裁剪，且排除 reviewedCase / correction 条目', () => {
  const hits: KnowledgeHit[] = [
    {
      score: 0.92,
      item: {
        id: 'pb-stock',
        source: 'Playbook(库存管理)',
        isFaq: false,
        question: '采购入库操作步骤',
        content: '在库存-采购入库页面点击新增采购入库。',
      },
    },
    {
      score: 0.91,
      item: {
        id: 'case-1',
        source: '历史案例',
        isFaq: false,
        reviewedCase: true,
        question: '采购入库操作步骤',
        content: `历史案例视频：${PRINT_VIDEO_URL}`,
        images: ['/kb-img/case-should-skip.png'],
      },
    },
    {
      score: 0.82,
      item: {
        id: 'manual-stock',
        source: '光谱云诊系统操作手册.docx > 手动入库',
        isFaq: false,
        question: '手动入库（手动输入采购信息入库）',
        keywords: ['采购入库', '手动入库'],
        content: '顶部【库存】→ 【采购入库】→ 【新增采购入库】→ 【手动入库】。',
        images: ['/kb-img/s1.png', '/kb-img/s2.png', '/kb-img/s3.png', '/kb-img/s4.png'],
      },
    },
  ];

  const picked = pickCompanionMedia({
    userText: '新到货怎么采购入库',
    replyText: '老师您好，进入【库存】-【采购入库】点击【新增采购入库】选择【手动入库】录入即可。',
    hits,
    supportingIndex: 0,
    allowImages: true,
    maxImages: 2,
    hasExistingImages: false,
  });
  assert.deepEqual(picked.images, ['/kb-img/s1.png', '/kb-img/s2.png'], '借图必须按 maxImages=2 裁剪且跳过 reviewedCase');
  assert.equal(picked.link, undefined, 'reviewedCase 中的链接不应被借用');
});

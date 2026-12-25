import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { exportPlaybooksToExcel } from '../scripts/export-playbooks-review.js';
import { importPlaybooksFromExcel } from '../scripts/import-playbooks-review.js';
import { loadCollectHandoffFlows, matchCollectHandoffFlow } from '../src/kb/collectHandoff.js';
import { loadKnowledgeDirectory } from '../src/kb/loader.js';
import { isPoctOrOffDomain } from '../src/kb/poctFilter.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { unsafe } from '../src/learning/cases.js';

const REPO_KB_DIR = path.resolve(process.cwd(), 'knowledge');

test('knowledge/.manual-image-guides.json 已发布并被 loader.ts 注入菜单路径与按钮且不丢失原图', async (t) => {
  const guideFile = path.join(REPO_KB_DIR, '.manual-image-guides.json');
  const manualFile = path.join(REPO_KB_DIR, '光谱云诊系统操作手册.docx');
  if (!existsSync(guideFile) || !existsSync(manualFile)) {
    t.skip('CI 环境无本地 knowledge/ 资产');
    return;
  }
  const raw = JSON.parse(await fs.readFile(guideFile, 'utf8')) as {
    count: number;
    items: Array<{ id: string; source: string; menuPath: string }>;
  };
  assert.equal(raw.count, 258);
  assert.equal(raw.items.length, 258);

  const items = await loadKnowledgeDirectory(REPO_KB_DIR);
  const waiZhi = items.find((i) => i.source === '光谱云诊系统操作手册.docx > 开外治处方');
  assert.ok(waiZhi, '应加载到操作手册中的开外治处方章节');
  // 界面路径置于前部且完整保留原有正文与截图
  assert.ok(waiZhi.content.indexOf('【界面路径') > 0 && waiZhi.content.indexOf('【界面路径') < 80);
  assert.ok(waiZhi.content.includes('外治处方'));
  assert.ok(waiZhi.content.includes('点击外治处方选择需要开的项目'));
  assert.ok((waiZhi.images?.length ?? 0) >= 2, '原有截图数组不得丢失');
  assert.ok(waiZhi.keywords?.includes('成品贴'), '截图中识别的关键控件应补充到关键词');

  const retriever = new KnowledgeBaseRetriever(items);
  // 此前原文未出现的截图控件词，现在可直接被 BM25 检索命中
  const hits = retriever.search('挂号详情弹窗 候诊 退号按钮', 5, 0.25);
  assert.ok(hits.some((h) => h.item.source.includes('如何退号')));

  const hits2 = retriever.search('外治处方 成品贴 现配贴 穴位', 5, 0.25);
  assert.ok(hits2.some((h) => h.item.source.includes('开外治处方')));
});

test('loader.ts 支持加载 .approved-playbooks.json 进入 BM25 与云端目录直选路由', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave2-approved-pb-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  await fs.writeFile(
    path.join(tmpDir, '.approved-playbooks.json'),
    JSON.stringify({
      version: 1,
      count: 1,
      playbooks: [
        {
          id: '打印不出内容排查',
          module: '打印设备',
          title: '打印机已连接但无法打印出内容',
          symptoms: ['点击打印无反应', '打印预览正常不出纸'],
          colloquialIntents: ['打印机连上了打不出字怎么办'],
          preconditions: ['确认打印机已通电连接'],
          diagnosticQuestions: ['点击打印后有没有弹出打印预览窗口？'],
          resolutionSteps: [
            '在打印设置窗口检查是否误选了另存为PDF虚拟打印机，切换回实体打印机。',
            '检查打印机是否缺纸、卡纸或脱机并重启。',
          ],
          escalationBoundary: '实体打印机选择正确仍无法打印时转人工排查驱动。',
        },
      ],
    }),
    'utf8',
  );

  const items = await loadKnowledgeDirectory(tmpDir);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'playbook:打印不出内容排查');
  assert.ok(items[0].content.includes('另存为PDF虚拟打印机'));

  const retriever = new KnowledgeBaseRetriever(items);
  const hits = retriever.search('打印机误选另存为PDF打不出内容', 3, 0.2);
  assert.equal(hits[0]?.item.id, 'playbook:打印不出内容排查');

  const catalog = retriever.buildCatalogSummary(50);
  assert.ok(catalog.includes('[playbook:打印不出内容排查] Playbook(打印设备) | 打印机已连接但无法打印出内容'));

  const merged = retriever.mergeRoutedHits([], ['playbook:打印不出内容排查'], 3);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].item.id, 'playbook:打印不出内容排查');
  assert.equal(merged[0].score, 0.78);
});

test('Playbook 批审 Excel 导出 → 客服审核标记 → 安全红线导入全闭环', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wave2-pb-excel-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const kbDir = path.join(tmpDir, 'kb');
  const inputJson = path.join(tmpDir, 'distilled.json');
  const reviewXlsx = path.join(tmpDir, 'review.xlsx');
  const approvedJson = path.join(kbDir, '.approved-playbooks.json');

  await fs.writeFile(
    inputJson,
    JSON.stringify({
      playbooks: [
        {
          id: 'pb-core-1',
          module: '打印设备',
          title: '打印预览正常但打印机不出纸',
          symptoms: ['打印预览正常不出纸'],
          colloquialIntents: ['打不出来小票怎么回事'],
          preconditions: ['打印机电源已开启'],
          diagnosticQuestions: ['预览窗口里选的是实体打印机吗？'],
          resolutionSteps: ['在打印预览页核对目标打印机，勿选另存为PDF'],
          escalationBoundary: '实体打印机仍无响应时转人工',
          frequency: 23,
        },
        {
          id: 'pb-unsafe-1',
          module: '安装登录',
          title: '客户忘记登录凭据处理',
          symptoms: ['登不上'],
          colloquialIntents: ['登不上怎么办'],
          preconditions: ['已开通系统'],
          diagnosticQuestions: [],
          resolutionSteps: ['请把密码和验证码发给客服帮忙登录'],
          escalationBoundary: '无',
          frequency: 12,
        },
        {
          id: 'pb-poct-1',
          module: '检验POCT',
          title: '血球仪蓝牙连接异常',
          symptoms: ['蓝牙灯闪烁连不上'],
          colloquialIntents: ['血球仪连不上'],
          preconditions: ['设备已开机'],
          diagnosticQuestions: [],
          resolutionSteps: ['重启血球仪后重新连接蓝牙'],
          escalationBoundary: '仍失败转售后',
          frequency: 15,
        },
      ],
    }),
    'utf8',
  );

  // 1. 导出 Excel：核对分 Sheet 过滤与行数
  const exported = await exportPlaybooksToExcel(inputJson, reviewXlsx);
  assert.equal(exported.total, 3);
  assert.equal(exported.coreCount, 2);
  assert.equal(exported.edgeCount, 1);

  // 2. 模拟客服在 Excel 中填写审核状态：pb-core-1 填「通过」，pb-unsafe-1 填「微调」，Sheet2 保持「跳过」
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(reviewXlsx);
  const coreSheet = wb.getWorksheet('核心云诊Playbook待审')!;
  assert.ok(coreSheet);
  coreSheet.getRow(2).getCell(1).value = '通过';
  coreSheet.getRow(3).getCell(1).value = '微调';
  await wb.xlsx.writeFile(reviewXlsx);

  // 3. Dry-run 不落盘
  const dryRes = await importPlaybooksFromExcel(reviewXlsx, approvedJson, true);
  assert.equal(dryRes.approvedCount, 1);
  assert.equal(dryRes.rejectedUnsafe.length, 1);
  assert.equal(dryRes.rejectedUnsafe[0].id, 'pb-unsafe-1');
  await assert.rejects(fs.access(approvedJson));

  // 4. 正式导入并由 loadKnowledgeDirectory 加载生效
  const liveRes = await importPlaybooksFromExcel(reviewXlsx, approvedJson, false);
  assert.equal(liveRes.approvedCount, 1);
  assert.equal(liveRes.playbooks[0].id, 'pb-core-1');

  const loaded = await loadKnowledgeDirectory(kbDir);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].id, 'playbook:pb-core-1');
});

test('isPoctOrOffDomain 精准隔离 POCT 硬件/耗材/退货并保护光谱云诊软件问题', () => {
  const poctCases = [
    ['血球仪蓝牙灯闪烁连不上手机怎么办', '检验POCT'],
    ['光谱小屋下单提示6840资质不符无法购买耗材', '库存管理'],
    ['免疫小方盒试条校正码异常', '其他'],
    ['佳博M23蓝牙热敏机返修和打印纸购买渠道', '打印设备'],
    ['甲乙流试剂盒未拆封退货退款怎么寄回', '库存管理'],
  ] as const;
  for (const [text, mod] of poctCases) {
    assert.equal(isPoctOrOffDomain(text, mod), true, `应拦截非云诊/POCT内容: ${text}`);
  }

  const cloudClinicCases = [
    ['管理-诊所设置里POCT设备怎么绑定系统', '管理'],
    ['采购入库单有效期填错了在哪里修改', '库存管理'],
    ['码上放心发货单导入找不到药品怎么办', '医保追溯码'],
    ['电脑端处方笺打印不显示医嘱怎么设置', '打印设备'],
    ['已收费单据如何操作退费和退药', '收费退费'],
  ] as const;
  for (const [text, mod] of cloudClinicCases) {
    assert.equal(isPoctOrOffDomain(text, mod), false, `不应误伤光谱云诊核心业务: ${text}`);
  }
});

test('正式上线的 knowledge/.approved-playbooks.json 零POCT、零敏感词且完整继承人工微调口径', async (t) => {
  const target = path.join(REPO_KB_DIR, '.approved-playbooks.json');
  if (!existsSync(target)) {
    t.skip('CI 环境无本地 knowledge/ 资产');
    return;
  }
  const raw = JSON.parse(await fs.readFile(target, 'utf8')) as {
    count: number;
    playbooks: Array<{
      id: string;
      module: string;
      mode?: string;
      title: string;
      requiredMaterials?: string[];
      preconditions?: string[];
      resolutionSteps: string[];
      escalationBoundary?: string;
    }>;
  };

  assert.ok(raw.count >= 30 && raw.count <= 50, `终版 Playbook 应精炼在 30~50 条，实际 ${raw.count}`);
  assert.equal(raw.playbooks.length, raw.count);

  for (const pb of raw.playbooks) {
    const combined = [pb.id, pb.title, ...pb.resolutionSteps, pb.escalationBoundary ?? ''].join(' ');
    assert.equal(isPoctOrOffDomain(combined, pb.module), false, `终版库不应残留 POCT: ${pb.id}`);
    assert.equal(unsafe(combined), false, `终版库不应触发 unsafe 红线: ${pb.id}`);
  }

  // 校验用户人工微调条目已完整继承
  const aiPb = raw.playbooks.find((p) => p.id.includes('AI病历'));
  assert.ok(aiPb, '应包含用户微调后的 AI 病历开通 Playbook');
  assert.equal(aiPb.mode, 'collect_then_handoff');
  assert.ok((aiPb.requiredMaterials ?? []).some((m) => m.includes('诊所')));

  const tracePb = raw.playbooks.find((p) => p.id.includes('补录追溯码'));
  assert.ok(tracePb, '应包含用户微调后的发货后补录追溯码 Playbook');
  assert.ok(tracePb.resolutionSteps.join(' ').includes('退药') && tracePb.resolutionSteps.join(' ').includes('重新收费'));

  // 校验与 collect_then_handoff 联调不误触发“已入驻如何绑定”或“苹果电脑使用”
  const flows = loadCollectHandoffFlows(REPO_KB_DIR);
  assert.ok(flows.length >= 4);
  assert.equal(matchCollectHandoffFlow('码上放心已入驻如何绑定系统', flows), null);
  assert.equal(matchCollectHandoffFlow('苹果电脑能用光谱云诊吗', flows), null);
  assert.ok(matchCollectHandoffFlow('AI补全病历功能开通一下', flows));
});

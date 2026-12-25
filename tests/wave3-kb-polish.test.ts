import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { loadKnowledgeDirectory } from '../src/kb/loader.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { workflows, workflowHit, resolveWorkflowGuideLink } from '../src/domain/workflows.js';
import { listFieldGuides, matchFieldGuide } from '../src/learning/fieldGuides.js';

const KB_DIR = path.resolve('knowledge');
const REPLIES_XLSX = path.join(KB_DIR, '七鱼官方常用语知识库.xlsx');
const BACKUP_XLSX = path.resolve('drafts', '七鱼官方常用语知识库.优化前备份.xlsx');
const FIELD_GUIDES_DIR = path.join(KB_DIR, '.field-guides');
const SYNC_SCRIPT = path.resolve('deploy', 'sync-cloud-kb-json.ps1');

function extractUrls(text: string): string[] {
  return Array.from(new Set((text.match(/https?:\/\/[^\s，。；！？）】<>（(]+/gi) ?? [])));
}

test('Wave 3: deploy/sync-cloud-kb-json.ps1 支持同步常用语表与 .field-guides 且严守白名单与备份', async () => {
  const script = await fs.readFile(SYNC_SCRIPT, 'utf8');
  assert.match(script, /\[bool\]\$IncludeRepliesAndGuides\s*=\s*\$true/, '缺少默认开启的 -IncludeRepliesAndGuides 参数');
  assert.match(script, /knowledge\/七鱼官方常用语知识库\.xlsx/, '白名单应包含 knowledge/七鱼官方常用语知识库.xlsx');
  assert.match(script, /knowledge\/\.field-guides/, '白名单应包含 knowledge/.field-guides');
  assert.match(script, /\*\.png[\s\S]*\*\.approved\.json/, '应仅打包 .field-guides 下的 .png 与 .approved.json');
  assert.match(script, /BACKUP_ITEMS\+\=\("knowledge\/七鱼官方常用语知识库\.xlsx"\)/, '同步前应备份云端旧常用语表');
  assert.match(script, /BACKUP_ITEMS\+\=\("knowledge\/\.field-guides"\)/, '同步前应备份云端旧 .field-guides');
  assert.match(script, /绝不触碰 \.reviewed-cases \/ \.console-rules \/ 人工现场补充知识库\.xlsx \/ data/, '应显式保留防覆盖保护边界');
  assert.doesNotMatch(script, /\$TargetFiles\s*\+=\s*["']knowledge\/\.reviewed-cases/, '禁止同步 .reviewed-cases');
  assert.doesNotMatch(script, /\$TargetFiles\s*\+=\s*["']knowledge\/\.console-rules/, '禁止同步 .console-rules');
  assert.doesNotMatch(script, /\$TargetFiles\s*\+=\s*["']knowledge\/人工现场补充知识库\.xlsx/, '禁止同步 人工现场补充知识库.xlsx');
});

test('Wave 3: 七鱼官方常用语知识库.xlsx 冲突修复、纯视频补文字、去远程承诺且 100% 保留视频链接', async (t) => {
  if (!existsSync(REPLIES_XLSX)) {
    t.skip('CI 环境无本地 knowledge/ 资产');
    return;
  }

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(REPLIES_XLSX);
  const ws = wb.worksheets[0];
  assert.ok(ws && ws.rowCount > 100, '工作表行数异常');

  // 1. Row 11 冲突修复校验
  const row11Q = String(ws.getRow(11).getCell(2).text || '').trim();
  const row11A = String(ws.getRow(11).getCell(3).text || '').trim();
  assert.ok(row11Q.includes('如何修改库存数量'), `第 11 行问题不匹配: ${row11Q}`);
  assert.match(row11A, /采购入库/, '第 11 行应明确新到货/首次建库走采购入库');
  assert.match(row11A, /原.*入库单[\s\S]*修改/, '第 11 行应明确原入库单录错优先点修改');
  assert.match(row11A, /临时盘点|新增盘点/, '第 11 行应保留账实不符的盘点说明');
  assert.doesNotMatch(row11A, /远程示范|远程帮您/, '第 11 行不应包含远程示范承诺');

  // 2. 全表纯视频条目补全文字步骤 & 去除操作类远程控制承诺
  let videoRowCount = 0;
  const pureVideoRows: string[] = [];
  const forbiddenRemoteRows: string[] = [];
  const forbiddenRemoteRe = /(我远程|远程帮您|远程示范|远程演示|远程教您|我来帮您调|我帮您录入|我帮您一一核对|我帮您设置|我一步步教您|远程帮您处理)/;

  const currentUrls = new Set<string>();
  for (let r = 2; r <= ws.rowCount; r++) {
    const q = String(ws.getRow(r).getCell(2).text || '').trim();
    const a = String(ws.getRow(r).getCell(3).text || '').trim();
    for (const u of extractUrls(a)) currentUrls.add(u);

    if (a.includes('weixin.qq.com/sph/')) {
      videoRowCount++;
      const hasSteps = /[①②③]/.test(a) || (/步骤|进入|点击/.test(a) && a.length >= 90);
      if (!hasSteps) pureVideoRows.push(`R${r}:${q}`);
    }
    if (forbiddenRemoteRe.test(a) && !q.includes('二次培训')) {
      forbiddenRemoteRows.push(`R${r}:${q}`);
    }
  }

  assert.ok(videoRowCount >= 40, `视频链接条目数应 >= 40，实际 ${videoRowCount}`);
  assert.deepEqual(pureVideoRows, [], `仍有纯视频缺文字步骤条目: ${pureVideoRows.join(', ')}`);
  assert.deepEqual(forbiddenRemoteRows, [], `仍有操作类远程/代操作承诺: ${forbiddenRemoteRows.join(', ')}`);

  // 3. 若本地有优化前备份，校验原表 100% URL 零丢失
  if (existsSync(BACKUP_XLSX)) {
    const bakWb = new ExcelJS.Workbook();
    await bakWb.xlsx.readFile(BACKUP_XLSX);
    const bakWs = bakWb.worksheets[0];
    const origUrls = new Set<string>();
    for (let r = 2; r <= bakWs.rowCount; r++) {
      for (const u of extractUrls(String(bakWs.getRow(r).getCell(3).text || ''))) origUrls.add(u);
    }
    const missing = [...origUrls].filter((u) => !currentUrls.has(u));
    assert.deepEqual(missing, [], `优化后丢失原表链接: ${missing.join(', ')}`);
  }
});

test('Wave 3: 润色后所有依赖七鱼常用语表的 workflows 证据与视频白名单链接零回归', async (t) => {
  if (!existsSync(REPLIES_XLSX)) {
    t.skip('CI 环境无本地 knowledge/ 资产');
    return;
  }

  const items = await loadKnowledgeDirectory(KB_DIR);
  const retriever = new KnowledgeBaseRetriever(items);

  const excelRules = workflows.filter((w) => w.source === '七鱼官方常用语知识库.xlsx[七鱼官方常用语]');
  assert.ok(excelRules.length >= 15, `预期至少 15 条常用语表规则，实际 ${excelRules.length}`);
  for (const rule of excelRules) {
    const hit = workflowHit(retriever, rule, 0.2);
    assert.ok(hit, `规则「${rule.id}」(${rule.title}) 在润色后无法命中 evidence`);
  }

  const videoRules = workflows.filter((w) => Boolean(w.videoTitle));
  for (const rule of videoRules) {
    const link = resolveWorkflowGuideLink(retriever, rule);
    assert.ok(link?.url, `规则「${rule.id}」关联视频 (${rule.videoTitle}) 提取失败`);
  }
});

test('Wave 3: 4 组 .field-guides 实操图解指南已正式激活并通过真实问答命中', async (t) => {
  if (!existsSync(FIELD_GUIDES_DIR)) {
    t.skip('CI 环境无本地 knowledge/.field-guides 资产');
    return;
  }

  const guides = await listFieldGuides(KB_DIR);
  assert.equal(guides.length, 4, `应注册 4 组实操图解指南，实际 ${guides.length}`);
  for (const g of guides) {
    assert.equal(g.enabled, true, `实操图解指南 ${g.id} 未激活 (enabled !== true)`);
    assert.ok(g.images.length >= 1, `实操图解指南 ${g.id} 缺少截图`);
  }

  const checks: Array<[string, string, number]> = [
    ['处方医嘱打印', '处方医嘱怎么打印', 1],
    ['新到货入库', '店里新到货，怎么增加库存？', 1],
    ['采购入库纠错', '采购入库有效期填错怎么改', 2],
    ['收费挂单操作', '收费页面在哪里找回挂单', 1],
  ];
  for (const [wf, query, expectedRefs] of checks) {
    const matched = await matchFieldGuide(KB_DIR, wf, query);
    assert.ok(matched, `实操图解未命中: ${wf} / ${query}`);
    assert.equal(matched.refs.length, expectedRefs, `${wf} 应返回 ${expectedRefs} 张实操图`);
    assert.ok(matched.draft.includes('老师您好'), `${wf} 应生成规范步骤草稿`);
  }
});

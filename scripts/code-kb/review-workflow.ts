import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ExcelJS from 'exceljs';
import {
  validateCodeFactCard,
  type CodeFactActionRisk,
  type CodeFactCategory,
  type CodeFactRecord,
} from '../../src/kb/codeFacts.js';

const DEFAULT_CANDIDATES_JSON = 'drafts/code-facts/candidates.json';
const DEFAULT_REVIEW_XLSX = 'drafts/code-facts/代码事实审核表.xlsx';
const DEFAULT_APPROVED_JSON = 'knowledge/.code-facts.approved.json';

export async function exportCodeFactsReviewExcel(
  candidatesJsonPath: string,
  xlsxOutPath: string,
): Promise<number> {
  const raw = JSON.parse(await fs.readFile(candidatesJsonPath, 'utf8')) as
    | CodeFactRecord[]
    | { facts?: CodeFactRecord[] };
  const cards = Array.isArray(raw) ? raw : raw.facts ?? [];

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('代码事实待审清单');
  sheet.columns = [
    { header: '审核状态(填通过或跳过)', key: 'status', width: 20 },
    { header: '风险级别(read_only/write_normal/write_high_impact/handoff_only)', key: 'actionRisk', width: 26 },
    { header: '类别', key: 'category', width: 16 },
    { header: '模块', key: 'module', width: 14 },
    { header: '适用端', key: 'terminal', width: 12 },
    { header: 'ID', key: 'id', width: 24 },
    { header: '标准标题', key: 'title', width: 36 },
    { header: '触发报错/症状(分号分隔)', key: 'triggerSignals', width: 32 },
    { header: '界面路径', key: 'menuPath', width: 24 },
    { header: '系统规则说明(脱敏事实)', key: 'systemFact', width: 44 },
    { header: '对客操作指引(审核必填)', key: 'customerGuidance', width: 50 },
    { header: '转人工边界', key: 'handoffCondition', width: 34 },
    { header: '关联已有规则号', key: 'alignedRuleId', width: 14 },
    { header: '源码出处(仅供核对不入库)', key: 'sourceTrace', width: 40 },
    { header: '参考代码上下文/备注', key: 'reviewNote', width: 46 },
  ];
  sheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const card of cards) {
    const traceStr = card.sourceTrace
      ? [card.sourceTrace.repo, card.sourceTrace.file, card.sourceTrace.line ?? '', card.sourceTrace.commit ?? ''].join(':')
      : '';
    sheet.addRow({
      status: card.approved ? '通过' : '',
      actionRisk: card.actionRisk ?? 'read_only',
      category: card.category,
      module: card.module,
      terminal: card.terminal ?? '通用',
      id: card.id,
      title: card.title,
      triggerSignals: (card.triggerSignals ?? []).join('；'),
      menuPath: card.menuPath ?? '',
      systemFact: card.systemFact,
      customerGuidance: card.customerGuidance,
      handoffCondition: card.handoffCondition ?? '',
      alignedRuleId: card.alignedRuleId ?? '',
      sourceTrace: traceStr,
      reviewNote: card.reviewNote ?? '',
    });
  }

  await fs.mkdir(path.dirname(xlsxOutPath), { recursive: true });
  await workbook.xlsx.writeFile(xlsxOutPath);
  return cards.length;
}

function cellStr(row: ExcelJS.Row, col: number): string {
  const val = row.getCell(col).value;
  if (val == null) return '';
  if (typeof val === 'object' && 'text' in val && typeof val.text === 'string') return val.text.trim();
  return String(val).trim();
}

export async function importCodeFactsReviewExcel(
  xlsxInPath: string,
  approvedJsonOutPath: string,
): Promise<{ approvedCount: number; rejected: { row: number; id: string; reason: string }[] }> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(xlsxInPath);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error('Excel 中未找到工作表');

  const approved: CodeFactRecord[] = [];
  const rejected: { row: number; id: string; reason: string }[] = [];

  for (let r = 2; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const status = cellStr(row, 1);
    if (status !== '通过') continue;

    const actionRisk = (cellStr(row, 2) || 'read_only') as CodeFactActionRisk;
    const category = (cellStr(row, 3) || 'error_prompt') as CodeFactCategory;
    const mod = cellStr(row, 4);
    const terminalRaw = cellStr(row, 5);
    const terminal =
      terminalRaw === '电脑端' || terminalRaw === '手机/平板端' ? terminalRaw : '通用';
    const id = cellStr(row, 6);
    const title = cellStr(row, 7);
    const triggerSignals = cellStr(row, 8)
      .split(/[;；\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const menuPath = cellStr(row, 9);
    const systemFact = cellStr(row, 10);
    const customerGuidance = cellStr(row, 11);
    const handoffCondition = cellStr(row, 12);
    const alignedRuleId = cellStr(row, 13);
    const traceRaw = cellStr(row, 14);

    if (customerGuidance.includes('待业务负责人审核填写')) {
      rejected.push({ row: r, id, reason: '对客操作指引仍为待填写占位文本' });
      continue;
    }

    let sourceTrace: CodeFactRecord['sourceTrace'];
    if (traceRaw) {
      const [repo = '', file = '', lineStr = '', commit = ''] = traceRaw.split(':');
      if (repo && file) {
        sourceTrace = {
          repo,
          file,
          ...(Number(lineStr) > 0 ? { line: Number(lineStr) } : {}),
          ...(commit ? { commit } : {}),
        };
      }
    }

    const candidate: CodeFactRecord = {
      id,
      category,
      module: mod,
      terminal,
      title,
      triggerSignals: triggerSignals.length > 0 ? triggerSignals : undefined,
      menuPath: menuPath || undefined,
      systemFact,
      customerGuidance,
      actionRisk,
      handoffCondition: handoffCondition || undefined,
      alignedRuleId: alignedRuleId || undefined,
      sourceTrace,
      approved: true,
      approvedBy: 'Excel批审导入',
    };

    const checked = validateCodeFactCard(candidate, { requireApproved: true });
    if (!checked.ok) {
      rejected.push({ row: r, id, reason: checked.reason });
      continue;
    }
    approved.push(checked.record);
  }

  await fs.mkdir(path.dirname(approvedJsonOutPath), { recursive: true });
  await fs.writeFile(
    approvedJsonOutPath,
    JSON.stringify({ updatedAt: new Date().toISOString(), facts: approved }, null, 2),
    'utf8',
  );
  return { approvedCount: approved.length, rejected };
}

export interface CodeFactReportItem {
  id: string;
  title: string;
  alignedRuleId?: string;
  repo: string;
  file: string;
  recordedCommit: string;
  status: 'changed' | 'unchanged' | 'unverified';
  problem?: string;
}

/**
 * 发版 Git Diff 巡检：检查已上线代码事实卡关联的底层源码文件是否在新版本发生改动，
 * 自动列出需复核的客服规则与事实卡清单。
 */
export async function auditReleaseSources(
  reposDir: string,
  approvedJsonPath: string,
): Promise<CodeFactReportItem[]> {
  const raw: unknown = JSON.parse(await fs.readFile(approvedJsonPath, 'utf8'));
  const cards: CodeFactRecord[] = Array.isArray(raw)
    ? (raw as CodeFactRecord[])
    : ((raw as { facts?: CodeFactRecord[] })?.facts ?? []);

  const results: CodeFactReportItem[] = [];
  for (const card of cards) {
    const trace = card.sourceTrace;
    const item: CodeFactReportItem = {
      id:card.id, title:card.title, alignedRuleId:card.alignedRuleId,
      repo:trace?.repo ?? '', file:trace?.file ?? '', recordedCommit:trace?.commit ?? '',
      status:'unverified',
    };
    results.push(item);
    if (!trace?.repo || !/^cms\/(?:web|java)\/[\w-]+$/.test(trace.repo) ||
        !trace.file || /(^|\/)\.\.?(\/|$)|^\/|[:\\]/.test(trace.file) ||
        !/^[a-f0-9]{7,40}$/i.test(item.recordedCommit)) {
      item.problem='来源路径或提交号缺失、格式不正确';
      continue;
    }
    // 两个同名项目分别对应 Java 接口层与电脑端，不能在另一个仓库里比较。
    const repoSlug = trace.repo === 'cms/java/cms-clinic-web' ? 'cms-clinic-web-java' : path.basename(trace.repo);
    const localRepo = path.join(reposDir, repoSlug);
    if (!await fs.stat(path.join(localRepo,'.git')).catch(()=>undefined)) {
      item.problem='本地缺仓或缺少 Git 历史';
      continue;
    }
    const git = (...args:string[]) => execFileSync('git', args, {
      cwd: localRepo, encoding: 'utf8', stdio: ['ignore','pipe','ignore'],
    }).trim();
    try {
      // 不存在的路径同样会得到空 diff。先检查记录版本确有该文件，再比较提交。
      if (git('cat-file','-t',item.recordedCommit + ':' + trace.file) !== 'blob')
        throw new Error('not a file');
      item.status = git('diff','--name-only',item.recordedCommit + '..HEAD','--',':(literal)' + trace.file)
        ? 'changed' : 'unchanged';
    } catch {
      item.problem='请核对基线提交、文件相对路径和 Git 历史';
    }
  }
  return results;
}

export type StaleCodeFactReportItem = CodeFactReportItem;
export async function checkReleaseCodeDrift(reposDir:string, approvedJsonPath:string) {
  return (await auditReleaseSources(reposDir,approvedJsonPath)).filter(item=>item.status==='changed');
}

async function cli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      in: { type: 'string' },
      out: { type: 'string' },
      'repos-dir': { type: 'string' },
    },
  });
  const subcmd = positionals[0] || 'diff';

  if (subcmd === 'export') {
    const inFile = path.resolve(values.in || DEFAULT_CANDIDATES_JSON);
    const outFile = path.resolve(values.out || DEFAULT_REVIEW_XLSX);
    const count = await exportCodeFactsReviewExcel(inFile, outFile);
    console.log(`[codekb:export] 已导出 ${count} 条待审代码事实卡 -> ${outFile}`);
  } else if (subcmd === 'import') {
    const inFile = path.resolve(values.in || DEFAULT_REVIEW_XLSX);
    const outFile = path.resolve(values.out || DEFAULT_APPROVED_JSON);
    const res = await importCodeFactsReviewExcel(inFile, outFile);
    console.log(`[codekb:import] 审核通过并写入 ${res.approvedCount} 条 -> ${outFile}`);
    if (res.rejected.length > 0) {
      console.warn(`[codekb:import] 以下 ${res.rejected.length} 行未通过硬脱敏门禁被拦截：`);
      for (const r of res.rejected) {
        console.warn(`  - 第 ${r.row} 行 (${r.id || '无ID'}): ${r.reason}`);
      }
      process.exitCode = 1;
    }
  } else if (subcmd === 'diff') {
    const reposDir = path.resolve(values['repos-dir'] || process.env.CMS_REPOS_DIR || 'D:/cms-repos-readonly');
    const inFile = path.resolve(values.in || DEFAULT_APPROVED_JSON);
    const rows = await auditReleaseSources(reposDir, inFile);
    const count = (status: CodeFactReportItem['status']) => rows.filter(row=>row.status===status).length;
    if (!rows.length) console.warn('[codekb:diff] 没有可核验的代码事实卡。');
    else console.log('[codekb:diff] 未变更',count('unchanged'),'已变更',count('changed'),'无法核验',count('unverified'));
    for (const item of rows) {
      if (item.status==='unchanged') continue;
      console.warn('  -',item.id,item.repo,item.file,item.problem ?? '来源已变更，请复核');
    }
  } else {
    throw new Error(`未知子命令: ${subcmd}（支持 export | import | diff）`);
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  cli().catch((err) => {
    console.error('[codekb] 执行失败:', err);
    process.exitCode = 1;
  });
}

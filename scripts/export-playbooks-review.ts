import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ExcelJS from 'exceljs';
import { isPoctOrOffDomain } from '../src/kb/poctFilter.js';

interface DistilledPlaybook {
  id: string;
  clusterKey?: string;
  module: string;
  title: string;
  tier?: 'core' | 'edge';
  mode?: 'self_service' | 'collect_then_handoff';
  mergedCount?: number;
  mergedFromIds?: string[];
  preservedStatus?: string;
  reviewNote?: string;
  symptoms: string[];
  colloquialIntents: string[];
  preconditions: string[];
  diagnosticQuestions: string[];
  resolutionSteps: string[];
  escalationBoundary: string;
  frequency: number;
  sampleQuestions?: string[];
}

interface DistilledFile {
  generatedAt?: string;
  model?: string;
  playbooks: DistilledPlaybook[];
}

const PURE_REMOTE_OR_LOGISTICS_RE =
  /远程协助|向日葵|todesk|快递|上门取件|寄回|塑封|退货退款|血球仪|计数板|加样管|试纸|孵育|POCT/i;

const COLLECT_HANDOFF_RE =
  /码上放心.{0,8}(?:入驻|对接|申请|提交)|(?:申请|开具|补开|需要)发票|开票信息|卫健.{0,8}(?:对接|资料|上报|提交)|数据迁移|表格.{0,6}导入|导入.{0,6}(?:库存|药品|表格|数据)/;

const NEW_GROUP1_DUPLICATE_RE =
  /已开通.{0,8}(?:对接|培训)|新户开通|新客户开通|开通后.{0,6}(?:对接|培训)|对接一下服务|服务已开通/;

function isEdgeOrPoctPlaybook(pb: DistilledPlaybook): boolean {
  if (pb.tier === 'edge') return true;
  const combined = `${pb.id} ${pb.title} ${(pb.symptoms ?? []).join(' ')} ${(pb.resolutionSteps ?? []).join(' ')}`;
  if (isPoctOrOffDomain(combined, pb.module)) return true;
  const titleAndId = `${pb.id} ${pb.title}`;
  if (PURE_REMOTE_OR_LOGISTICS_RE.test(titleAndId)) return true;
  const steps = pb.resolutionSteps ?? [];
  if (
    steps.length > 0 &&
    steps.every((s) => /远程|向日葵|todesk|电脑右下角接受|快递|寄回|发我一下|帮您处理|联系售后/.test(s))
  ) {
    return true;
  }
  return false;
}

function inferHandlingMode(pb: DistilledPlaybook): '自助排障' | '收料转人工' {
  if (pb.mode === 'collect_then_handoff') return '收料转人工';
  if (pb.mode === 'self_service') return '自助排障';
  const text = `${pb.id} ${pb.title} ${(pb.symptoms ?? []).join(' ')} ${(pb.resolutionSteps ?? []).join(' ')}`;
  if (
    COLLECT_HANDOFF_RE.test(text) &&
    !/已入驻.{0,8}绑定|发货单导入|绑定报错|上传失败|不合规/.test(text)
  ) {
    return '收料转人工';
  }
  return '自助排障';
}

function inferAutoReviewNote(pb: DistilledPlaybook): string {
  if (pb.reviewNote?.trim()) return pb.reviewNote.trim();
  const text = `${pb.id} ${pb.title} ${(pb.colloquialIntents ?? []).join(' ')}`;
  if (NEW_GROUP1_DUPLICATE_RE.test(text)) {
    return '建议跳过：系统已内置「新群1」标准直发流程';
  }
  return '';
}

function configureSheet(sheet: ExcelJS.Worksheet, rows: DistilledPlaybook[], defaultStatus: string): void {
  sheet.columns = [
    { header: '审核状态(填通过或跳过)', key: 'status', width: 22 },
    { header: '处理模式(自助排障/收料转人工)', key: 'mode', width: 24 },
    { header: '合并原条数', key: 'mergedCount', width: 12 },
    { header: '频次', key: 'frequency', width: 8 },
    { header: '模块', key: 'module', width: 14 },
    { header: 'ID', key: 'id', width: 22 },
    { header: '标准标题', key: 'title', width: 34 },
    { header: '典型症状/报错', key: 'symptoms', width: 30 },
    { header: '常见口语问法', key: 'colloquialIntents', width: 36 },
    { header: '前提条件/开关(收料模式填需收资料)', key: 'preconditions', width: 34 },
    { header: '关键追问', key: 'diagnosticQuestions', width: 32 },
    { header: '解决步骤', key: 'resolutionSteps', width: 52 },
    { header: '转人工边界', key: 'escalationBoundary', width: 34 },
    { header: '审核修改备注', key: 'reviewNote', width: 34 },
  ];

  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = 'A1:N1';

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  headerRow.height = 28;

  for (const pb of rows) {
    const mode = inferHandlingMode(pb);
    const note = inferAutoReviewNote(pb);
    const mergedCount = typeof pb.mergedCount === 'number' && pb.mergedCount >= 1 ? pb.mergedCount : 1;
    sheet.addRow({
      status: pb.preservedStatus?.trim() || defaultStatus,
      mode,
      mergedCount,
      frequency: pb.frequency ?? 0,
      module: pb.module || '其他',
      id: pb.id,
      title: pb.title,
      symptoms: (pb.symptoms ?? []).join('\n'),
      colloquialIntents: (pb.colloquialIntents ?? []).join('\n'),
      preconditions: (pb.preconditions ?? []).join('\n'),
      diagnosticQuestions: (pb.diagnosticQuestions ?? []).join('\n'),
      resolutionSteps: (pb.resolutionSteps ?? [])
        .map((s, i) => `${i + 1}. ${s.replace(/^\d+[.、．\s]+/, '')}`)
        .join('\n'),
      escalationBoundary: pb.escalationBoundary ?? '',
      reviewNote: note,
    });
  }

  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    row.alignment = { vertical: 'top', wrapText: true };
    for (const colIdx of [1, 2, 3, 4, 5]) {
      row.getCell(colIdx).alignment = { vertical: 'middle', horizontal: 'center' };
    }
  });
}

export async function exportPlaybooksToExcel(inPath: string, outPath: string): Promise<{
  total: number;
  coreCount: number;
  edgeCount: number;
  collectModeCount: number;
  newGroup1HintCount: number;
  actualOutPath: string;
  lockedOriginal: boolean;
}> {
  const raw = JSON.parse(await fs.readFile(inPath, 'utf8')) as DistilledFile;
  const playbooks = Array.isArray(raw.playbooks) ? raw.playbooks : [];
  const sorted = [...playbooks].sort((a, b) => (b.frequency ?? 0) - (a.frequency ?? 0));

  const core: DistilledPlaybook[] = [];
  const edge: DistilledPlaybook[] = [];
  let collectModeCount = 0;
  let newGroup1HintCount = 0;

  for (const pb of sorted) {
    if (inferHandlingMode(pb) === '收料转人工') collectModeCount += 1;
    if (inferAutoReviewNote(pb).includes('新群1')) newGroup1HintCount += 1;
    if (isEdgeOrPoctPlaybook(pb)) edge.push(pb);
    else core.push(pb);
  }

  const wb = new ExcelJS.Workbook();
  wb.creator = '光谱云诊 AI 知识架构工具';
  wb.created = new Date();

  // 彻底剔除 POCT 与非云诊边缘条目，仅导出单 Sheet 纯光谱云诊核心 Playbook 待审表
  const coreSheet = wb.addWorksheet('核心云诊Playbook待审');
  configureSheet(coreSheet, core, '');

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${randomUUID()}.tmp.xlsx`;
  let actualOutPath = outPath;
  let lockedOriginal = false;
  try {
    await wb.xlsx.writeFile(tmp);
    try {
      await fs.rename(tmp, outPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
        const ext = path.extname(outPath) || '.xlsx';
        const base = outPath.slice(0, outPath.length - ext.length);
        actualOutPath = `${base}.合并去重版${ext}`;
        await fs.rename(tmp, actualOutPath);
        lockedOriginal = true;
      } else {
        throw err;
      }
    }
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }

  return {
    total: sorted.length,
    coreCount: core.length,
    edgeCount: edge.length,
    collectModeCount,
    newGroup1HintCount,
    actualOutPath,
    lockedOriginal,
  };
}

async function resolveDefaultInputPath(): Promise<string> {
  const merged = path.resolve(process.cwd(), './drafts/cloud-distilled-playbooks-merged.json');
  try {
    await fs.access(merged);
    return merged;
  } catch {
    return path.resolve(process.cwd(), './drafts/cloud-distilled-playbooks.json');
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      in: { type: 'string' },
      out: { type: 'string', default: './drafts/云端蒸馏Playbook客服批审表.xlsx' },
    },
  });
  const inPath = values.in ? path.resolve(process.cwd(), values.in) : await resolveDefaultInputPath();
  const outPath = path.resolve(process.cwd(), values.out!);

  const stat = await exportPlaybooksToExcel(inPath, outPath);
  const lockHint = stat.lockedOriginal
    ? `（原文件被 Excel/WPS 占用锁定，已无损写入新文件；关闭原表后重跑 npm run playbooks:export 可直接覆盖原路径）`
    : '';
  console.log(
    `[playbooks:export] 导出完成（来源: ${path.basename(inPath)}）！纯云诊待审=${stat.coreCount} 条（已自动过滤 POCT/非云诊 ${stat.edgeCount} 条）| 预标收料转人工=${stat.collectModeCount} 条, 标注新群1重复建议跳过=${stat.newGroup1HintCount} 条 -> ${stat.actualOutPath}${lockHint}`,
  );
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith('export-playbooks-review.ts');
if (isCli) {
  main().catch((err) => {
    console.error('[playbooks:export] 失败:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

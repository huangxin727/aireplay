import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ExcelJS from 'exceljs';
import type { ApprovedPlaybookRecord } from '../src/kb/loader.js';
import { unsafe } from '../src/learning/cases.js';

const APPROVED_STATUS_SET = new Set(['通过', '微调', '是', 'yes', '1']);

function cellText(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return String(val).trim();
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('result' in val && val.result !== undefined) return String(val.result).trim();
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text).join('').trim();
    }
  }
  return '';
}

function splitList(raw: string): string[] {
  return raw
    .split(/\r?\n|[；;]+/)
    .map((s) => s.replace(/^\d+[.、．\s]+/, '').trim())
    .filter(Boolean);
}

function findHeaderCol(headers: string[], candidates: string[]): number {
  for (let i = 0; i < headers.length; i += 1) {
    const h = headers[i].replace(/\s+/g, '').toLowerCase();
    if (candidates.some((c) => h.includes(c.toLowerCase()))) return i;
  }
  return -1;
}

function parseMode(raw: string): 'self_service' | 'collect_then_handoff' {
  const norm = raw.trim().toLowerCase();
  if (norm === 'collect_then_handoff' || norm.includes('收料') || norm.includes('收齐资料')) {
    return 'collect_then_handoff';
  }
  return 'self_service';
}

export interface ImportPlaybooksResult {
  scannedRows: number;
  approvedCount: number;
  collectHandoffCount: number;
  rejectedUnsafe: Array<{ id: string; title: string; reason: string }>;
  skippedCount: number;
  playbooks: ApprovedPlaybookRecord[];
}

export async function importPlaybooksFromExcel(
  inPath: string,
  outPath: string,
  dryRun = false,
): Promise<ImportPlaybooksResult> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(inPath);

  const playbooks: ApprovedPlaybookRecord[] = [];
  const rejectedUnsafe: Array<{ id: string; title: string; reason: string }> = [];
  const seenIds = new Set<string>();
  let scannedRows = 0;
  let skippedCount = 0;
  let collectHandoffCount = 0;

  wb.eachSheet((sheet) => {
    const headerValues = (sheet.getRow(1).values as ExcelJS.CellValue[]).slice(1).map(cellText);
    const colStatus = findHeaderCol(headerValues, ['审核状态', '状态']);
    const colMode = findHeaderCol(headerValues, ['处理模式', '模式']);
    const colModule = findHeaderCol(headerValues, ['模块']);
    const colId = findHeaderCol(headerValues, ['id']);
    const colTitle = findHeaderCol(headerValues, ['标准标题', '标题']);
    const colSymptoms = findHeaderCol(headerValues, ['典型症状', '症状', '报错']);
    const colIntents = findHeaderCol(headerValues, ['口语问法', '问法']);
    const colPre = findHeaderCol(headerValues, ['前提条件', '开关', '需收资料']);
    const colDiag = findHeaderCol(headerValues, ['关键追问', '追问']);
    const colSteps = findHeaderCol(headerValues, ['解决步骤', '步骤']);
    const colBoundary = findHeaderCol(headerValues, ['转人工边界', '边界']);
    const colNote = findHeaderCol(headerValues, ['修改备注', '备注']);

    if (colStatus < 0 || colTitle < 0 || colSteps < 0) return;

    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const vals = (row.values as ExcelJS.CellValue[]).slice(1).map(cellText);
      if (vals.every((v) => !v)) return;
      scannedRows += 1;

      const status = (vals[colStatus] ?? '').trim().toLowerCase();
      if (!APPROVED_STATUS_SET.has(status)) {
        skippedCount += 1;
        return;
      }

      const mode = colMode >= 0 ? parseMode(vals[colMode] ?? '') : 'self_service';
      const title = vals[colTitle] ?? '';
      const id = (colId >= 0 ? vals[colId] : '') || title.slice(0, 24);
      const mod = (colModule >= 0 ? vals[colModule] : '') || '其他';
      const symptoms = colSymptoms >= 0 ? splitList(vals[colSymptoms] ?? '') : [];
      const colloquialIntents = colIntents >= 0 ? splitList(vals[colIntents] ?? '') : [];
      const preconditions = colPre >= 0 ? splitList(vals[colPre] ?? '') : [];
      const diagnosticQuestions = colDiag >= 0 ? splitList(vals[colDiag] ?? '') : [];
      const resolutionSteps = splitList(vals[colSteps] ?? '');
      const escalationBoundary = colBoundary >= 0 ? vals[colBoundary] ?? '' : '';
      const reviewNote = colNote >= 0 ? vals[colNote] ?? '' : '';

      if (!title || resolutionSteps.length === 0) {
        rejectedUnsafe.push({ id: id || `row-${rowNumber}`, title, reason: '缺少标准标题或解决步骤' });
        return;
      }

      if (seenIds.has(id)) {
        skippedCount += 1;
        return;
      }

      // 安全红线校验（严防隐私、凭据、远程代码或临床诊疗建议入库）
      const fieldsToCheck: Array<[string, string]> = [
        ['标题', title],
        ['症状', symptoms.join(' ')],
        ['口语问法', colloquialIntents.join(' ')],
        ['前提条件', preconditions.join(' ')],
        ['关键追问', diagnosticQuestions.join(' ')],
        ['解决步骤', resolutionSteps.join(' ')],
        ['转人工边界', escalationBoundary],
      ];
      for (const [label, text] of fieldsToCheck) {
        if (text && unsafe(text)) {
          rejectedUnsafe.push({ id, title, reason: `${label}触发安全/隐私/高危红线拦截` });
          return;
        }
      }

      const requiredMaterials =
        mode === 'collect_then_handoff'
          ? preconditions.length > 0
            ? preconditions
            : ['相关业务资料/截图或文件']
          : undefined;
      if (mode === 'collect_then_handoff') collectHandoffCount += 1;

      seenIds.add(id);
      playbooks.push({
        id,
        module: mod,
        title,
        mode,
        requiredMaterials,
        symptoms: symptoms.length > 0 ? symptoms : undefined,
        colloquialIntents: colloquialIntents.length > 0 ? colloquialIntents : undefined,
        preconditions: preconditions.length > 0 ? preconditions : undefined,
        diagnosticQuestions: diagnosticQuestions.length > 0 ? diagnosticQuestions : undefined,
        resolutionSteps,
        escalationBoundary: escalationBoundary || undefined,
        reviewNote: reviewNote || undefined,
      });
    });
  });

  if (!dryRun) {
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      count: playbooks.length,
      playbooks,
    };
    const tmp = `${outPath}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      await fs.rename(tmp, outPath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  return {
    scannedRows,
    approvedCount: playbooks.length,
    collectHandoffCount,
    rejectedUnsafe,
    skippedCount,
    playbooks,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      in: { type: 'string', default: './drafts/云端蒸馏Playbook客服批审表.xlsx' },
      out: { type: 'string', default: './knowledge/.approved-playbooks.json' },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const inPath = path.resolve(process.cwd(), values.in!);
  const outPath = path.resolve(process.cwd(), values.out!);
  const dryRun = Boolean(values['dry-run']);

  const res = await importPlaybooksFromExcel(inPath, outPath, dryRun);
  console.log(
    `[playbooks:import] ${dryRun ? '(DRY-RUN) ' : ''}扫描=${res.scannedRows}, 审核通过=${res.approvedCount} (收料转人工=${res.collectHandoffCount}), 跳过=${res.skippedCount}, 安全红线拦截=${res.rejectedUnsafe.length}${dryRun ? '' : ` -> ${outPath}`}`,
  );
  if (res.rejectedUnsafe.length > 0) {
    console.warn('  被安全红线拦截的条目:');
    for (const r of res.rejectedUnsafe) {
      console.warn(`  - [${r.id}] ${r.title}: ${r.reason}`);
    }
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith('import-playbooks-review.ts');
if (isCli) {
  main().catch((err) => {
    console.error('[playbooks:import] 失败:', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

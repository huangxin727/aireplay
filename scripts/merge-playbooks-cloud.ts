import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ExcelJS from 'exceljs';
import OpenAI from 'openai';
import { isPoctOrOffDomain } from '../src/kb/poctFilter.js';

export interface RawDistilledPlaybook {
  id: string;
  clusterKey?: string;
  module: string;
  title: string;
  symptoms: string[];
  colloquialIntents: string[];
  preconditions: string[];
  diagnosticQuestions: string[];
  resolutionSteps: string[];
  escalationBoundary: string;
  frequency: number;
  sampleQuestions?: string[];
}

export interface MergedPlaybook extends RawDistilledPlaybook {
  tier: 'core' | 'edge';
  mode: 'self_service' | 'collect_then_handoff';
  mergedCount: number;
  mergedFromIds: string[];
  preservedStatus?: string;
  reviewNote?: string;
}

interface MergedOutputFile {
  generatedAt: string;
  sourceFile: string;
  model: string;
  userReviewedPreserved: number;
  stats: {
    beforeTotal: number;
    afterTotal: number;
    beforeCore: number;
    afterCore: number;
    beforeEdge: number;
    afterEdge: number;
    mergedGroupsCount: number;
    reducedCount: number;
  };
  playbooks: MergedPlaybook[];
}

const PURE_REMOTE_OR_LOGISTICS_RE =
  /远程协助|向日葵|todesk|快递|上门取件|寄回|塑封|退货退款|血球仪|计数板|加样管|试纸|孵育|POCT/i;

const COLLECT_HANDOFF_RE =
  /码上放心.{0,8}(?:入驻|对接|申请|提交)|(?:申请|开具|补开|需要)发票|开票信息|卫健.{0,8}(?:对接|资料|上报|提交)|数据迁移|表格.{0,6}导入|导入.{0,6}(?:库存|药品|表格|数据)/;

const NEW_GROUP1_DUPLICATE_RE =
  /已开通.{0,8}(?:对接|培训)|新户开通|新客户开通|开通后.{0,6}(?:对接|培训)|对接一下服务|服务已开通/;

const GROUPING_SYSTEM_PROMPT = [
  '你是光谱云诊（基层诊所 HIS SaaS）知识库去重架构师。',
  '下面给你同一业务模块、同一处理模式下的若干条候选 Playbook 摘要（带编号 index = 0..N-1）。',
  '请你判断哪些条目属于【问题本质相同、解决路径基本一致】的重复项，把它们归入同一组；真正不同的子问题必须保持独立分组（绝不要硬塞大杂烩）。',
  '特别规则：',
  '1. 如果有多条都属于“新客户已开通系统、请求对接/安排培训”（与「新群1」固定流程重复），请将它们合并为同一组。',
  '2. 相同故障的不同口语表述（如多条“打印不出来/打印机没反应/连上了打不出”、多条“码上放心怎么绑定/如何对接”、多条“采购入库修改有效期/数量”）应合并为同一组。',
  '3. 不同子功能/不同根因严禁强行合并（例如“蓝牙打印机连接”vs“处方不显示医嘱”vs“医疗收费票据针式打印机”必须分开；“采购退货”vs“新到货入库”vs“库存盘点”必须分开）。',
  '4. 每个输入编号 0..N-1 必须且只能出现一次，不得遗漏或重复。',
  '严格只输出 JSON 对象：',
  '{"groups":[{"indices":[0,3],"reason":"简短归并理由"},{"indices":[1],"reason":"独立子问题"}]}',
].join('\n');

const SYNTHESIS_SYSTEM_PROMPT = [
  '你是光谱云诊（基层诊所 HIS SaaS）知识库编审专家。',
  '下面给你一组已经判定为【本质重复】的候选 Playbook（同模块、同处理模式），请将它们综合提炼为 1 条最清晰、最完整、无冗余的标准 Playbook。',
  '严格要求：',
  '1. 只输出单个合法 JSON 对象，字段：id（4-16字中文标识）、title（10-40字标准标题）、symptoms（2-5条典型症状/报错）、colloquialIntents（4-8条最具代表性的客户口语问法）、preconditions（1-4条清晰前提/开关/权限）、diagnosticQuestions（最多2句最关键反问）、resolutionSteps（清晰、无重复的操作步骤，严禁包含“加我微信/向日葵/todesk/远程协助/帮您远程/电脑右下角接受”等违规或纯人工远程话术，也严禁编造原条目未提及的菜单或按钮）、escalationBoundary（清晰的转人工边界）。',
  '2. 严禁虚构不存在的系统功能或后台承诺。',
].join('\n');

function isEdgeOrPoctPlaybook(pb: RawDistilledPlaybook): boolean {
  const combined = `${pb.id} ${pb.title} ${(pb.symptoms ?? []).join(' ')} ${(pb.resolutionSteps ?? []).join(' ')}`;
  if (isPoctOrOffDomain(combined, pb.module)) return true;
  if (PURE_REMOTE_OR_LOGISTICS_RE.test(`${pb.id} ${pb.title}`)) return true;
  const steps = pb.resolutionSteps ?? [];
  if (
    steps.length > 0 &&
    steps.every((s) => /远程|向日葵|todesk|电脑右下角接受|快递|寄回|发我一下|帮您处理|联系售后/.test(s))
  ) {
    return true;
  }
  return false;
}

function inferHandlingMode(pb: RawDistilledPlaybook): 'self_service' | 'collect_then_handoff' {
  const text = `${pb.id} ${pb.title} ${(pb.symptoms ?? []).join(' ')} ${(pb.resolutionSteps ?? []).join(' ')}`;
  if (
    COLLECT_HANDOFF_RE.test(text) &&
    !/已入驻.{0,8}绑定|发货单导入|绑定报错|上传失败|不合规/.test(text)
  ) {
    return 'collect_then_handoff';
  }
  return 'self_service';
}

function isNewGroup1Duplicate(pb: RawDistilledPlaybook): boolean {
  const text = `${pb.id} ${pb.title} ${(pb.colloquialIntents ?? []).join(' ')}`;
  return NEW_GROUP1_DUPLICATE_RE.test(text);
}

function cleanRemotePhrases(steps: string[]): string[] {
  const cleaned = steps
    .map((s) =>
      s
        .replace(/通过远程协助（[^）]*）|远程协助|向日葵|todesk/gi, '按操作指引')
        .replace(/电脑右下角接受一下/g, '核对页面提示')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((s) => s.length >= 4 && !/^加.*微信|发我.*微信号?$/.test(s));
  return cleaned.length > 0 ? cleaned : steps;
}

function parseJsonLoose(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: number }).status;
  if (typeof status === 'number' && (status === 429 || status >= 500 || status === 408)) return true;
  const msg = String((err as { message?: string }).message ?? err).toLowerCase();
  return /429|rate limit|timeout|timed out|econnreset|etimedout|socket hang up|50[0234]|overloaded/.test(msg);
}

async function callCloudJson(
  client: OpenAI,
  baseUrl: string,
  model: string,
  systemPrompt: string,
  userPayload: string,
  maxTokens: number,
): Promise<Record<string, unknown> | null> {
  const extra =
    /(?:dashscope|maas)\.aliyuncs\.com/i.test(baseUrl) && /^(?:qwen[34]|deepseek-v4)/i.test(model)
      ? { enable_thinking: false }
      : {};

  for (let attempt = 0; attempt <= 3; attempt += 1) {
    try {
      const res = await client.chat.completions.create({
        model,
        temperature: 0.05,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPayload },
        ],
        ...extra,
      } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming);

      const content = res.choices[0]?.message?.content ?? '';
      const parsed = parseJsonLoose(content);
      if (parsed) return parsed;
      if (attempt < 2) {
        await sleep(800);
        continue;
      }
      return null;
    } catch (err) {
      if (attempt < 3 && isRetryableError(err)) {
        await sleep(1500 * 2 ** attempt + Math.floor(Math.random() * 500));
        continue;
      }
      throw err;
    }
  }
  return null;
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

interface PreservedReview {
  status?: string;
  note?: string;
}

async function readExistingExcelReviews(xlsxPath: string): Promise<Map<string, PreservedReview>> {
  const map = new Map<string, PreservedReview>();
  try {
    await fs.access(xlsxPath);
  } catch {
    return map;
  }

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsxPath);
  wb.eachSheet((sheet) => {
    const isEdge = sheet.name.includes('POCT');
    const headers = (sheet.getRow(1).values as ExcelJS.CellValue[])
      .slice(1)
      .map((v) => String(v ?? '').replace(/\s+/g, '').toLowerCase());
    const colStatus = headers.findIndex((h) => h.includes('审核状态') || h.includes('状态'));
    const colId = headers.findIndex((h) => h === 'id');
    const colNote = headers.findIndex((h) => h.includes('修改备注') || h.includes('备注'));
    if (colStatus < 0 || colId < 0) return;

    sheet.eachRow((row, rowNum) => {
      if (rowNum === 1) return;
      const status = String(row.getCell(colStatus + 1).value ?? '').trim();
      const id = String(row.getCell(colId + 1).value ?? '').trim();
      const note = colNote >= 0 ? String(row.getCell(colNote + 1).value ?? '').trim() : '';
      if (!id) return;

      const hasUserStatus = !isEdge ? Boolean(status) : Boolean(status && status !== '跳过');
      const hasUserNote = Boolean(note && note !== '建议跳过：系统已内置「新群1」标准直发流程');
      if (hasUserStatus || hasUserNote) {
        map.set(id, {
          status: hasUserStatus ? status : undefined,
          note: hasUserNote ? note : undefined,
        });
      }
    });
  });

  return map;
}

function dedupStrs(lists: Array<string[] | undefined>, maxItems: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const raw of list ?? []) {
      const s = raw.trim();
      if (!s) continue;
      const key = s.toLowerCase().replace(/[\s，,。！!？?]/g, '');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
      if (out.length >= maxItems) return out;
    }
  }
  return out;
}

function fallbackMergeGroup(
  group: RawDistilledPlaybook[],
  tier: 'core' | 'edge',
  mode: 'self_service' | 'collect_then_handoff',
): MergedPlaybook {
  const sorted = [...group].sort((a, b) => (b.frequency ?? 0) - (a.frequency ?? 0));
  const primary = sorted[0];
  return {
    ...primary,
    tier,
    mode,
    frequency: sorted.reduce((sum, x) => sum + (x.frequency ?? 0), 0),
    symptoms: dedupStrs(sorted.map((x) => x.symptoms), 5),
    colloquialIntents: dedupStrs(sorted.map((x) => x.colloquialIntents), 8),
    preconditions: dedupStrs(sorted.map((x) => x.preconditions), 4),
    diagnosticQuestions: dedupStrs(sorted.map((x) => x.diagnosticQuestions), 2),
    resolutionSteps: cleanRemotePhrases(dedupStrs(sorted.map((x) => x.resolutionSteps), 6)),
    sampleQuestions: dedupStrs(sorted.map((x) => x.sampleQuestions), 8),
    mergedCount: sorted.length,
    mergedFromIds: sorted.map((x) => x.id),
  };
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, () => worker()));
  return results;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      in: { type: 'string', default: './drafts/cloud-distilled-playbooks.json' },
      out: { type: 'string', default: './drafts/cloud-distilled-playbooks-merged.json' },
      'preserve-xlsx': { type: 'string', default: './drafts/云端蒸馏Playbook客服批审表.xlsx' },
      model: { type: 'string', default: process.env.LLM_MODEL || 'qwen3.8-max' },
      concurrency: { type: 'string', default: '5' },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const inPath = path.resolve(process.cwd(), values.in!);
  const outPath = path.resolve(process.cwd(), values.out!);
  const preserveXlsx = path.resolve(process.cwd(), values['preserve-xlsx']!);
  const model = values.model!;
  const concurrency = Math.max(1, Math.min(12, Number.parseInt(values.concurrency!, 10) || 5));
  const dryRun = Boolean(values['dry-run']);

  const rawFile = JSON.parse(await fs.readFile(inPath, 'utf8')) as { playbooks: RawDistilledPlaybook[] };
  const allPlaybooks = Array.isArray(rawFile.playbooks) ? rawFile.playbooks : [];
  const preservedReviews = await readExistingExcelReviews(preserveXlsx);

  console.log(
    `[playbooks:merge] 读取 ${allPlaybooks.length} 条蒸馏 Playbook，检测到用户已有审核记录 ${preservedReviews.size} 条`,
  );

  // 按 (tier, module, mode) 严格分桶：严禁跨模式（自助排障 vs 收料转人工）或跨核心/边缘误合并！
  interface Bucket {
    key: string;
    tier: 'core' | 'edge';
    module: string;
    mode: 'self_service' | 'collect_then_handoff';
    items: RawDistilledPlaybook[];
  }

  const bucketMap = new Map<string, Bucket>();
  const newGroup1Items: RawDistilledPlaybook[] = [];
  let filteredPoctCount = 0;

  for (const pb of allPlaybooks) {
    // 彻底过滤 POCT 检验设备/耗材/边缘非云诊条目，只聚焦纯光谱云诊 SaaS
    if (isEdgeOrPoctPlaybook(pb)) {
      filteredPoctCount += 1;
      continue;
    }
    const tier: 'core' | 'edge' = 'core';
    const mode = inferHandlingMode(pb);

    // 统一把「新群1」重复开通对接条目收归为 1 个独立桶，避免散落占视野
    if (isNewGroup1Duplicate(pb)) {
      newGroup1Items.push(pb);
      continue;
    }

    const key = `${tier}|${pb.module}|${mode}`;
    let b = bucketMap.get(key);
    if (!b) {
      b = { key, tier, module: pb.module, mode, items: [] };
      bucketMap.set(key, b);
    }
    b.items.push(pb);
  }
  console.log(`[playbooks:merge] 已彻底过滤 POCT/非云诊条目 ${filteredPoctCount} 条，剩余纯云诊 ${allPlaybooks.length - filteredPoctCount} 条`);

  // 对超大桶（如 POCT 83 条）按每批 ≤45 条拆子桶做语义聚类，避免输入过长影响精度
  const buckets: Bucket[] = [];
  for (const b of bucketMap.values()) {
    b.items.sort((a, b2) => (b2.frequency ?? 0) - (a.frequency ?? 0));
    if (b.items.length <= 60) {
      buckets.push(b);
    } else {
      const half = Math.ceil(b.items.length / 2);
      buckets.push({ ...b, key: `${b.key}#1`, items: b.items.slice(0, half) });
      buckets.push({ ...b, key: `${b.key}#2`, items: b.items.slice(half) });
    }
  }

  console.log(
    `[playbooks:merge] 分桶数=${buckets.length}（另归集「新群1」重复开通对接 ${newGroup1Items.length} 条），model=${model}`,
  );
  if (dryRun) {
    for (const b of buckets) {
      console.log(`  - ${b.key}: ${b.items.length} 条`);
    }
    return;
  }

  const baseUrl = (process.env.LLM_BASE_URL ?? '').trim();
  const apiKey = (process.env.LLM_API_KEY ?? '').trim();
  if (!baseUrl || !apiKey) {
    throw new Error('缺少 LLM_BASE_URL 或 LLM_API_KEY，请在 .env 中配置云端模型凭据');
  }
  const client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: 120_000, maxRetries: 0 });

  const startedAt = Date.now();

  // Stage A: 按分桶并发调用 qwen3.8-max 做语义分组（仅返回索引分组，数学保证 0 遗漏 0 重复）
  interface PendingGroup {
    tier: 'core' | 'edge';
    module: string;
    mode: 'self_service' | 'collect_then_handoff';
    items: RawDistilledPlaybook[];
    isNewGroup1?: boolean;
  }

  const allGroups: PendingGroup[] = [];
  if (newGroup1Items.length > 0) {
    allGroups.push({
      tier: 'core',
      module: '安装登录',
      mode: 'self_service',
      items: newGroup1Items.sort((a, b) => (b.frequency ?? 0) - (a.frequency ?? 0)),
      isNewGroup1: true,
    });
  }

  const stageAResults = await runPool(buckets, concurrency, async (bucket) => {
    if (bucket.items.length <= 1) {
      return bucket.items.map((item) => ({
        tier: bucket.tier,
        module: bucket.module,
        mode: bucket.mode,
        items: [item],
      }));
    }

    const summaryList = bucket.items.map((pb, idx) => ({
      index: idx,
      id: pb.id,
      freq: pb.frequency,
      title: pb.title,
      symptoms: (pb.symptoms ?? []).slice(0, 3),
      stepsPreview: (pb.resolutionSteps ?? []).slice(0, 3).map((s) => s.slice(0, 60)),
    }));

    const userPayload = JSON.stringify(
      {
        module: bucket.module,
        handlingMode: bucket.mode === 'collect_then_handoff' ? '收料转人工' : '自助排障',
        count: bucket.items.length,
        items: summaryList,
      },
      null,
      2,
    );

    const parsed = await callCloudJson(client, baseUrl, model, GROUPING_SYSTEM_PROMPT, userPayload, 3072);
    const rawGroups = Array.isArray(parsed?.groups) ? (parsed.groups as Array<{ indices?: unknown }>) : [];

    const assigned = new Set<number>();
    const outGroups: PendingGroup[] = [];

    for (const g of rawGroups) {
      if (!Array.isArray(g?.indices)) continue;
      const validIdx: number[] = [];
      for (const n of g.indices) {
        if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < bucket.items.length && !assigned.has(n)) {
          assigned.add(n);
          validIdx.push(n);
        }
      }
      if (validIdx.length > 0) {
        outGroups.push({
          tier: bucket.tier,
          module: bucket.module,
          mode: bucket.mode,
          items: validIdx.map((i) => bucket.items[i]),
        });
      }
    }

    // 数学兜底：任何模型遗漏的 index 自动保留为单条，绝不丢数据
    for (let i = 0; i < bucket.items.length; i += 1) {
      if (!assigned.has(i)) {
        outGroups.push({
          tier: bucket.tier,
          module: bucket.module,
          mode: bucket.mode,
          items: [bucket.items[i]],
        });
      }
    }

    console.log(
      `  [StageA] ${bucket.key}: ${bucket.items.length} 条 -> ${outGroups.length} 组（合并掉 ${bucket.items.length - outGroups.length} 条重复）`,
    );
    return outGroups;
  });

  for (const list of stageAResults) allGroups.push(...list);

  const multiGroups = allGroups.filter((g) => g.items.length >= 2);
  const singleGroups = allGroups.filter((g) => g.items.length === 1);
  console.log(
    `[playbooks:merge] Stage A 完成 (${Math.round((Date.now() - startedAt) / 1000)}s): 共 ${allGroups.length} 组（需综合合并 ${multiGroups.length} 组，保持独立 ${singleGroups.length} 条）`,
  );

  // Stage B: 并发综合提炼所有多条合并组（concurrency 6）
  const synthesizedMulti = await runPool(multiGroups, Math.max(concurrency, 6), async (grp) => {
    const base = fallbackMergeGroup(grp.items, grp.tier, grp.mode);
    const payload = JSON.stringify(
      {
        module: grp.module,
        handlingMode: grp.mode === 'collect_then_handoff' ? '收料转人工' : '自助排障',
        duplicateItems: grp.items.map((x) => ({
          id: x.id,
          frequency: x.frequency,
          title: x.title,
          symptoms: x.symptoms,
          colloquialIntents: x.colloquialIntents,
          preconditions: x.preconditions,
          diagnosticQuestions: x.diagnosticQuestions,
          resolutionSteps: x.resolutionSteps,
          escalationBoundary: x.escalationBoundary,
        })),
      },
      null,
      2,
    );

    try {
      const parsed = await callCloudJson(client, baseUrl, model, SYNTHESIS_SYSTEM_PROMPT, payload, 1500);
      if (parsed) {
        const toStrArr = (v: unknown): string[] =>
          Array.isArray(v)
            ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
            : [];
        const title = String(parsed.title ?? '').trim();
        const steps = cleanRemotePhrases(toStrArr(parsed.resolutionSteps));
        if (title && steps.length > 0) {
          return {
            ...base,
            id: String(parsed.id ?? base.id).trim() || base.id,
            title,
            symptoms: toStrArr(parsed.symptoms).length > 0 ? toStrArr(parsed.symptoms).slice(0, 5) : base.symptoms,
            colloquialIntents:
              toStrArr(parsed.colloquialIntents).length > 0
                ? toStrArr(parsed.colloquialIntents).slice(0, 8)
                : base.colloquialIntents,
            preconditions:
              toStrArr(parsed.preconditions).length > 0
                ? toStrArr(parsed.preconditions).slice(0, 4)
                : base.preconditions,
            diagnosticQuestions: toStrArr(parsed.diagnosticQuestions).slice(0, 2),
            resolutionSteps: steps,
            escalationBoundary: String(parsed.escalationBoundary ?? '').trim() || base.escalationBoundary,
            reviewNote: grp.isNewGroup1 ? '建议跳过：系统已内置「新群1」标准直发流程' : undefined,
          };
        }
      }
    } catch (err) {
      console.warn(
        `  [StageB] 合并组(${base.id})模型调用失败，降级规则合并:`,
        err instanceof Error ? err.message : String(err),
      );
    }

    return {
      ...base,
      reviewNote: grp.isNewGroup1 ? '建议跳过：系统已内置「新群1」标准直发流程' : undefined,
    };
  });

  const singleResults: MergedPlaybook[] = singleGroups.map((grp) => {
    const item = grp.items[0];
    return {
      ...item,
      resolutionSteps: cleanRemotePhrases(item.resolutionSteps ?? []),
      tier: grp.tier,
      mode: grp.mode,
      mergedCount: 1,
      mergedFromIds: [item.id],
      reviewNote: grp.isNewGroup1 ? '建议跳过：系统已内置「新群1」标准直发流程' : undefined,
    };
  });

  // 合并结果，再按「处理模式」做一次跨模块二次语义去重（消除如码上放心跨医保/库存、AI开通跨账号/问诊等残余重复）
  const firstPassMerged = [...synthesizedMulti, ...singleResults].sort((a, b) => (b.frequency ?? 0) - (a.frequency ?? 0));
  const byMode = new Map<'self_service' | 'collect_then_handoff', MergedPlaybook[]>();
  for (const pb of firstPassMerged) {
    const list = byMode.get(pb.mode) ?? [];
    list.push(pb);
    byMode.set(pb.mode, list);
  }

  const allMerged: MergedPlaybook[] = [];
  for (const [mode, list] of byMode.entries()) {
    if (list.length <= 2) {
      allMerged.push(...list);
      continue;
    }
    const payload = JSON.stringify(
      {
        crossModulePass: true,
        handlingMode: mode === 'collect_then_handoff' ? '收料转人工' : '自助排障',
        items: list.map((pb, idx) => ({
          index: idx,
          module: pb.module,
          id: pb.id,
          freq: pb.frequency,
          title: pb.title,
          stepsPreview: (pb.resolutionSteps ?? []).slice(0, 3).map((s) => s.slice(0, 60)),
        })),
      },
      null,
      2,
    );
    const parsed = await callCloudJson(client, baseUrl, model, GROUPING_SYSTEM_PROMPT, payload, 3072);
    const groups = Array.isArray(parsed?.groups) ? (parsed.groups as Array<{ indices?: unknown }>) : [];
    const seen = new Set<number>();
    const crossClusters: MergedPlaybook[][] = [];
    for (const g of groups) {
      if (!Array.isArray(g?.indices)) continue;
      const picked: MergedPlaybook[] = [];
      for (const n of g.indices) {
        if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < list.length && !seen.has(n)) {
          seen.add(n);
          picked.push(list[n]);
        }
      }
      if (picked.length > 0) crossClusters.push(picked);
    }
    for (let i = 0; i < list.length; i += 1) {
      if (!seen.has(i)) crossClusters.push([list[i]]);
    }

    const crossMerged = await runPool(crossClusters, concurrency, async (grp) => {
      if (grp.length === 1) return grp[0];
      const base = fallbackMergeGroup(grp, 'core', mode);
      base.mergedCount = grp.reduce((s, x) => s + (x.mergedCount ?? 1), 0);
      base.mergedFromIds = grp.flatMap((x) => x.mergedFromIds ?? [x.id]);
      const notes = Array.from(new Set(grp.map((x) => x.reviewNote).filter(Boolean)));
      base.reviewNote = notes.length > 0 ? notes.join('；') : undefined;
      return base;
    });
    allMerged.push(...crossMerged);
  }
  allMerged.sort((a, b) => (b.frequency ?? 0) - (a.frequency ?? 0));
  const usedIds = new Set<string>();
  let userReviewedPreserved = 0;

  for (const pb of allMerged) {
    if (usedIds.has(pb.id)) {
      let suffix = 2;
      while (usedIds.has(`${pb.id}_${suffix}`)) suffix += 1;
      pb.id = `${pb.id}_${suffix}`;
    }
    usedIds.add(pb.id);

    // 若来源任一原条在原表中有用户已审状态或自定义备注，自动继承保留
    const inheritedStatuses: string[] = [];
    const inheritedNotes: string[] = [];
    for (const origId of pb.mergedFromIds) {
      const prev = preservedReviews.get(origId);
      if (!prev) continue;
      if (prev.status && !inheritedStatuses.includes(prev.status)) inheritedStatuses.push(prev.status);
      if (prev.note && !inheritedNotes.includes(prev.note)) inheritedNotes.push(prev.note);
    }
    if (inheritedStatuses.length > 0) {
      pb.preservedStatus = inheritedStatuses[0];
      userReviewedPreserved += 1;
    }
    if (inheritedNotes.length > 0) {
      pb.reviewNote = [pb.reviewNote, ...inheritedNotes].filter(Boolean).join('；');
    }
  }

  const beforeCore = allPlaybooks.filter((p) => !isEdgeOrPoctPlaybook(p)).length;
  const beforeEdge = allPlaybooks.length - beforeCore;
  const afterCore = allMerged.filter((p) => p.tier === 'core').length;
  const afterEdge = allMerged.filter((p) => p.tier === 'edge').length;

  const output: MergedOutputFile = {
    generatedAt: new Date().toISOString(),
    sourceFile: path.basename(inPath),
    model,
    userReviewedPreserved,
    stats: {
      beforeTotal: allPlaybooks.length,
      afterTotal: allMerged.length,
      beforeCore,
      afterCore,
      beforeEdge,
      afterEdge,
      mergedGroupsCount: multiGroups.length,
      reducedCount: allPlaybooks.length - allMerged.length,
    },
    playbooks: allMerged,
  };

  await atomicWrite(outPath, JSON.stringify(output, null, 2) + '\n');
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  console.log(
    `\n[playbooks:merge] 完成 (${elapsed}s)！总条数 ${output.stats.beforeTotal} -> ${output.stats.afterTotal}（核心云诊 ${beforeCore} -> ${afterCore}，POCT/边缘 ${beforeEdge} -> ${afterEdge}，净减少 ${output.stats.reducedCount} 条重复） -> ${outPath}`,
  );
}

main().catch((err) => {
  console.error('[playbooks:merge] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

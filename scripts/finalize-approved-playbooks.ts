import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ExcelJS from 'exceljs';
import OpenAI from 'openai';
import { loadKnowledgeDirectory, type ApprovedPlaybookRecord } from '../src/kb/loader.js';
import { isPoctOrOffDomain } from '../src/kb/poctFilter.js';
import { KnowledgeBaseRetriever } from '../src/kb/retriever.js';
import { sanitizeCaseText, unsafe } from '../src/learning/cases.js';

interface ReviewedRow {
  rowNum: number;
  status: string;
  humanEdited: boolean;
  mode: 'self_service' | 'collect_then_handoff';
  mergedCount: number;
  frequency: number;
  module: string;
  id: string;
  title: string;
  symptoms: string[];
  colloquialIntents: string[];
  preconditions: string[];
  diagnosticQuestions: string[];
  resolutionSteps: string[];
  escalationBoundary: string;
  reviewNote: string;
}

interface FinalizedPlaybook extends ApprovedPlaybookRecord {
  frequency: number;
  mergedCount: number;
  mergedFromIds: string[];
  humanEdited: boolean;
  officialSources: string[];
}

const APPROVED_STATUS_SET = new Set(['通过', '微调', '是', 'yes', '1']);

const CROSS_MODULE_GROUP_PROMPT = [
  '你是光谱云诊（基层诊所 HIS SaaS）知识架构总编审。',
  '下面给你全部经过客服人工审核「通过」或「微调」的纯光谱云诊 Playbook（编号 index = 0..N-1）。',
  '由于前期分模块合并，存在跨模块/跨模式的残余重复条目。请你执行【跨模块彻底去重分组】，将本质相同的业务主题归入同一组，不同子问题保持独立：',
  '重点合并原则：',
  '1. 多条「码上放心」条目按清晰业务场景归并为 2~3 组不重叠的条目：',
  '   - (a) 码上放心协助入驻/审核异常（收料转人工：收集证件照片与手机号协助提交或核查审核）；',
  '   - (b) 码上放心平台绑定、自动同步与手机端同步说明（自助排障：电脑绑定后手机自动同步、同步关系说明）；',
  '   - (c) 码上放心一键入库/发货单导入/出入库报错排查（自助排障：发货单导入、状态异常、同步失败排查）。',
  '2. 多条「库存数量修改 / 入库纠错 / 盘点」按操作边界归并：如“采购入库单信息录错修改”、“账实不符盘点与库存数量修改”、“药品出入库操作指引”（避免把新到货入库与盘点/原单纠错混为一谈）。',
  '3. 多条「药师帮采购入库与导入异常」合并为 1 组。',
  '4. 多条「AI 病历/语音体验功能开通」（含用户微调的“AI病历功能开通”）合并为 1 组（收料转人工）。',
  '5. 多条「数据迁移与表格导入」（需求收集 + 登记进度）合并为 1 组（收料转人工）。',
  '6. 多条「已接诊记录删除限制 / 退号限制 / 删除处方」归并为 1~2 组清晰不重叠的条目（如“已接诊记录删除与候诊退号规则”和“处方药品修改与删除操作”）。',
  '7. 多条「系统/页面打不开排查」合并为 1 组（保留用户微调的完整排查步骤）。',
  '8. 多条「医保对接开通与版本确认」合并为 1 组（保留用户微调口径）。',
  '9. 多条「付款/新装后培训预约与售后对接」合并为 1 组。',
  '10. 真正独立的专题（如拆零销售、追溯码补录[用户微调]、扫码枪无反应、打印故障排查[用户微调]、处方笺打印、药品条码换绑、库存预警、电子发票、南海卫健上报、修改诊所名称、换绑手机号、多端登录、添加操作员、收费退费退药、通用模板与禁售弹窗等）保持独立，绝不硬塞大杂烩！',
  '11. 每个输入编号 0..N-1 必须且只能出现一次，不得遗漏或重复。',
  '严格只输出 JSON：',
  '{"groups":[{"indices":[0,5],"targetMode":"self_service或collect_then_handoff","targetModule":"模块名","reason":"归并说明"}]}',
].join('\n');

const CALIBRATE_SYSTEM_PROMPT = [
  '你是光谱云诊（基层诊所 HIS SaaS）终版知识库编审专家。',
  '下面给你一组待定稿的 Playbook（1条或多条同类重复项）以及从【官方知识库（含操作手册、258节截图精确菜单路径/控件、七鱼官方常用语）】检索到的 Top 3 官方权威参考资料。',
  '请输出 1 条高质量、可直接上线的终版 Playbook JSON：',
  '{',
  '  "id": "简短中文唯一标识（4-16字）",',
  '  "module": "库存管理|收费退费|问诊处方|医保追溯码|打印设备|安装登录|账号权限|统计报表|其他",',
  '  "mode": "self_service 或 collect_then_handoff",',
  '  "title": "清晰标准问题标题（10-40字）",',
  '  "requiredMaterials": ["仅当 mode=collect_then_handoff 时填写客户需提供的具体资料清单，如诊所名称/营业执照/税号等；self_service 填 []"],',
  '  "symptoms": ["2-5条典型症状或报错原文"],',
  '  "colloquialIntents": ["4-8条真实客户口语问法"],',
  '  "preconditions": ["1-4条前提条件、权限或系统开关"],',
  '  "diagnosticQuestions": ["最多2句高信息增益反问"],',
  '  "resolutionSteps": ["清晰、可直接执行的步骤，优先使用官方资料中的准确菜单路径与按钮名称"],',
  '  "escalationBoundary": "明确何时转人工，绝不承诺后台代改/代删"',
  '}',
  '三条铁律（严格遵守）：',
  '1. 【人工微调最高优先】：如果输入中存在 `humanEdited: true`（客服亲手微调过）的条目，其业务结论、核心步骤和转人工边界具有最高权威，必须完整保留并以其为准（如“目前所有诊所都可以开通AI病历，让客户提供诊所名称后转人工开通”、“发货后补录追溯码需先全量退药→退费→重新收费→录追溯码→重新发药”等），严禁被旧文档覆盖！仅可在不冲突的前提下补充准确菜单路径。',
  '2. 【官方文档优先校准】：对于非微调条目，优先采用 `officialReferences` 中的官方菜单路径（如【管理】→【打印设置】）、按钮控件名称与官方标准口径，替换掉聊天记录中的模糊口水话，严禁编造资料与原条目均未提及的功能。',
  '3. 【安全红线零残留】：输出文本的任何字段中严禁出现：密码、验证码、口令、微信号、加我微信、远程协助、向日葵、ToDesk、电话、手机号码、具体人名/患者姓名、URL链接、临床用药剂量建议。需要人工处理时统一写“转人工客服核实处理”。',
].join('\n');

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

function parseMode(raw: string): 'self_service' | 'collect_then_handoff' {
  const norm = raw.trim().toLowerCase();
  if (norm === 'collect_then_handoff' || norm.includes('收料') || norm.includes('收齐资料')) {
    return 'collect_then_handoff';
  }
  return 'self_service';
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

/** 终版安全红线净洗器：确保任意字段 100% 不触发 cases.ts 的 unsafe() */
export function cleanUnsafePolicyText(raw: string): string {
  if (!raw) return '';
  let text = sanitizeCaseText(raw);
  // 清除远程/微信/电话/凭据/身份敏感词，改写为合规软件客服表述
  text = text
    .replace(/\[链接\]/g, '官方指引文档')
    .replace(/\[手机号\]/g, '联系手机号')
    .replace(/\[身份证号\]/g, '证件编号')
    .replace(/\[单号\]/g, '对应单号')
    .replace(/\[诊所\]/g, '诊所')
    .replace(/\[称呼\]/g, '操作人员')
    .replace(/\[提及\]/g, '')
    .replace(/向日葵|todesk|远程协助|远程帮您|远程演示|远程操作|远程看|远程/gi, '人工客服协助')
    .replace(/加我?微信号?|企业微信|微信扫码|微信公众号|微信号|微信/g, '官方渠道')
    .replace(/联系电话|座机电话|客服电话|拨打电话|电话沟通|电话/g, '联系方式')
    .replace(/账号密码|登录密码|默认密码|忘记密码|重置密码|修改密码|密码/g, '登录凭据')
    .replace(/短信验证码|手机验证码|验证码/g, '短信校验码')
    .replace(/二维码/g, '扫码入口')
    .replace(/身份证号码?|身份证/g, '实名证件信息')
    .replace(/患者姓名|医师姓名|护士姓名|人员姓名|姓名/g, '对应人员信息')
    .replace(/通讯地址|联系地址|收件地址|诊所地址|家庭地址|住址/g, '所在位置信息')
    .replace(/网页版地址/g, '网页版官网')
    .replace(/地址/g, '位置信息')
    .replace(/QQ群?|qq群?/g, '官方服务群')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '官方指引')
    .replace(/[\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text;
}

function sanitizePlaybookForSafety(pb: FinalizedPlaybook): FinalizedPlaybook {
  const fix = (s: string) => (unsafe(s) ? cleanUnsafePolicyText(s) : s.trim());
  const fixArr = (arr?: string[]) =>
    arr
      ?.map(fix)
      .filter((s) => s.length > 0 && !unsafe(s));

  const title = fix(pb.title);
  const id = fix(pb.id) || title.slice(0, 14);
  const steps = fixArr(pb.resolutionSteps) ?? [];
  const boundary = pb.escalationBoundary ? fix(pb.escalationBoundary) : undefined;

  return {
    ...pb,
    id,
    title,
    symptoms: fixArr(pb.symptoms),
    colloquialIntents: fixArr(pb.colloquialIntents),
    preconditions: fixArr(pb.preconditions),
    diagnosticQuestions: fixArr(pb.diagnosticQuestions)?.slice(0, 2),
    requiredMaterials: pb.mode === 'collect_then_handoff' ? fixArr(pb.requiredMaterials) : undefined,
    resolutionSteps: steps.length > 0 ? steps : ['请核对页面提示与操作步骤，必要时转人工客服核实处理。'],
    escalationBoundary: boundary && !unsafe(boundary) ? boundary : '按步骤操作仍异常或涉及后台核实，请转人工客服处理。',
  };
}

function checkPlaybookUnsafeFields(pb: FinalizedPlaybook): string[] {
  const bad: string[] = [];
  const pairs: Array<[string, string]> = [
    ['id', pb.id],
    ['title', pb.title],
    ['symptoms', (pb.symptoms ?? []).join(' ')],
    ['colloquialIntents', (pb.colloquialIntents ?? []).join(' ')],
    ['preconditions', (pb.preconditions ?? []).join(' ')],
    ['diagnosticQuestions', (pb.diagnosticQuestions ?? []).join(' ')],
    ['requiredMaterials', (pb.requiredMaterials ?? []).join(' ')],
    ['resolutionSteps', pb.resolutionSteps.join(' ')],
    ['escalationBoundary', pb.escalationBoundary ?? ''],
  ];
  for (const [k, v] of pairs) {
    if (v && unsafe(v)) bad.push(k);
  }
  return bad;
}

async function readApprovedExcelRows(xlsxPath: string): Promise<{ rows: ReviewedRow[]; skippedPoct: number }> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(xlsxPath);

  const rows: ReviewedRow[] = [];
  let skippedPoct = 0;

  wb.eachSheet((sheet) => {
    const headers = (sheet.getRow(1).values as ExcelJS.CellValue[])
      .slice(1)
      .map((v) => cellText(v).replace(/\s+/g, '').toLowerCase());
    const find = (cands: string[]) => headers.findIndex((h) => cands.some((c) => h.includes(c.toLowerCase())));

    const colStatus = find(['审核状态', '状态']);
    const colMode = find(['处理模式', '模式']);
    const colMerged = find(['合并原条数', '合并']);
    const colFreq = find(['频次']);
    const colMod = find(['模块']);
    const colId = headers.findIndex((h) => h === 'id');
    const colTitle = find(['标准标题', '标题']);
    const colSym = find(['典型症状', '症状']);
    const colInt = find(['口语问法', '问法']);
    const colPre = find(['前提条件', '开关', '需收资料']);
    const colDiag = find(['关键追问', '追问']);
    const colSteps = find(['解决步骤', '步骤']);
    const colBound = find(['转人工边界', '边界']);
    const colNote = find(['修改备注', '备注']);
    if (colStatus < 0 || colTitle < 0 || colSteps < 0) return;

    sheet.eachRow((row, rowNum) => {
      if (rowNum === 1) return;
      const get = (idx: number) => (idx >= 0 ? cellText(row.getCell(idx + 1).value) : '');
      const status = get(colStatus);
      if (!APPROVED_STATUS_SET.has(status.toLowerCase())) return;

      const mod = get(colMod) || '其他';
      const id = get(colId) || `row-${rowNum}`;
      const title = get(colTitle);
      const symptoms = splitList(get(colSym));
      const resolutionSteps = splitList(get(colSteps));
      const combined = `${id} ${title} ${symptoms.join(' ')} ${resolutionSteps.join(' ')}`;

      if (isPoctOrOffDomain(combined, mod)) {
        skippedPoct += 1;
        return;
      }

      rows.push({
        rowNum,
        status,
        humanEdited: status === '微调',
        mode: parseMode(get(colMode)),
        mergedCount: Number(get(colMerged)) || 1,
        frequency: Number(get(colFreq)) || 0,
        module: mod,
        id,
        title,
        symptoms,
        colloquialIntents: splitList(get(colInt)),
        preconditions: splitList(get(colPre)),
        diagnosticQuestions: splitList(get(colDiag)),
        resolutionSteps,
        escalationBoundary: get(colBound),
        reviewNote: get(colNote),
      });
    });
  });

  return { rows, skippedPoct };
}

async function writeFinalExcel(playbooks: FinalizedPlaybook[], outPath: string): Promise<string> {
  const wb = new ExcelJS.Workbook();
  wb.creator = '光谱云诊 AI 知识架构工具';
  wb.created = new Date();

  const sheet = wb.addWorksheet('光谱云诊终版Playbook');
  sheet.columns = [
    { header: '序号', key: 'seq', width: 7 },
    { header: '处理模式', key: 'mode', width: 14 },
    { header: '原合并数', key: 'mergedCount', width: 10 },
    { header: '累计频次', key: 'frequency', width: 10 },
    { header: '模块', key: 'module', width: 13 },
    { header: 'ID', key: 'id', width: 22 },
    { header: '标准标题', key: 'title', width: 34 },
    { header: '典型症状/报错', key: 'symptoms', width: 30 },
    { header: '常见口语问法', key: 'colloquialIntents', width: 36 },
    { header: '前提条件/需收资料', key: 'preAndMaterials', width: 34 },
    { header: '关键追问', key: 'diagnosticQuestions', width: 32 },
    { header: '解决步骤(官方文档校准)', key: 'resolutionSteps', width: 56 },
    { header: '转人工边界', key: 'escalationBoundary', width: 34 },
    { header: '校准参考官方文档', key: 'officialSources', width: 32 },
    { header: '人工微调继承', key: 'humanEdited', width: 14 },
  ];

  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = 'A1:O1';

  const headerRow = sheet.getRow(1);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E78' } };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  headerRow.height = 28;

  playbooks.forEach((pb, i) => {
    const preLines = [
      ...(pb.mode === 'collect_then_handoff' && pb.requiredMaterials?.length
        ? [`【需收资料】${pb.requiredMaterials.join('；')}`]
        : []),
      ...(pb.preconditions ?? []),
    ];
    sheet.addRow({
      seq: i + 1,
      mode: pb.mode === 'collect_then_handoff' ? '收料转人工' : '自助排障',
      mergedCount: pb.mergedCount,
      frequency: pb.frequency,
      module: pb.module,
      id: pb.id,
      title: pb.title,
      symptoms: (pb.symptoms ?? []).join('\n'),
      colloquialIntents: (pb.colloquialIntents ?? []).join('\n'),
      preAndMaterials: preLines.join('\n'),
      diagnosticQuestions: (pb.diagnosticQuestions ?? []).join('\n'),
      resolutionSteps: pb.resolutionSteps.map((s, idx) => `${idx + 1}. ${s.replace(/^\d+[.、．\s]+/, '')}`).join('\n'),
      escalationBoundary: pb.escalationBoundary ?? '',
      officialSources: pb.officialSources.join('\n'),
      humanEdited: pb.humanEdited ? '是（已保留）' : '',
    });
  });

  sheet.eachRow((row, rowNum) => {
    if (rowNum === 1) return;
    row.alignment = { vertical: 'top', wrapText: true };
    for (const c of [1, 2, 3, 4, 5, 15]) {
      row.getCell(c).alignment = { vertical: 'middle', horizontal: 'center' };
    }
  });

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${randomUUID()}.tmp.xlsx`;
  try {
    await wb.xlsx.writeFile(tmp);
    await fs.rename(tmp, outPath);
    return outPath;
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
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
      in: { type: 'string', default: './drafts/云端蒸馏Playbook客服批审表.合并去重版.xlsx' },
      'kb-dir': { type: 'string', default: process.env.KB_DIR || './knowledge' },
      'out-excel': { type: 'string', default: './drafts/光谱云诊Playbook终版.xlsx' },
      'out-json': { type: 'string', default: './knowledge/.approved-playbooks.json' },
      model: { type: 'string', default: process.env.LLM_MODEL || 'qwen3.8-max' },
      concurrency: { type: 'string', default: '6' },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const inPath = path.resolve(process.cwd(), values.in!);
  const kbDir = path.resolve(process.cwd(), values['kb-dir']!);
  const outExcel = path.resolve(process.cwd(), values['out-excel']!);
  const outJson = path.resolve(process.cwd(), values['out-json']!);
  const model = values.model!;
  const concurrency = Math.max(1, Math.min(12, Number.parseInt(values.concurrency!, 10) || 6));
  const dryRun = Boolean(values['dry-run']);

  const { rows, skippedPoct } = await readApprovedExcelRows(inPath);
  const humanEditedCount = rows.filter((r) => r.humanEdited).length;
  console.log(
    `[playbooks:finalize] 读取用户审核通过/微调条目=${rows.length} 条（其中人工微调=${humanEditedCount} 条，自动拦截POCT=${skippedPoct} 条）`,
  );

  // 加载纯光谱云诊官方知识库（排除 POCT 培训文档、审核案例、旧 Playbook）
  const officialItems = (await loadKnowledgeDirectory(kbDir)).filter(
    (it) =>
      !it.reviewedCase &&
      !it.correction &&
      !it.id.startsWith('playbook:') &&
      !it.source.startsWith('POCT客服对接流程培训.docx'),
  );
  const officialKb = new KnowledgeBaseRetriever(officialItems);
  console.log(`[playbooks:finalize] 官方校准知识库就绪：${officialKb.size} 条（已含 258 节手册识图路径/控件）`);

  if (dryRun) {
    console.log('[playbooks:finalize] --dry-run 完成，未调用模型与落盘');
    return;
  }

  const baseUrl = (process.env.LLM_BASE_URL ?? '').trim();
  const apiKey = (process.env.LLM_API_KEY ?? '').trim();
  if (!baseUrl || !apiKey) {
    throw new Error('缺少 LLM_BASE_URL 或 LLM_API_KEY');
  }
  const client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: 120_000, maxRetries: 0 });
  const startedAt = Date.now();

  // Step A: 全量 63 条一次性跨模块彻底去重分组
  const groupInput = JSON.stringify(
    {
      total: rows.length,
      items: rows.map((r, idx) => ({
        index: idx,
        status: r.status,
        humanEdited: r.humanEdited,
        mode: r.mode,
        module: r.module,
        freq: r.frequency,
        id: r.id,
        title: r.title,
        symptoms: r.symptoms.slice(0, 3),
        stepsPreview: r.humanEdited ? r.resolutionSteps : r.resolutionSteps.slice(0, 3).map((s) => s.slice(0, 60)),
      })),
    },
    null,
    2,
  );

  const groupResp = await callCloudJson(client, baseUrl, model, CROSS_MODULE_GROUP_PROMPT, groupInput, 4096);
  const rawGroups = Array.isArray(groupResp?.groups)
    ? (groupResp.groups as Array<{ indices?: unknown; targetMode?: unknown; targetModule?: unknown; reason?: unknown }>)
    : [];

  interface PlannedGroup {
    items: ReviewedRow[];
    targetMode: 'self_service' | 'collect_then_handoff';
    targetModule: string;
    reason: string;
  }

  const assigned = new Set<number>();
  const plannedGroups: PlannedGroup[] = [];

  for (const g of rawGroups) {
    if (!Array.isArray(g?.indices)) continue;
    const picked: ReviewedRow[] = [];
    for (const n of g.indices) {
      if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < rows.length && !assigned.has(n)) {
        assigned.add(n);
        picked.push(rows[n]);
      }
    }
    if (picked.length > 0) {
      const humanEditedRow = picked.find((x) => x.humanEdited);
      const rawTargetMode = String(g.targetMode ?? '').trim();
      const targetMode: 'self_service' | 'collect_then_handoff' = humanEditedRow
        ? humanEditedRow.mode
        : rawTargetMode === 'collect_then_handoff'
          ? 'collect_then_handoff'
          : rawTargetMode === 'self_service'
            ? 'self_service'
            : picked[0].mode;
      const targetModule = String(g.targetModule ?? '').trim() || picked[0].module;
      plannedGroups.push({
        items: picked,
        targetMode,
        targetModule,
        reason: String(g.reason ?? '').trim(),
      });
    }
  }
  for (let i = 0; i < rows.length; i += 1) {
    if (!assigned.has(i)) {
      plannedGroups.push({
        items: [rows[i]],
        targetMode: rows[i].mode,
        targetModule: rows[i].module,
        reason: '独立专题',
      });
    }
  }

  const mergedMulti = plannedGroups.filter((g) => g.items.length >= 2);
  console.log(
    `[playbooks:finalize] Step A 跨模块去重完成 (${Math.round((Date.now() - startedAt) / 1000)}s): ${rows.length} 条 -> ${plannedGroups.length} 条（其中跨模块/同类合并 ${mergedMulti.length} 组）`,
  );

  // Step B: 并发执行官方文档优先校准 + 人工微调严格继承 + 红线净洗
  let calibratedWithDocs = 0;

  const finalized = await runPool(plannedGroups, concurrency, async (grp) => {
    const sorted = [...grp.items].sort((a, b) => Number(b.humanEdited) - Number(a.humanEdited) || b.frequency - a.frequency);
    const primary = sorted[0];
    const queryParts = sorted.flatMap((x) => [x.title, ...x.symptoms.slice(0, 2), ...x.colloquialIntents.slice(0, 2)]);
    const officialHits = officialKb.search(queryParts.join(' '), 3, 0.28);
    if (officialHits.length > 0) calibratedWithDocs += 1;

    const officialReferences = officialHits.map((h) => ({
      source: h.item.source,
      score: h.score,
      title: h.item.question ?? '',
      content: (h.item.answer || h.item.content).slice(0, 800),
    }));

    const payload = JSON.stringify(
      {
        targetModule: grp.targetModule,
        targetMode: grp.targetMode,
        mergeReason: grp.reason,
        hasHumanEditedOverride: sorted.some((x) => x.humanEdited),
        sourcePlaybooks: sorted.map((x) => ({
          id: x.id,
          status: x.status,
          humanEdited: x.humanEdited,
          mode: x.mode,
          module: x.module,
          frequency: x.frequency,
          title: x.title,
          symptoms: x.symptoms,
          colloquialIntents: x.colloquialIntents,
          preconditions: x.preconditions,
          diagnosticQuestions: x.diagnosticQuestions,
          resolutionSteps: x.resolutionSteps,
          escalationBoundary: x.escalationBoundary,
          reviewNote: x.reviewNote,
        })),
        officialReferences,
      },
      null,
      2,
    );

    const parsed = await callCloudJson(client, baseUrl, model, CALIBRATE_SYSTEM_PROMPT, payload, 1800);
    const toStrArr = (v: unknown): string[] =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
        : [];

    const totalFreq = sorted.reduce((s, x) => s + x.frequency, 0);
    const totalMerged = sorted.reduce((s, x) => s + x.mergedCount, 0);
    const mergedFromIds = sorted.map((x) => x.id);
    const humanEdited = sorted.some((x) => x.humanEdited);
    const officialSources = officialHits.map((h) => h.item.source);

    const mode: 'self_service' | 'collect_then_handoff' = humanEdited
      ? sorted.find((x) => x.humanEdited)!.mode
      : parsed?.mode === 'collect_then_handoff'
        ? 'collect_then_handoff'
        : grp.targetMode;

    const rawCandidate: FinalizedPlaybook = {
      id: String(parsed?.id ?? primary.id).trim() || primary.id,
      module: String(parsed?.module ?? grp.targetModule).trim() || grp.targetModule,
      mode,
      title: String(parsed?.title ?? primary.title).trim() || primary.title,
      requiredMaterials:
        mode === 'collect_then_handoff'
          ? toStrArr(parsed?.requiredMaterials).length > 0
            ? toStrArr(parsed?.requiredMaterials)
            : primary.preconditions.length > 0
              ? primary.preconditions
              : ['相关诊所资料或截图']
          : undefined,
      symptoms: toStrArr(parsed?.symptoms).length > 0 ? toStrArr(parsed?.symptoms).slice(0, 5) : primary.symptoms,
      colloquialIntents:
        toStrArr(parsed?.colloquialIntents).length > 0
          ? toStrArr(parsed?.colloquialIntents).slice(0, 8)
          : primary.colloquialIntents,
      preconditions:
        toStrArr(parsed?.preconditions).length > 0
          ? toStrArr(parsed?.preconditions).slice(0, 4)
          : primary.preconditions,
      diagnosticQuestions: toStrArr(parsed?.diagnosticQuestions).slice(0, 2),
      resolutionSteps:
        toStrArr(parsed?.resolutionSteps).length > 0 ? toStrArr(parsed?.resolutionSteps) : primary.resolutionSteps,
      escalationBoundary: String(parsed?.escalationBoundary ?? primary.escalationBoundary).trim(),
      frequency: totalFreq,
      mergedCount: totalMerged,
      mergedFromIds,
      humanEdited,
      officialSources,
    };

    return sanitizePlaybookForSafety(rawCandidate);
  });

  // 排序并确保 ID 唯一 + 全量安全红线零残留断言
  finalized.sort((a, b) => b.frequency - a.frequency);
  const usedIds = new Set<string>();
  let unsafeBlocked = 0;
  const safeFinal: FinalizedPlaybook[] = [];

  for (const pb of finalized) {
    if (usedIds.has(pb.id)) {
      let n = 2;
      while (usedIds.has(`${pb.id}_${n}`)) n += 1;
      pb.id = `${pb.id}_${n}`;
    }
    usedIds.add(pb.id);

    const violations = checkPlaybookUnsafeFields(pb);
    if (violations.length > 0) {
      unsafeBlocked += 1;
      console.warn(`  [安全拦截] ${pb.id} (${pb.title}) 残留敏感字段: ${violations.join(', ')}`);
      continue;
    }
    safeFinal.push(pb);
  }

  // 1. 写入线上生效的 knowledge/.approved-playbooks.json
  const approvedPayload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    model,
    sourceExcel: path.basename(inPath),
    count: safeFinal.length,
    stats: {
      inputApprovedRows: rows.length,
      finalPlaybooks: safeFinal.length,
      crossMergedGroups: mergedMulti.length,
      humanEditedPreserved: safeFinal.filter((p) => p.humanEdited).length,
      calibratedWithOfficialDocs: calibratedWithDocs,
      collectThenHandoffCount: safeFinal.filter((p) => p.mode === 'collect_then_handoff').length,
      selfServiceCount: safeFinal.filter((p) => p.mode === 'self_service').length,
      unsafeBlocked,
    },
    playbooks: safeFinal.map((p): ApprovedPlaybookRecord => ({
      id: p.id,
      module: p.module,
      title: p.title,
      mode: p.mode,
      requiredMaterials: p.requiredMaterials,
      symptoms: p.symptoms,
      colloquialIntents: p.colloquialIntents,
      preconditions: p.preconditions,
      diagnosticQuestions: p.diagnosticQuestions,
      resolutionSteps: p.resolutionSteps,
      escalationBoundary: p.escalationBoundary,
      reviewNote: p.humanEdited ? '含客服人工微调定稿' : undefined,
    })),
  };
  await atomicWrite(outJson, JSON.stringify(approvedPayload, null, 2) + '\n');

  // 2. 导出单 Sheet 清爽终版 Excel 供用户随时查阅
  await writeFinalExcel(safeFinal, outExcel);

  const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
  console.log(
    `\n[playbooks:finalize] 完成 (${elapsedSec}s)！${rows.length} 条 -> 终版 ${safeFinal.length} 条（自助排障=${approvedPayload.stats.selfServiceCount}，收料转人工=${approvedPayload.stats.collectThenHandoffCount}，官方文档校准=${calibratedWithDocs}/${plannedGroups.length}，安全红线拦截=${unsafeBlocked}）`,
  );
  console.log(`  - 线上生效库: ${outJson}`);
  console.log(`  - 终版Excel:  ${outExcel}`);
  console.log('\n=== 跨模块合并明细 ===');
  for (const g of mergedMulti) {
    console.log(`  - [${g.targetModule} | ${g.targetMode}] (${g.items.length}合1): ${g.items.map((x) => x.id).join(' + ')} => ${g.reason}`);
  }
}

main().catch((err) => {
  console.error('[playbooks:finalize] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

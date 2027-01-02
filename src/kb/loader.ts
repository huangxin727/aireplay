import { currentTraceGuidance } from './currentTraceGuidance.js';
import {manualFile,type ManualSection,type ManualStep} from './manual.js';
import { loadApprovedCodeFacts } from './codeFacts.js';
import {disabledCases} from '../learning/caseBatches.js';
import { loadCorrections, reviewKey, type Correction } from './corrections.js';
import { validCase,type ReviewedCase } from '../learning/cases.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import mammoth from 'mammoth';

export function reviewedItem(row:ReviewedCase):KnowledgeItem{
  return {id:'case-'+row.id, source:'已审核案例 '+row.id, isFaq:false, reviewedCase:true,
    question:row.issue, content:['问题 '+row.issue,'适用条件 '+row.scope,'排查 '+row.steps,'依据 '+row.evidence].join('\n')};
}

export interface KnowledgeItem {
  id: string;
  source: string;
  isFaq: boolean;
  reviewedCase?: boolean;
  correction?: boolean;
  exchangeKey?: string;
  question?: string;
  answer?: string;
  keywords?: string[];
  /** 经清洗后的真实客户口语相似问（独立存放，不并入高权重 keywords，防止检索投毒） */
  similarQuestions?: string[];
  content: string;
  /** 该知识条目关联的本地操作截图路径列表（从 Word 手册等提取） */
  images?: string[];
  imageDigest?: string;
  manual?:ManualSection;
}

export interface ManualImageGuideRecord {
  id: string;
  source: string;
  title?: string;
  menuPath?: string;
  controlsAndSwitches?: string[];
  preconditions?: string[];
  keySteps?: string[];
  terminal?: string;
  notes?: string;
}

export interface ApprovedPlaybookRecord {
  id: string;
  module: string;
  title: string;
  mode?: 'self_service' | 'collect_then_handoff';
  requiredMaterials?: string[];
  symptoms?: string[];
  colloquialIntents?: string[];
  preconditions?: string[];
  diagnosticQuestions?: string[];
  resolutionSteps: string[];
  escalationBoundary?: string;
  reviewNote?: string;
}

function buildManualGuideEnrichment(guide: ManualImageGuideRecord): string {
  const parts: string[] = [];
  if (guide.menuPath?.trim()) {
    const term = guide.terminal?.trim() ? `（${guide.terminal.trim()}）` : '';
    parts.push(`【界面路径${term}】${guide.menuPath.trim()}`);
  }
  const controls = (guide.controlsAndSwitches ?? []).map((c) => c.trim()).filter(Boolean);
  if (controls.length > 0) {
    parts.push(`【关键按钮/开关】${controls.slice(0, 14).join('、')}`);
  }
  const pre = (guide.preconditions ?? []).map((p) => p.trim()).filter(Boolean);
  if (pre.length > 0) {
    parts.push(`【操作前提】${pre.join('；')}`);
  }
  const steps = (guide.keySteps ?? []).map((s) => s.trim()).filter(Boolean);
  if (steps.length > 0) {
    parts.push(`【截图操作要点】\n${steps.join('\n')}`);
  }
  if (guide.notes?.trim()) {
    parts.push(`【界面注意】${guide.notes.trim()}`);
  }
  return parts.join('\n');
}

function applyManualImageGuides(items: KnowledgeItem[], guides: ManualImageGuideRecord[]): void {
  const byId = new Map<string, ManualImageGuideRecord>();
  const bySource = new Map<string, ManualImageGuideRecord>();
  for (const g of guides) {
    if (!g || typeof g !== 'object') continue;
    if (typeof g.id === 'string' && g.id.trim()) byId.set(g.id.trim(), g);
    if (typeof g.source === 'string' && g.source.trim()) bySource.set(g.source.trim(), g);
  }
  if (byId.size === 0 && bySource.size === 0) return;

  for (const item of items) {
    if (item.reviewedCase || item.correction) continue;
    const guide = byId.get(item.id) ?? bySource.get(item.source);
    if (!guide) continue;
    const enrichedBlock = buildManualGuideEnrichment(guide);
    if (!enrichedBlock) continue;

    // 保留标题在最首行（兼容 workflowHit 中 item.content.slice(rule.title.length)），
    // 将结构化界面路径与控件置于原文前半段，避免被 720 字向量摘要截断，同时完整保留原有 content 与 images。
    const title = (item.question ?? '').trim();
    if (title && item.content.startsWith(title)) {
      const rest = item.content.slice(title.length).replace(/^\n+/, '');
      item.content = [title, enrichedBlock, rest ? `【手册原文】\n${rest}` : ''].filter(Boolean).join('\n');
    } else {
      item.content = `${enrichedBlock}\n${item.content}`.trim();
    }

    const extraKws = (guide.controlsAndSwitches ?? [])
      .map((k) => k.trim())
      .filter((k) => k.length >= 2 && k.length <= 18 && !/^(?:确定|取消|保存|关闭|删除|搜索|查看|全部|新建|新增)$/.test(k))
      .slice(0, 12);
    if (extraKws.length > 0) {
      item.keywords = Array.from(new Set([...(item.keywords ?? []), ...extraKws]));
    }
  }
}

export async function loadApprovedPlaybooks(kbDir: string): Promise<KnowledgeItem[]> {
  const filePath = path.join(kbDir, '.approved-playbooks.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return [];
  }
  const rows: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { playbooks?: unknown[] }).playbooks)
      ? (parsed as { playbooks: unknown[] }).playbooks
      : [];

  const items: KnowledgeItem[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const pb = raw as Partial<ApprovedPlaybookRecord>;
    const id = typeof pb.id === 'string' ? pb.id.trim() : '';
    const title = typeof pb.title === 'string' ? pb.title.trim() : '';
    const mod = typeof pb.module === 'string' && pb.module.trim() ? pb.module.trim() : '其他';
    const steps = Array.isArray(pb.resolutionSteps)
      ? pb.resolutionSteps.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim())
      : [];
    if (!id || !title || steps.length === 0 || seen.has(id)) continue;
    seen.add(id);

    const mode: 'self_service' | 'collect_then_handoff' =
      pb.mode === 'collect_then_handoff' ? 'collect_then_handoff' : 'self_service';
    const requiredMaterials = (pb.requiredMaterials ?? [])
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim());
    const symptoms = (pb.symptoms ?? []).filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
    const intents = (pb.colloquialIntents ?? []).filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
    const preconditions = (pb.preconditions ?? []).filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
    const diagQs = (pb.diagnosticQuestions ?? []).filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
    const boundary = typeof pb.escalationBoundary === 'string' ? pb.escalationBoundary.trim() : '';

    const lines: string[] = [`[${mod}] ${title}`];
    if (mode === 'collect_then_handoff') {
      lines.push('处理模式：前置收齐资料后转人工');
      if (requiredMaterials.length > 0) lines.push(`需收齐资料：${requiredMaterials.join('；')}`);
    }
    if (symptoms.length > 0) lines.push(`典型症状/报错：${symptoms.join('；')}`);
    if (preconditions.length > 0) lines.push(`前置条件/开关：${preconditions.join('；')}`);
    if (diagQs.length > 0) lines.push(`关键追问：${diagQs.join(' / ')}`);
    lines.push(`解决步骤：\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
    if (boundary) lines.push(`转人工边界：${boundary}`);

    const keywords = Array.from(
      new Set([mod, ...symptoms.filter((s) => s.length >= 2 && s.length <= 20).slice(0, 4)]),
    );

    items.push({
      id: `playbook:${id}`,
      source: `Playbook(${mod}) > ${title}`,
      isFaq: false,
      question: `[${mod}] ${title}`,
      keywords,
      similarQuestions: intents.length > 0 ? intents : undefined,
      content: lines.join('\n'),
    });
  }
  return items;
}

const SUPPORTED_EXTENSIONS = new Set(['.xlsx', '.csv', '.md', '.txt', '.docx']);

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '');
}

function findColumnIndex(headers: string[], candidates: string[]): number {
  for (let i = 0; i < headers.length; i += 1) {
    const h = normalizeHeader(headers[i]);
    if (candidates.some((c) => h === c || h.includes(c))) {
      return i;
    }
  }
  return -1;
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function rowsToKnowledgeItems(rows: string[][], source: string): KnowledgeItem[] {
  const nonEmptyRows = rows.filter((row) => row.some((cell) => cell.trim() !== ''));
  if (nonEmptyRows.length === 0) return [];

  const headers = nonEmptyRows[0];
  const qCol = findColumnIndex(headers, [
    '问题',
    '标准问',
    '常见问',
    '常见现象',
    '报错特征',
    '现象',
    'question',
    'ask',
    'q',
  ]);
  const aCol = findColumnIndex(headers, [
    '答案',
    '回复',
    '回答',
    '标准答',
    '标准回复',
    '话术',
    '解决方案',
    'answer',
    'reply',
    'a',
  ]);
  const kwCol = findColumnIndex(headers, ['关键词', '关键字', '同义词', '相似问', 'keywords', 'tags']);
  const modCol = findColumnIndex(headers, ['所属模块', '模块', 'module']);

  const items: KnowledgeItem[] = [];

  if (qCol >= 0 && aCol >= 0) {
    for (let r = 1; r < nonEmptyRows.length; r += 1) {
      const row = nonEmptyRows[r];
      const question = (row[qCol] ?? '').trim();
      const answer = (row[aCol] ?? '').trim();
      if (!question || !answer) continue;

      const rawKw = kwCol >= 0 ? (row[kwCol] ?? '').trim() : '';
      const modName = modCol >= 0 ? (row[modCol] ?? '').trim() : '';
      const keywords = rawKw
        ? rawKw
            .split(/[,，;；/|\s]+/)
            .map((k) => k.trim())
            .filter(Boolean)
        : [];
      if (modName) {
        keywords.push(modName);
      }

      items.push({
        id: `${source}#row-${r + 1}`,
        source,
        isFaq: true,
        question: modName ? `[${modName}] ${question}` : question,
        answer,
        keywords,
        content: modName
          ? `所属模块：${modName}\n问题现象：${question}\n标准回复：${answer}`
          : `问题：${question}\n答案：${answer}`,
      });
    }
    return items;
  }

  // 非标准 FAQ 表格：按行转为结构化文本切片
  for (let r = 1; r < nonEmptyRows.length; r += 1) {
    const row = nonEmptyRows[r];
    const pairs = headers
      .map((h, idx) => {
        const val = (row[idx] ?? '').trim();
        return val ? `${h.trim() || `列${idx + 1}`}：${val}` : '';
      })
      .filter(Boolean);
    if (pairs.length === 0) continue;

    items.push({
      id: `${source}#row-${r + 1}`,
      source,
      isFaq: false,
      content: pairs.join('；'),
    });
  }

  return items;
}

function splitTextIntoChunks(text: string, source: string, maxChars = 480): KnowledgeItem[] {
  const cleaned = text.replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];

  // 优先按 Markdown 标题或空行分段
  const sections = cleaned
    .split(/\n(?=#{1,3}\s)|\n{2,}/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: KnowledgeItem[] = [];
  let buffer = '';
  let idx = 1;

  const flush = () => {
    const content = buffer.trim();
    if (!content) return;
    chunks.push({
      id: `${source}#chunk-${idx}`,
      source,
      isFaq: false,
      content,
    });
    idx += 1;
    buffer = '';
  };

  for (const sec of sections) {
    if (buffer.length + sec.length + 2 <= maxChars) {
      buffer = buffer ? `${buffer}\n\n${sec}` : sec;
    } else {
      flush();
      if (sec.length <= maxChars) {
        buffer = sec;
      } else {
        for (let start = 0; start < sec.length; start += maxChars - 60) {
          const piece = sec.slice(start, start + maxChars).trim();
          if (piece) {
            chunks.push({
              id: `${source}#chunk-${idx}`,
              source,
              isFaq: false,
              content: piece,
            });
            idx += 1;
          }
        }
      }
    }
  }
  flush();
  return chunks;
}

function cellToString(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'object') {
    if ('text' in value && typeof value.text === 'string') return value.text;
    if ('result' in value && value.result !== undefined) return String(value.result);
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text).join('');
    }
  }
  return '';
}

async function loadExcelFile(filePath: string, source: string): Promise<KnowledgeItem[]> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const items: KnowledgeItem[] = [];

  workbook.eachSheet((sheet) => {
    const rows: string[][] = [];
    sheet.eachRow((row) => {
      const values = row.values as ExcelJS.CellValue[];
      // ExcelJS row.values 是 1-based 数组
      rows.push(values.slice(1).map(cellToString));
    });
    items.push(...rowsToKnowledgeItems(rows, `${source}[${sheet.name}]`));
  });

  return items;
}

async function loadCsvFile(filePath: string, source: string): Promise<KnowledgeItem[]> {
  const raw = (await fs.readFile(filePath, 'utf8')).replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/).filter((l) => l.trim() !== '');
  const rows = lines.map(parseCsvLine);
  return rowsToKnowledgeItems(rows, source);
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function extFromMime(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('gif')) return '.gif';
  if (lower.includes('webp')) return '.webp';
  return '.png';
}

/**
 * 解析 Word (.docx)：
 * 1. 提取文档内嵌的所有操作截图到 `.kb-images/<hash>/`
 * 2. 按真实小节标题（<h1..h4> 或带 heading 锚点的加粗段落）精准切片
 * 3. 将每个小节的正文与该小节内的截图一一绑定，确保发图不串节
 */
async function loadDocxFile(filePath: string, source: string): Promise<KnowledgeItem[]> {
  const docHash = crypto.createHash('md5').update(source).digest('hex').slice(0, 10);
  const imgOutDir = path.resolve(process.cwd(), '.kb-images', docHash);
  await fs.mkdir(imgOutDir, { recursive: true });

  let imgIndex = 0;
  const imageHashes=new Map<string,string>();
  const result = await mammoth.convertToHtml(
    { path: filePath },
    {
      convertImage: mammoth.images.imgElement(async (image) => {
        imgIndex += 1;
        const ext = extFromMime(image.contentType || 'image/png');
        const imgPath = path.join(imgOutDir, `img_${String(imgIndex).padStart(3, '0')}${ext}`);
        const buffer = await image.readAsBuffer();
        imageHashes.set(imgPath,crypto.createHash('sha256').update(buffer).digest('hex'));
        await fs.writeFile(imgPath, buffer);
        return { src: imgPath };
      }),
    },
  );

  const html = result.value;
  // 按块级元素 <h1..h4> / <p> / <li> 顺序解析
  const blockRegex = /<(h[1-4]|p|li)[^>]*>([\s\S]*?)<\/\1>/gi;
  type Section={title:string;lines:string[];images:string[];steps:ManualStep[];module:string};
  const sections:Section[]=[];
  let current:Section|null=null;
  let moduleName='';

  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    const inner = match[2];

    // 提取本块中的所有图片路径
    const blockImgs: string[] = [];
    const imgRegex = /<img[^>]+src="([^"]+)"[^>]*>/gi;
    let imgMatch: RegExpExecArray | null;
    while ((imgMatch = imgRegex.exec(inner)) !== null) {
      if (imgMatch[1]) blockImgs.push(imgMatch[1]);
    }

    const plainText = stripHtmlTags(inner);

    // 判断是否为小节标题：h1-h4，或包含 <a id="heading_..."> / 整段为 <strong> 的短标题
    // 排除正文内部的加粗提醒句（如“注意：...”“温馨提示：...”或以句号/感叹号结尾的完整陈述句），防止把同一操作指引拦腰截断
    const isStrongNote =
      !tag.startsWith('h') &&
      !/id="heading_/i.test(inner) &&
      (/^(?:注意|温馨提示|特别提示|提示|说明|注)[：:，,、\s]/.test(plainText) ||
        /[。！!；;]$/.test(plainText));
    const isHeading =
      tag.startsWith('h') ||
      (blockImgs.length === 0 &&
        !isStrongNote &&
        plainText.length > 0 &&
        plainText.length <= 45 &&
        (/id="heading_/i.test(inner) || /^(\s*<a[^>]*><\/a>\s*)?<strong>[\s\S]*<\/strong>\s*$/i.test(inner)));

    if (isHeading) {
      if (current && (current.lines.length > 0 || current.images.length > 0)) {
        sections.push(current);
      }
      if(source===manualFile&&plainText.startsWith('光谱云诊'))moduleName=plainText.split('（')[0].replace(/^光谱云诊/,'');
      current = { title: plainText, lines: [plainText], images: [],steps:[],module:moduleName };
      continue;
    }

    if (!current) {
      current = { title: source, lines: [], images: [],steps:[],module:moduleName };
    }
    if (plainText) {
      current.lines.push(plainText);
    }
    if(source===manualFile&&(plainText||blockImgs.length)){
      let step:ManualStep|undefined=current.steps.at(-1);
      if(!step||(plainText&&step.images.length)){
        step={text:'',images:[]};
        current.steps.push(step);
      }
      if(plainText)step.text=[step.text,plainText].filter(Boolean).join('\n');
      step.images.push(...blockImgs);
    }
    if (blockImgs.length > 0) {
      current.images.push(...blockImgs);
    }
  }

  if (current && (current.lines.length > 0 || current.images.length > 0)) {
    sections.push(current);
  }

  // 如果文档完全没有标题结构，回退到纯文本切片
  if (sections.length <= 1 && sections[0]?.lines.join('\n').length > 900) {
    const fallbackText = sections[0].lines.join('\n\n');
    const chunks = splitTextIntoChunks(fallbackText, source);
    if (chunks.length > 0 && sections[0].images.length > 0) {
      chunks[0].images = sections[0].images.slice(0, 3);
    }
    return chunks;
  }

  const nonEmptySections = sections.filter((sec) => {
    const bodyLines = sec.lines.filter((line, idx) => !(idx === 0 && line === sec.title));
    return bodyLines.join('').trim().length > 0 || sec.images.length > 0;
  });
  const finalSections =
    nonEmptySections.length > 0
      ? nonEmptySections
      : sections.filter((sec) => sec.lines.join('').trim().length > 0);

  return finalSections.map((sec, i) => ({
      id: `${source}#sec-${i + 1}`,
      source: `${source} > ${sec.title}`,
      isFaq: false,
      question: sec.title,
      content: sec.lines.join('\n'),
      ...(source===manualFile&&sec.images.length?{manual:{id:i+1,module:sec.module,title:sec.title,steps:sec.steps}}:{}),
      images: sec.images.length > 0 ? sec.images : undefined,
      imageDigest:sec.images.length?crypto.createHash('sha256').update(JSON.stringify(sec.images.map(file=>imageHashes.get(file)))).digest('hex'):undefined,
    }));
}

async function loadTextFile(filePath: string, source: string): Promise<KnowledgeItem[]> {
  const content = (await fs.readFile(filePath, 'utf8')).replace(/^\uFEFF/, '');
  return splitTextIntoChunks(content, source);
}

async function walkFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(fullPath)));
    } else if (SUPPORTED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * 递归扫描知识库目录，加载所有 .xlsx / .csv / .docx / .md / .txt 文件。
 */
export async function loadKnowledgeDirectory(kbDir: string,corrections?:readonly Correction[]): Promise<KnowledgeItem[]> {
  const files = await walkFiles(kbDir);
  const allItems: KnowledgeItem[] = [];

  for (const filePath of files) {
    const ext = path.extname(filePath).toLowerCase();
    const relSource = path.relative(kbDir, filePath).replace(/\\/g, '/');

    if (ext === '.xlsx') {
      allItems.push(...(await loadExcelFile(filePath, relSource)));
    } else if (ext === '.csv') {
      allItems.push(...(await loadCsvFile(filePath, relSource)));
    } else if (ext === '.docx') {
      allItems.push(...(await loadDocxFile(filePath, relSource)));
    } else if (ext === '.md' || ext === '.txt') {
      allItems.push(...(await loadTextFile(filePath, relSource)));
    }
  }

  // 若存在真实客户口语相似问映射（.similar-questions.json），
  // 独立挂载到 item.similarQuestions（不并入高权重 keywords，避免触发 +0.28 硬加权投毒）
  const similarMapPath = path.join(kbDir, '.similar-questions.json');
  try {
    const raw = await fs.readFile(similarMapPath, 'utf8');
    const similarMap = JSON.parse(raw) as Record<string, string[]>;
    for (const item of allItems) {
      const extras = similarMap[item.source];
      if (Array.isArray(extras) && extras.length > 0) {
        const cleaned = Array.from(
          new Set(
            extras
              .filter((s): s is string => typeof s === 'string')
              .map((s) => s.trim())
              .filter((s) => s.length >= 5),
          ),
        );
        if (cleaned.length > 0) {
          item.similarQuestions = cleaned;
        }
      }
    }
  } catch {
    // 文件不存在或格式异常时静默忽略
  }

  // 自动加载官方手册截图云端 VLM 结构化界面增强（.manual-image-guides.json），
  // 将菜单路径、按钮/开关、前置条件和截图要点置前拼接到对应章节，不存在或损坏时静默跳过
  const manualGuidesPath = path.join(kbDir, '.manual-image-guides.json');
  try {
    const raw = JSON.parse(await fs.readFile(manualGuidesPath, 'utf8')) as
      | ManualImageGuideRecord[]
      | { items?: ManualImageGuideRecord[] };
    const guides = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    if (guides.length > 0) {
      applyManualImageGuides(allItems, guides);
    }
  } catch {
    // 文件不存在或格式异常时静默忽略
  }

  // 加载客服批审通过的结构化 Playbook（.approved-playbooks.json），直接进入 BM25 与目录直选路由
  allItems.push(...(await loadApprovedPlaybooks(kbDir)));

  // 加载经人工审核与硬脱敏门禁准入的代码事实卡（.code-facts.approved.json，isFaq: false）
  allItems.push(...(await loadApprovedCodeFacts(kbDir)));

  // 案例独立加载，待审稿、原始记录和不完整数据不进入任何索引。
  allItems.push(...(await loadReviewedCases(kbDir)));
  for(const row of corrections??await loadCorrections(kbDir)){
    if(row.enabled)allItems.push({exchangeKey:row.context?reviewKey(row.question,row.context):undefined,id:'correction:'+reviewKey(row.question,row.context),source:'控制台审核口径',correction:true,isFaq:true,
      question:row.question,answer:row.answer,content:row.answer});
  }
  return allItems.map(currentTraceGuidance);
}

/** 仅加载 `.reviewed-cases` 下已生效的审核案例（免重复解压 Word/Excel，供发布复测秒级调用） */
export async function loadReviewedCases(kbDir: string): Promise<KnowledgeItem[]> {
  const dir = path.join(kbDir, '.reviewed-cases');
  const disabled = await disabledCases(dir);
  const filesInReview = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const reviewed: KnowledgeItem[] = [];
  for (const file of filesInReview) {
    if (!file.isFile() || !/^[a-f0-9]{16}\.json$/.test(file.name)) continue;
    try {
      const row: unknown = JSON.parse(await fs.readFile(path.join(dir, file.name), 'utf8'));
      if (!validCase(row) || disabled.has(row.id) || file.name !== row.id + '.json') continue;
      reviewed.push(reviewedItem(row));
    } catch {
      console.warn('跳过无法读取的审核案例', file.name);
    }
  }
  return reviewed;
}

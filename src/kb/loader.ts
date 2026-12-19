import {manualFile,type ManualSection,type ManualStep} from './manual.js';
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
  content: string;
  /** 该知识条目关联的本地操作截图路径列表（从 Word 手册等提取） */
  images?: string[];
  imageDigest?: string;
  manual?:ManualSection;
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

  // 若存在路线 A 训练生成的真实客户口语相似问映射（.similar-questions.json），
  // 自动挂载到对应官方知识库条目的 keywords 中，增强口语召回且 100% 保持官方标准答案不变
  const similarMapPath = path.join(kbDir, '.similar-questions.json');
  try {
    const raw = await fs.readFile(similarMapPath, 'utf8');
    const similarMap = JSON.parse(raw) as Record<string, string[]>;
    for (const item of allItems) {
      const extras = similarMap[item.source];
      if (Array.isArray(extras) && extras.length > 0) {
        const merged = new Set([...(item.keywords ?? []), ...extras]);
        item.keywords = Array.from(merged);
      }
    }
  } catch {
    // 文件不存在或格式异常时静默忽略
  }

  // 案例独立加载，待审稿、原始记录和不完整数据不进入任何索引。
  allItems.push(...(await loadReviewedCases(kbDir)));
  for(const row of corrections??await loadCorrections(kbDir)){
    if(row.enabled)allItems.push({exchangeKey:row.context?reviewKey(row.question,row.context):undefined,id:'correction:'+reviewKey(row.question,row.context),source:'控制台审核口径',correction:true,isFaq:true,
      question:row.question,answer:row.answer,content:row.answer});
  }
  return allItems;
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

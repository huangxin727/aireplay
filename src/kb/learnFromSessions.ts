import fs from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import OpenAI from 'openai';
import { loadConfig } from '../config/env.js';

interface RawQiyuSession {
  sessionId?: string | number;
  id?: string | number;
  staffName?: string;
  staffNickname?: string;
  nickname?: string;
  channelName?: string;
  fromSubType?: string;
  [key: string]: unknown;
}

interface RawQiyuMessage {
  sessionId?: string | number;
  msg?: string;
  content?: string;
  message?: string;
  mType?: string | number;
  msgType?: string | number;
  type?: string | number;
  from?: string | number;
  fromUser?: number;
  from_user?: number;
  direction?: string | number;
  staffName?: string;
  fromName?: string;
  time?: number;
  createTime?: number;
  createtime?: number;
  [key: string]: unknown;
}

interface FaithfulFaq {
  module: string;
  question: string;
  issueType: string;
  answer: string;
  keywords: string;
  rawStaffQuotes: string;
  staffHint: string;
  sourceSessionId: string;
}

const DEFAULT_STAFF_FILTERS = ['光谱云诊-宇宇', '光谱云诊-畅畅'];

const CONTEXT_LEAK_PATTERNS = [
  '之前发',
  '刚发你',
  '上面发',
  '我帮你',
  '帮您查',
  '帮你改',
  '远程看',
  '向日葵',
  'todesk',
  '已为您处理',
  '已经帮你',
  '稍等我',
  '加你微信',
  '发我一下',
];

/**
 * 严格忠实原文提炼提示词：
 * 严禁 7B 模型脑补任何原对话里没说过的菜单路径、按钮名称或 1-2-3 步骤。
 */
const FAITHFUL_EXTRACT_PROMPT = [
  '你是「光谱云诊」客服记录整理员。下面给你一段真实的“客户 vs 客服”完整多轮聊天记录。',
  '请你判断其中是否存在【对所有诊所通用的、且客服已用文字明确回答清楚】的业务问答。严格输出 JSON 数组：',
  '[',
  '  {',
  '    "generality": "high 或 low（只有所有诊所都会遇到的通用问题才标 high，个案/临时排错/特定数据异常一律标 low）",',
  '    "module": "安装和登录、管理菜单、库存管理、挂号预约、问诊、收费与药房、营销、统计、医保与追溯码、其他（重要：码上放心是第三方药品追溯码平台，不是光谱云诊系统的登录，凡涉及码上放心入驻/登录/上传一律归入 医保与追溯码，严禁归入 安装和登录）",',
  '    "question": "用简短一句概括客户问的通用问题（1条只写1个独立问题，不要把两个无关问题拼在一起）",',
  '    "issueType": "操作问题 或 功能规则",',
  '    "answer": "【严禁编造】只能忠实整理原对话中「客服:」实际说出的文字内容（仅允许去掉口头禅、错别字和具体客户隐私，保留原汁原味的官方链接和说明）。绝对禁止自己补充原对话中没出现过的菜单名、按钮名或1-2-3步骤！",',
  '    "keywords": "3到5个检索关键词，用/分隔"',
  '  }',
  ']',
  '必须返回空数组 [] 的情况：',
  '1. 客服没有用文字把解决办法说清楚（例如只说远程看看、发了图片没文字说明、或还在排查未解决）；',
  '2. 属于个别诊所的临时查单、改数据、催审核、特定药品规格异常等非通用个案；',
  '3. 客服回复依赖当时对话语境（如“按刚才发的表”、“我已帮你改好”）。',
].join('\n');

function parseArgs(): { dir: string; out: string; limit: number; staffFilters: string[] } {
  let dir = './sessions_data';
  let out = './drafts/learned_faq_faithful.xlsx';
  let limit = 60;
  let staffFilters = [...DEFAULT_STAFF_FILTERS];

  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--dir=')) dir = arg.slice('--dir='.length);
    else if (arg.startsWith('--out=')) out = arg.slice('--out='.length);
    else if (arg.startsWith('--limit=')) limit = Number.parseInt(arg.slice('--limit='.length), 10) || 60;
    else if (arg.startsWith('--staff=')) {
      const val = arg.slice('--staff='.length).trim();
      if (val.toLowerCase() === 'all' || val === '') {
        staffFilters = [];
      } else {
        staffFilters = val
          .split(/[,，]+/)
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
  }
  return { dir, out, limit, staffFilters };
}

function getMsgTimestamp(m: RawQiyuMessage): number {
  return Number(m.time ?? m.createTime ?? m.createtime ?? 0);
}

function getMsgText(m: RawQiyuMessage): string {
  const mType = m.mType ?? m.msgType ?? m.type;
  if (mType === 2 || mType === '2') return '[发送了一张图片/截图]';
  if (mType === 3 || mType === '3') return '[发送了一段语音]';
  if (mType === 5 || mType === '5') return '[发送了一段视频]';

  const raw = m.msg ?? m.content ?? m.message;
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    return '';
  }
  return trimmed;
}

function isVisitorMessage(m: RawQiyuMessage): boolean | null {
  const fromUser = m.from_user ?? m.fromUser;
  if (fromUser === 1) return true;
  if (fromUser === 0) return false;

  const hint = String(m.from ?? m.direction ?? '').toLowerCase();
  if (['visitor', 'client', 'user', 'in', '1'].includes(hint)) return true;
  if (['staff', 'kefu', 'agent', 'out', '2', '0'].includes(hint)) return false;
  return null;
}

function hasContextLeak(text: string): boolean {
  const lower = text.toLowerCase();
  return CONTEXT_LEAK_PATTERNS.some((p) => lower.includes(p));
}

function extractJsonArray(raw: string): Array<Record<string, unknown>> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('[');
  const end = candidate.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return Array.isArray(parsed) ? (parsed as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

function matchSessionByStaff(
  sessionMeta: RawQiyuSession | undefined,
  msgs: RawQiyuMessage[],
  filters: string[],
): { matched: boolean; matchedLabel: string } {
  if (filters.length === 0) {
    const label = String(sessionMeta?.fromSubType ?? sessionMeta?.staffName ?? '');
    return { matched: true, matchedLabel: label };
  }

  const metaText = sessionMeta ? JSON.stringify(sessionMeta) : '';
  const msgHints = msgs
    .slice(0, 10)
    .map((m) => `${m.staffName ?? ''} ${m.fromName ?? ''}`)
    .join(' ');
  const haystack = `${metaText} ${msgHints}`;

  for (const kw of filters) {
    if (haystack.includes(kw)) {
      return { matched: true, matchedLabel: kw };
    }
  }
  return { matched: false, matchedLabel: '' };
}

async function main() {
  const { dir, out, limit, staffFilters } = parseArgs();
  const config = loadConfig();

  const inputDir = path.resolve(process.cwd(), dir);
  let allFiles: string[];
  try {
    allFiles = await fs.readdir(inputDir);
  } catch {
    console.error(`未找到目录 ${inputDir}，请先运行: py scripts/fetch_sessions.py --date=2026-12-07`);
    process.exit(1);
  }

  const sessionFiles = allFiles.filter((f) => f.startsWith('session_') && f.endsWith('.json')).map((f) => path.join(inputDir, f));
  const msgFiles = allFiles.filter((f) => f.startsWith('message_') && f.endsWith('.json')).map((f) => path.join(inputDir, f));

  if (msgFiles.length === 0) {
    console.error(`目录 ${inputDir} 中没有 message_*.json 文件。`);
    process.exit(1);
  }

  const sessionMetaMap = new Map<string, RawQiyuSession>();
  for (const file of sessionFiles) {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, RawQiyuSession>;
    for (const [sid, meta] of Object.entries(raw)) {
      sessionMetaMap.set(sid, meta);
    }
  }

  const filteredSessions: Array<{
    sessionId: string;
    staffHint: string;
    dialogue: string;
    rawStaffQuotes: string;
  }> = [];
  let totalScanned = 0;

  for (const file of msgFiles) {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, RawQiyuMessage[]>;
    for (const [sid, msgs] of Object.entries(raw)) {
      totalScanned += 1;
      if (!Array.isArray(msgs) || msgs.length < 2) continue;

      const meta = sessionMetaMap.get(sid);
      const { matched, matchedLabel } = matchSessionByStaff(meta, msgs, staffFilters);
      if (!matched) continue;

      const sorted = [...msgs].sort((a, b) => getMsgTimestamp(a) - getMsgTimestamp(b));
      let visitorCount = 0;
      let staffCount = 0;
      const lines: string[] = [];
      const staffOnlyLines: string[] = [];

      for (const m of sorted) {
        const text = getMsgText(m);
        if (!text) continue;
        const isVisitor = isVisitorMessage(m);
        if (isVisitor === true) {
          visitorCount += 1;
          lines.push(`客户: ${text}`);
        } else if (isVisitor === false) {
          staffCount += 1;
          lines.push(`客服: ${text}`);
          if (!text.startsWith('[发送了')) {
            staffOnlyLines.push(text);
          }
        }
      }

      if (visitorCount >= 2 && staffCount >= 2 && lines.join('').length >= 40) {
        filteredSessions.push({
          sessionId: sid,
          staffHint: matchedLabel,
          dialogue: lines.slice(0, 60).join('\n').slice(0, 5000),
          rawStaffQuotes: staffOnlyLines.join(' | ').slice(0, 600),
        });
      }
    }
  }

  filteredSessions.sort((a, b) => b.dialogue.length - a.dialogue.length);
  const targetSessions = filteredSessions.slice(0, limit);

  console.log(`过滤条件: ${staffFilters.length > 0 ? staffFilters.join(' / ') : '(不过滤)'}`);
  console.log(`共扫描 ${totalScanned} 个会话，匹配有效多轮会话 ${filteredSessions.length} 个，忠实原话提炼前 ${targetSessions.length} 个...`);

  const openai = new OpenAI({
    apiKey: config.ai.apiKey || 'ollama',
    baseURL: config.ai.baseUrl,
    timeout: Math.max(45000, config.ai.timeoutMs),
  });

  const results: FaithfulFaq[] = [];
  const seenQuestions = new Set<string>();

  for (let i = 0; i < targetSessions.length; i += 1) {
    const sess = targetSessions[i];
    try {
      const completion = await openai.chat.completions.create({
        model: config.ai.model,
        messages: [
          { role: 'system', content: FAITHFUL_EXTRACT_PROMPT },
          { role: 'user', content: `会话ID: ${sess.sessionId}\n\n${sess.dialogue}` },
        ],
        temperature: 0.05,
      });

      const extracted = extractJsonArray(completion.choices[0]?.message?.content ?? '');
      for (const item of extracted) {
        const generality = String(item.generality ?? 'low').toLowerCase();
        const question = String(item.question ?? '').trim();
        const answer = String(item.answer ?? '').trim();
        if (generality !== 'high' || !question || !answer || answer.length < 12) continue;
        if (hasContextLeak(answer) || hasContextLeak(question)) continue;

        const dedupKey = question.replace(/\s+/g, '').toLowerCase();
        if (seenQuestions.has(dedupKey)) continue;
        seenQuestions.add(dedupKey);

        results.push({
          module: String(item.module ?? '其他').trim() || '其他',
          question,
          issueType: String(item.issueType ?? '操作问题').trim() || '操作问题',
          answer,
          keywords: String(item.keywords ?? '').trim(),
          rawStaffQuotes: sess.rawStaffQuotes,
          staffHint: sess.staffHint,
          sourceSessionId: sess.sessionId,
        });
      }

      if ((i + 1) % 10 === 0 || i === targetSessions.length - 1) {
        console.log(`  [进度 ${i + 1}/${targetSessions.length}] 累计提炼忠实原话条目: ${results.length} 条`);
      }
    } catch (err) {
      console.warn(`  会话 ${sess.sessionId} 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const outPath = path.resolve(process.cwd(), out);
  await fs.mkdir(path.dirname(outPath), { recursive: true });

  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet('忠实原话排障草稿');
  sheet.addRow([
    '所属模块',
    '常见现象/报错特征',
    '问题类型',
    '标准回复话术（忠实原话）',
    '关键词',
    '原对话客服原话对照',
    '来源坐席',
    '来源会话ID',
  ]);
  for (const row of results) {
    sheet.addRow([
      row.module,
      row.question,
      row.issueType,
      row.answer,
      row.keywords,
      row.rawStaffQuotes,
      row.staffHint,
      row.sourceSessionId,
    ]);
  }
  await wb.xlsx.writeFile(outPath);

  console.log(`\n完成！共产出 ${results.length} 条忠实原话条目（附带原始客服原话对照列） -> ${outPath}`);
}

void main();

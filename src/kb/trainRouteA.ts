import fs from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { loadConfig } from '../config/env.js';
import { cosineSimilarity, OllamaEmbeddingProvider } from './embeddings.js';
import { loadKnowledgeDirectory } from './loader.js';
import { KnowledgeBaseRetriever } from './retriever.js';

interface RawSession {
  sessionId?: string | number;
  id?: string | number;
  fromSubType?: string;
  staffName?: string;
  staffNickname?: string;
  channelName?: string;
  createTime?: number;
  startTime?: number;
  [key: string]: unknown;
}

interface RawMessage {
  sessionId?: string | number;
  msg?: string;
  content?: string;
  message?: string;
  mType?: string | number;
  from?: string | number;
  time?: number;
  createTime?: number;
  [key: string]: unknown;
}

interface ExtractedTurn {
  sessionId: string;
  timestamp: number;
  dateStr: string;
  staffLabel: string;
  question: string;
  staffReply: string;
}

const DEFAULT_STAFF_FILTERS = ['光谱云诊-宇宇', '光谱云诊-畅畅'];

const GREETING_ONLY =
  /^(你好|您好|在吗|在不在|请问|老师|老师你好|老师您好|谢谢|感谢|好的|好滴|嗯|哦|收到|明白|ok|OK|1|在的|辛苦了|麻烦了|拜托|麻烦看一下|麻烦帮我看一下|帮我看一下|你再看看|还是不行|不可以|可以了吗|是可以了吧|我再试试|稍等)[吗呢啊呀哦哈~～!！。.,，\s]*$/;

const SYSTEM_OR_FILLER =
  /我已经添加了你|现在我们可以开始聊天|^\[[^\]]+\]$|撤回了一条消息|发起了语音|发起了视频|拍了拍/;

const PRIVACY_OR_NOISE =
  /1[3-9]\d{9}|向日葵|todesk|远程码|付费链接|账号密码|验证码发|密码是|诊所名称是|@[\u4e00-\u9fa5a-zA-Z0-9]+/;

const AUTO_GREETING_STAFF =
  /请您先别着急|我正在火速为您查看|欢迎咨询|您好，请问遇到了什么问题|长时间未回复/;

function formatDate(tsMs: number): string {
  if (!tsMs || tsMs < 1e11) return '未知日期';
  const d = new Date(tsMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function cleanText(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/^@[^\s@]+\s+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isVisitor(m: RawMessage): boolean | null {
  const f = m.from;
  if (f === 1 || f === '1' || f === 'user' || f === 'visitor') return true;
  if (f === 0 || f === '0' || f === 'staff' || f === 'kf') return false;
  return null;
}

function getMsgText(m: RawMessage): string {
  const mType = String(m.mType ?? '1');
  if (mType !== '1' && mType !== 'text') return '';
  const raw = String(m.msg ?? m.content ?? m.message ?? '').trim();
  if (!raw || raw.startsWith('{')) return '';
  return cleanText(raw);
}

/**
 * 路线 A 自动化训练管道：
 * 1. 读取 sessions_data 下全部已拉取的七鱼会话，按时间【从最新到最旧】排序；
 * 2. 严格遵循两条铁律：
 *    - 铁律一（官方知识库最高优先级）：与现有知识库高置信匹配（>=0.72）的真实客户口语问法，
 *      绝不覆盖官方答案，只把客户口语问法沉淀到 `knowledge/.similar-questions.json` 作为相似问增强识别；
 *    - 铁律二（最新回复优先）：知识库暂未覆盖的新问题，按语义向量聚类去重，
 *      同主题保留【最新日期】的客服答复，并统计出现频次，输出增量待审核清单。
 */
async function main() {
  const config = loadConfig();
  const sessionsDir = path.resolve(process.cwd(), './sessions_data');
  const kbDir = path.resolve(process.cwd(), config.kb.dir);

  // 1. 加载官方知识库并初始化 bge-m3 向量索引
  const kbItems = await loadKnowledgeDirectory(kbDir);
  const retriever = new KnowledgeBaseRetriever(kbItems);
  const embedder = new OllamaEmbeddingProvider({
    baseUrl: config.kb.embeddingBaseUrl,
    model: config.kb.embeddingModel,
  });
  const vecStat = await retriever.buildVectorIndex(embedder);
  console.log(
    `[RouteA] 已加载官方知识库 ${retriever.size} 条，bge-m3 向量就绪 (缓存=${vecStat.cached}, 新算=${vecStat.computed})`,
  );

  // 2. 扫描全部 sessions_data/session_*.json
  const files = (await fs.readdir(sessionsDir)).filter((f) => /^session_.*\.json$/i.test(f));
  const turns: ExtractedTurn[] = [];
  let scannedSessions = 0;

  for (const sFile of files) {
    const mFile = sFile.replace(/^session_/i, 'message_');
    const sPath = path.join(sessionsDir, sFile);
    const mPath = path.join(sessionsDir, mFile);
    try {
      await fs.access(mPath);
    } catch {
      continue;
    }

    // 从文件名 session_MMDD.json 提取兜底日期时间戳（2026-MM-DD）
    const mmddMatch = sFile.match(/(\d{2})(\d{2})\.json$/);
    const fallbackTs = mmddMatch
      ? new Date(`2026-${mmddMatch[1]}-${mmddMatch[2]}T12:00:00+08:00`).getTime()
      : 0;

    const sessionsObj = JSON.parse(await fs.readFile(sPath, 'utf8')) as Record<string, RawSession>;
    const messagesObj = JSON.parse(await fs.readFile(mPath, 'utf8')) as Record<string, RawMessage[]>;

    for (const [sid, sess] of Object.entries(sessionsObj)) {
      scannedSessions += 1;
      const meta = [sess.fromSubType, sess.staffName, sess.staffNickname, sess.channelName]
        .filter(Boolean)
        .join(' ');
      const matchedLabel = DEFAULT_STAFF_FILTERS.find((f) => meta.includes(f));
      if (!matchedLabel) continue;

      const msgs = (messagesObj[sid] ?? [])
        .slice()
        .sort(
          (a, b) =>
            Number(a.time ?? a.createTime ?? a.createtime ?? 0) -
            Number(b.time ?? b.createTime ?? b.createtime ?? 0),
        );
      if (msgs.length < 3) continue;

      const visitorTexts: string[] = [];
      const staffTexts: string[] = [];
      const rawSessTs = Number(sess.createTime ?? sess.createtime ?? sess.startTime ?? 0);
      let latestTs = rawSessTs > 1e12 ? rawSessTs : rawSessTs > 1e9 ? rawSessTs * 1000 : fallbackTs;

      for (const m of msgs) {
        const rawTs = Number(m.time ?? m.createTime ?? m.createtime ?? 0);
        const tsMs = rawTs > 1e12 ? rawTs : rawTs > 1e9 ? rawTs * 1000 : 0;
        if (tsMs > latestTs) latestTs = tsMs;
        const txt = getMsgText(m);
        if (!txt) continue;
        const v = isVisitor(m);
        if (v === true) {
          if (
            !GREETING_ONLY.test(txt) &&
            !SYSTEM_OR_FILLER.test(txt) &&
            txt.length >= 6 &&
            txt.length <= 65 &&
            !PRIVACY_OR_NOISE.test(txt)
          ) {
            visitorTexts.push(txt);
          }
        } else if (v === false) {
          if (
            !AUTO_GREETING_STAFF.test(txt) &&
            !GREETING_ONLY.test(txt) &&
            !SYSTEM_OR_FILLER.test(txt) &&
            !PRIVACY_OR_NOISE.test(txt) &&
            txt.length >= 6
          ) {
            staffTexts.push(txt);
          }
        }
      }

      if (visitorTexts.length === 0 || staffTexts.length === 0) continue;

      // 取客户第一句有效业务提问 + 客服实质性答复（合并前 3 条有效答复）
      const mainQuestion = visitorTexts[0];
      const mainReply = staffTexts.slice(0, 3).join('；').slice(0, 260);
      if (mainReply.length < 10) continue;

      turns.push({
        sessionId: sid,
        timestamp: latestTs,
        dateStr: formatDate(latestTs),
        staffLabel: matchedLabel,
        question: mainQuestion,
        staffReply: mainReply,
      });
    }
  }

  // 严格按时间【倒序】排列：确保最新日期的回复永远排在前面！
  turns.sort((a, b) => b.timestamp - a.timestamp);
  console.log(`[RouteA] 共扫描 ${scannedSessions} 个会话，提取有效业务提问 ${turns.length} 条（已按时间倒序排列）`);

  // 3. 批量检索官方知识库，分离「已有官方答案（提炼相似问）」与「官方未覆盖（最新优先聚类）」
  const similarMap: Record<string, string[]> = {};
  const similarSeen = new Set<string>();
  const unmatchedTurns: Array<ExtractedTurn & { bestScore: number; bestKbSource: string }> = [];
  let matchedToOfficial = 0;

  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i];
    const hits = await retriever.searchAsync(t.question, 1, 0.2);
    const top = hits[0];

    if (top && top.score >= 0.72) {
      matchedToOfficial += 1;
      // 仅吸收长度适中、与原标题不完全相同的真实客户口语问法作为相似问
      const qNorm = t.question.replace(/[？?！!。.,，\s]/g, '');
      const titleNorm = (top.item.question ?? '').replace(/[？?！!。.,，\s]/g, '');
      if (
        qNorm.length >= 5 &&
        qNorm.length <= 36 &&
        qNorm !== titleNorm &&
        !similarSeen.has(qNorm)
      ) {
        similarSeen.add(qNorm);
        const list = similarMap[top.item.source] ?? [];
        if (list.length < 8) {
          list.push(t.question);
          similarMap[top.item.source] = list;
        }
      }
    } else if (!top || top.score < 0.56) {
      unmatchedTurns.push({
        ...t,
        bestScore: top?.score ?? 0,
        bestKbSource: top?.item.source ?? '',
      });
    }
  }

  // 写入官方知识库相似问映射（100% 不改动官方答案，仅增强口语召回）
  const similarPath = path.join(kbDir, '.similar-questions.json');
  await fs.writeFile(similarPath, JSON.stringify(similarMap, null, 2), 'utf8');
  const totalSimilarPhrases = Object.values(similarMap).reduce((s, arr) => s + arr.length, 0);
  console.log(
    `[RouteA] 官方库已覆盖 ${matchedToOfficial} 条会话 -> 沉淀 ${totalSimilarPhrases} 条真实客户口语相似问（覆盖 ${Object.keys(similarMap).length} 个官方条目）-> ${similarPath}`,
  );

  // 4. 对官方未覆盖的新问题做语义聚类（因已按时间倒序，每个聚类的代表回复天然就是【最新日期】的回复！）
  interface Cluster {
    representative: ExtractedTurn & { bestScore: number; bestKbSource: string };
    vector: number[];
    count: number;
    sampleQuestions: string[];
  }

  const clusters: Cluster[] = [];
  const capUnmatched = unmatchedTurns.slice(0, 600);
  const batchSize = 32;
  const vectors: number[][] = [];
  for (let i = 0; i < capUnmatched.length; i += batchSize) {
    const batch = capUnmatched.slice(i, i + batchSize);
    const vecs = await embedder.embedTexts(batch.map((b) => b.question));
    vectors.push(...vecs);
  }

  for (let i = 0; i < capUnmatched.length; i += 1) {
    const item = capUnmatched[i];
    const vec = vectors[i];
    if (!vec) continue;

    let merged = false;
    for (const c of clusters) {
      if (cosineSimilarity(vec, c.vector) >= 0.78) {
        c.count += 1;
        if (c.sampleQuestions.length < 4 && !c.sampleQuestions.includes(item.question)) {
          c.sampleQuestions.push(item.question);
        }
        merged = true;
        break;
      }
    }
    if (!merged) {
      clusters.push({
        representative: item,
        vector: vec,
        count: 1,
        sampleQuestions: [item.question],
      });
    }
  }

  // 按出现频次降序、最新日期降序输出增量清单
  clusters.sort((a, b) => b.count - a.count || b.representative.timestamp - a.representative.timestamp);

  const outXlsx = path.resolve(process.cwd(), './drafts/路线A_高频新问题增量(最新回复优先).xlsx');
  await fs.mkdir(path.dirname(outXlsx), { recursive: true });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('高频未覆盖新问题(最新优先)');
  ws.columns = [
    { header: '出现频次', key: 'count', width: 10 },
    { header: '最新日期', key: 'dateStr', width: 13 },
    { header: '客户典型问法', key: 'question', width: 38 },
    { header: '其他相似问法汇总', key: 'variants', width: 40 },
    { header: '最新客服回复（以最新为主）', key: 'reply', width: 56 },
    { header: '最接近官方知识库(低分参考)', key: 'kbHint', width: 34 },
    { header: '来源坐席', key: 'staff', width: 16 },
  ];
  ws.getRow(1).font = { bold: true };
  for (const c of clusters.slice(0, 120)) {
    ws.addRow({
      count: c.count,
      dateStr: c.representative.dateStr,
      question: c.representative.question,
      variants: c.sampleQuestions.slice(1).join(' | '),
      reply: c.representative.staffReply,
      kbHint: c.representative.bestKbSource
        ? `[${c.representative.bestScore.toFixed(2)}] ${c.representative.bestKbSource}`
        : '无',
      staff: c.representative.staffLabel,
    });
  }
  ws.eachRow((row) => {
    row.alignment = { vertical: 'top', wrapText: true };
  });
  await wb.xlsx.writeFile(outXlsx);

  console.log(
    `[RouteA] 完成！未覆盖会话 ${unmatchedTurns.length} 条 -> 语义聚类为 ${clusters.length} 个主题（Top 120 已写入 ${outXlsx}）`,
  );
  console.log('\n=== TOP 10 高频未覆盖新问题（按最新回复优先） ===');
  for (const c of clusters.slice(0, 10)) {
    console.log(
      `- [${c.count}次 | 最新:${c.representative.dateStr}] ${c.representative.question} => ${c.representative.staffReply.slice(0, 55)}`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

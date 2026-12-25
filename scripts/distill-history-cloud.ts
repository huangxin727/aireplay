import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import OpenAI from 'openai';
import { loadKnowledgeDirectory } from '../src/kb/loader.js';
import { isPoctOrOffDomain } from '../src/kb/poctFilter.js';
import { KnowledgeBaseRetriever, tokenize } from '../src/kb/retriever.js';
import {
  mergeMessagesByGroup,
  sanitizeCaseText,
  unsafe,
  type Message,
  type SessionMeta,
} from '../src/learning/cases.js';

interface DistillTurn {
  groupKey: string;
  question: string;
  staffReplies: string[];
  tokenSet: Set<string>;
}

interface QuestionCluster {
  id: number;
  representative: string;
  count: number;
  sampleQuestions: string[];
  sampleReplies: string[];
  tokenSet: Set<string>;
}

interface DistilledPlaybookCandidate {
  id: string;
  clusterKey: string;
  module: string;
  title: string;
  symptoms: string[];
  colloquialIntents: string[];
  preconditions: string[];
  diagnosticQuestions: string[];
  resolutionSteps: string[];
  escalationBoundary: string;
  frequency: number;
  sampleQuestions: string[];
}

interface SkippedCluster {
  clusterKey: string;
  representative: string;
  count: number;
  reason: string;
}

interface FailedCluster {
  clusterKey: string;
  representative: string;
  count: number;
  reason: string;
}

interface DistillOutputFile {
  generatedAt: string;
  model: string;
  stats: {
    sessions: number;
    groups: number;
    cleanedTurns: number;
    clustersMatched: number;
    processed: number;
    distilledPlaybooks: number;
    skipped: number;
    failed: number;
  };
  playbooks: DistilledPlaybookCandidate[];
  skipped: SkippedCluster[];
  failed: FailedCluster[];
}

const GREETING_ONLY_RE =
  /^(?:老师|你好|您好|在吗|在不在|请问|谢谢|感谢|好的|好滴|嗯+|哦+|收到|明白|ok|辛苦了|麻烦了|拜托|稍等|不客气|不用谢)[吗呢啊呀哦哈啦~～!！。.,，\s]*$/i;

const VISITOR_NOISE_RE =
  /我已经添加了你|现在我们可以开始聊天|撤回了一条消息|发起了(?:语音|视频)|订单id:|总额:|商家:|下单:|^(?:老师|你好|您好|请问|麻烦|帮我|帮忙|看看)*[，,。！!？?\s]*(?:这[个是]|那[个是]|现在)?(?:怎么回事|什么情况|什么原因|什么意思|怎么操作|怎么弄|怎么办|咋办|咋弄|对接一下(?:服务)?|客户已开通(?:麻烦)?对接一下)[啊呀呢嘛吧哦？?！!。.,，\s]*$/i;

const AUTO_STAFF_RE =
  /^(?:[{[]|您好，欢迎|你好，欢迎|欢迎咨询|感谢您的咨询|请您先别着急|我正在火速|收到您的问题|已经收到您的问题|已成功转接|正在为您转接|系统提示|麻烦稍等|稍等[，,。！!一下会儿哦]|好的老师[，,]?有问题随时)/;

const DISTILL_SYSTEM_PROMPT = [
  '你是光谱云诊（基层诊所 HIS SaaS）知识架构师。',
  '下面给你一组经过脱敏和聚类的高频真实客户提问、人工客服的历史真实答复摘录，以及检索到的【官方权威资料（操作手册/截图菜单路径与控件/七鱼官方常用语）】。',
  '请提炼为 1 条结构化排障 Playbook 候选（严格输出单个合法 JSON 对象，不要包含额外解释文字）：',
  '{',
  '  "id": "简短中文唯一标识（4-16字）",',
  '  "module": "库存管理|收费退费|问诊处方|医保追溯码|打印设备|安装登录|账号权限|统计报表|其他",',
  '  "title": "标准问题标题（10-40字）",',
  '  "symptoms": ["典型症状或报错原文"],',
  '  "colloquialIntents": ["3-6条真实口语问法"],',
  '  "preconditions": ["必须先核对的前提条件或系统开关/权限"],',
  '  "diagnosticQuestions": ["最多2句关键分叉追问"],',
  '  "resolutionSteps": ["优先采用官方权威资料的准确菜单路径、按钮控件与标准口径；历史会话仅用于补充口语问法、追问分叉与官方未覆盖的实战排障；严禁编造菜单按钮或包含远程协助/加微信话术"],',
  '  "escalationBoundary": "什么情况必须转人工处理（不代办、不承诺后台修改）"',
  '}',
  '必须输出 {"skip": true, "reason": "简短原因"} 的情况：',
  '1. 属于 POCT 检验设备/血球仪/慢病仪/试条试剂盒/光谱小屋耗材采购退货/蓝牙热敏机返修等非光谱云诊 SaaS 问题；',
  '2. 属于纯个案/纯催进度/纯远程代办/纯寒暄，或既无官方资料支撑又无客服明确可复用步骤。',
].join('\n');

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const t of a) {
    if (b.has(t)) shared += 1;
  }
  return shared / (a.size + b.size - shared);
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: number }).status;
  if (typeof status === 'number' && (status === 429 || status >= 500 || status === 408)) {
    return true;
  }
  const msg = String((err as { message?: string }).message ?? err).toLowerCase();
  return /429|rate limit|too many requests|timeout|timed out|econnreset|etimedout|socket hang up|50[0234]|overloaded|temporarily/.test(
    msg,
  );
}

async function loadHistoryTurns(inputDir: string, episodeGapMs = 30 * 60_000): Promise<{
  sessionCount: number;
  groupCount: number;
  turns: DistillTurn[];
}> {
  const names = (await fs.readdir(inputDir)).sort();
  const sessionMetas = new Map<string, SessionMeta>();
  const sessionMessages = new Map<string, Message[]>();

  for (const name of names) {
    if (/^session_.*\.json$/i.test(name)) {
      const raw = JSON.parse((await fs.readFile(path.join(inputDir, name), 'utf8')).replace(/^\uFEFF/, '')) as Record<
        string,
        SessionMeta
      >;
      for (const [id, meta] of Object.entries(raw)) sessionMetas.set(id, meta);
    } else if (/^message_.*\.json$/i.test(name)) {
      const raw = JSON.parse((await fs.readFile(path.join(inputDir, name), 'utf8')).replace(/^\uFEFF/, '')) as Record<
        string,
        Message[]
      >;
      for (const [id, msgs] of Object.entries(raw)) {
        if (!Array.isArray(msgs)) continue;
        const prev = sessionMessages.get(id);
        if (prev) prev.push(...msgs);
        else sessionMessages.set(id, [...msgs]);
      }
    }
  }

  const grouped = mergeMessagesByGroup(sessionMessages, sessionMetas);
  const turns: DistillTurn[] = [];

  for (const [groupKey, messages] of grouped.entries()) {
    const episodes: Message[][] = [];
    let current: Message[] = [];
    for (const m of messages) {
      if (Number(m.autoReply) === 1 || ![0, 1].includes(Number(m.from)) || Number(m.mType) !== 1) continue;
      if (current.length > 0 && m.time - current.at(-1)!.time > episodeGapMs) {
        episodes.push(current);
        current = [];
      }
      current.push(m);
    }
    if (current.length > 0) episodes.push(current);

    for (const ep of episodes) {
      const visitorMsgs: string[] = [];
      const staffMsgs: string[] = [];
      for (const m of ep) {
        const rawText = typeof m.msg === 'string' ? m.msg.trim() : '';
        if (!rawText || rawText.startsWith('{') || rawText.startsWith('[')) continue;
        const clean = sanitizeCaseText(rawText);
        if (!clean || GREETING_ONLY_RE.test(clean) || unsafe(clean)) continue;
        if (Number(m.from) === 1) {
          if (clean.length >= 6 && clean.length <= 160 && !VISITOR_NOISE_RE.test(clean)) {
            visitorMsgs.push(clean);
          }
        } else {
          if (!AUTO_STAFF_RE.test(clean) && clean.length >= 10 && clean.length <= 320) {
            staffMsgs.push(clean);
          }
        }
      }
      if (visitorMsgs.length === 0 || staffMsgs.length === 0) continue;
      const question = visitorMsgs[0];
      // 入口阶段即彻底过滤 POCT 硬件/耗材/光谱小屋等非光谱云诊 SaaS 会话
      if (isPoctOrOffDomain(`${question} ${staffMsgs.slice(0, 2).join(' ')}`)) continue;
      const tokens = new Set(tokenize(question));
      if (tokens.size < 3) continue;
      turns.push({
        groupKey,
        question,
        staffReplies: staffMsgs.slice(0, 3),
        tokenSet: tokens,
      });
    }
  }

  return { sessionCount: sessionMessages.size, groupCount: grouped.size, turns };
}

function clusterTurns(turns: DistillTurn[], minClusterSize: number): QuestionCluster[] {
  const clusters: QuestionCluster[] = [];
  const tokenToClusters = new Map<string, number[]>();
  const MAX_POSTING = 400;

  for (const t of turns) {
    const candidateIdx = new Set<number>();
    for (const tok of t.tokenSet) {
      const list = tokenToClusters.get(tok);
      if (!list || list.length > MAX_POSTING) continue;
      for (const idx of list) candidateIdx.add(idx);
    }

    let best: QuestionCluster | undefined;
    let bestSim = 0;
    for (const idx of candidateIdx) {
      const c = clusters[idx];
      const sim = jaccard(t.tokenSet, c.tokenSet);
      if (sim >= 0.42 && sim > bestSim) {
        bestSim = sim;
        best = c;
      }
    }

    if (best) {
      best.count += 1;
      if (best.sampleQuestions.length < 6 && !best.sampleQuestions.includes(t.question)) {
        best.sampleQuestions.push(t.question);
      }
      for (const reply of t.staffReplies) {
        if (best.sampleReplies.length < 6 && !best.sampleReplies.includes(reply)) {
          best.sampleReplies.push(reply);
        }
      }
    } else {
      const newIdx = clusters.length;
      clusters.push({
        id: newIdx + 1,
        representative: t.question,
        count: 1,
        sampleQuestions: [t.question],
        sampleReplies: [...t.staffReplies].slice(0, 6),
        tokenSet: t.tokenSet,
      });
      for (const tok of t.tokenSet) {
        const list = tokenToClusters.get(tok);
        if (!list) tokenToClusters.set(tok, [newIdx]);
        else if (list.length <= MAX_POSTING) list.push(newIdx);
      }
    }
  }

  return clusters
    .filter((c) => c.count >= minClusterSize)
    .sort((a, b) => b.count - a.count);
}

async function callWithRetry(
  client: OpenAI,
  baseUrl: string,
  model: string,
  userPayload: string,
  maxRetries = 4,
): Promise<string> {
  const extra =
    /(?:dashscope|maas)\.aliyuncs\.com/i.test(baseUrl) && /^(?:qwen[34]|deepseek-v4)/i.test(model)
      ? { enable_thinking: false }
      : {};

  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const res = await client.chat.completions.create({
        model,
        temperature: 0.1,
        max_tokens: 2048,
        messages: [
          { role: 'system', content: DISTILL_SYSTEM_PROMPT },
          { role: 'user', content: userPayload },
        ],
        ...extra,
      } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming);

      const content = res.choices[0]?.message?.content ?? '';
      if (!content.trim()) {
        throw new Error('模型返回内容为空');
      }
      return content;
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isRetryableError(err)) {
        const delayMs = Math.min(30_000, 1500 * 2 ** attempt + Math.floor(Math.random() * 800));
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string', default: './sessions_data' },
      'kb-dir': { type: 'string', default: process.env.KB_DIR || './knowledge' },
      out: { type: 'string', default: './drafts/cloud-distilled-playbooks.json' },
      limit: { type: 'string', default: '30' },
      'min-cluster': { type: 'string', default: '3' },
      concurrency: { type: 'string', default: '5' },
      model: { type: 'string', default: process.env.DISTILL_MODEL || 'deepseek-v4-pro' },
      resume: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const inputDir = path.resolve(process.cwd(), values.dir!);
  const kbDir = path.resolve(process.cwd(), values['kb-dir']!);
  const outPath = path.resolve(process.cwd(), values.out!);
  const limit = Math.max(1, Number.parseInt(values.limit!, 10) || 30);
  const minCluster = Math.max(1, Number.parseInt(values['min-cluster']!, 10) || 3);
  const concurrency = Math.max(1, Math.min(20, Number.parseInt(values.concurrency!, 10) || 5));
  const model = values.model!;
  const resume = Boolean(values.resume);
  const dryRun = Boolean(values['dry-run']);

  console.log(`[distill-history-cloud] 扫描目录: ${inputDir}`);
  const { sessionCount, groupCount, turns } = await loadHistoryTurns(inputDir);
  const clusters = clusterTurns(turns, minCluster);
  const selected = clusters.slice(0, limit);

  console.log(
    `[distill-history-cloud] 会话=${sessionCount}, 群聊组=${groupCount}, 脱敏有效轮次=${turns.length}, 达标聚类(>=${minCluster})=${clusters.length}, 本次目标=${selected.length}, concurrency=${concurrency}, model=${model}`,
  );

  if (dryRun) {
    console.log('\n=== DRY-RUN Top 高频问题簇预览（不调用云端 API） ===');
    for (const c of selected.slice(0, 15)) {
      console.log(`- [${c.count}次] ${c.representative} | 客服示例: ${(c.sampleReplies[0] ?? '').slice(0, 60)}`);
    }
    return;
  }

  const baseUrl = (process.env.LLM_BASE_URL ?? '').trim();
  const apiKey = (process.env.LLM_API_KEY ?? '').trim();
  if (!baseUrl || !apiKey) {
    throw new Error('缺少 LLM_BASE_URL 或 LLM_API_KEY，请在 .env 中配置云端模型凭据（或使用 --dry-run 仅统计聚类）');
  }

  // 支持 --resume：读取已有 checkpoint，跳过已成功提炼或模型明确判定 skip 的簇，仅补跑未处理或瞬时失败的簇
  const playbookMap = new Map<string, DistilledPlaybookCandidate>();
  const skippedMap = new Map<string, SkippedCluster>();
  const failedMap = new Map<string, FailedCluster>();

  if (resume) {
    try {
      const existing = JSON.parse(await fs.readFile(outPath, 'utf8')) as Partial<DistillOutputFile>;
      for (const p of existing.playbooks ?? []) {
        const key = p.clusterKey || p.sampleQuestions?.[0] || p.title;
        if (key) playbookMap.set(key, { ...p, clusterKey: key });
      }
      for (const s of existing.skipped ?? []) {
        const key = s.clusterKey || s.representative;
        if (key) skippedMap.set(key, { ...s, clusterKey: key });
      }
      console.log(
        `[distill-history-cloud] --resume 加载既有进度: 已提炼=${playbookMap.size}, 已skip=${skippedMap.size}`,
      );
    } catch {
      console.log('[distill-history-cloud] --resume 未找到既有文件，将从头开始');
    }
  }

  const todo = selected.filter((c) => !playbookMap.has(c.representative) && !skippedMap.has(c.representative));
  console.log(`[distill-history-cloud] 待处理簇=${todo.length}（已跳过既有=${selected.length - todo.length}）`);

  // 加载官方知识库（排除 POCT 培训手册、审核案例与已有 Playbook），供蒸馏阶段优先以官方手册/识图路径校准步骤
  const kbItems = (await loadKnowledgeDirectory(kbDir)).filter(
    (it) =>
      !it.reviewedCase &&
      !it.correction &&
      !it.id.startsWith('playbook:') &&
      !it.source.startsWith('POCT客服对接流程培训.docx'),
  );
  const officialKb = new KnowledgeBaseRetriever(kbItems);
  console.log(`[distill-history-cloud] 已加载纯光谱云诊官方权威资料 ${officialKb.size} 条用于步骤校准`);

  const client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: 120_000, maxRetries: 0 });
  const startedAt = Date.now();
  let completedThisRun = 0;
  let lastCheckpoint = 0;
  let flushChain: Promise<void> = Promise.resolve();

  const buildOutput = (): DistillOutputFile => {
    const playbooks = Array.from(playbookMap.values()).sort((a, b) => b.frequency - a.frequency);
    const skipped = Array.from(skippedMap.values()).sort((a, b) => b.count - a.count);
    const failed = Array.from(failedMap.values()).sort((a, b) => b.count - a.count);
    return {
      generatedAt: new Date().toISOString(),
      model,
      stats: {
        sessions: sessionCount,
        groups: groupCount,
        cleanedTurns: turns.length,
        clustersMatched: clusters.length,
        processed: playbooks.length + skipped.length + failed.length,
        distilledPlaybooks: playbooks.length,
        skipped: skipped.length,
        failed: failed.length,
      },
      playbooks,
      skipped,
      failed,
    };
  };

  const scheduleCheckpoint = (force = false): Promise<void> => {
    if (!force && completedThisRun - lastCheckpoint < 10) return flushChain;
    lastCheckpoint = completedThisRun;
    const snapshot = JSON.stringify(buildOutput(), null, 2) + '\n';
    flushChain = flushChain.then(() => atomicWrite(outPath, snapshot));
    return flushChain;
  };

  const processOne = async (cluster: QuestionCluster): Promise<void> => {
    const key = cluster.representative;
    const searchQ = [cluster.representative, ...cluster.sampleQuestions.slice(0, 2)].join(' ');
    const officialHits = officialKb.search(searchQ, 3, 0.25).map((h) => ({
      source: h.item.source,
      title: h.item.question ?? '',
      content: (h.item.answer || h.item.content).slice(0, 650),
    }));
    const userPayload = JSON.stringify(
      {
        frequency: cluster.count,
        sampleQuestions: cluster.sampleQuestions,
        sampleStaffReplies: cluster.sampleReplies,
        officialReferences: officialHits,
      },
      null,
      2,
    );

    try {
      const rawText = await callWithRetry(client, baseUrl, model, userPayload);
      const parsed = parseJsonLoose(rawText);
      if (!parsed) {
        failedMap.set(key, { clusterKey: key, representative: key, count: cluster.count, reason: 'JSON解析失败' });
        return;
      }
      if (parsed.skip === true) {
        failedMap.delete(key);
        skippedMap.set(key, {
          clusterKey: key,
          representative: key,
          count: cluster.count,
          reason: String(parsed.reason ?? '非通用个案'),
        });
        return;
      }

      const toStrArr = (v: unknown): string[] =>
        Array.isArray(v)
          ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
          : [];

      const title = String(parsed.title ?? '').trim();
      const steps = toStrArr(parsed.resolutionSteps);
      if (!title || steps.length === 0) {
        failedMap.delete(key);
        skippedMap.set(key, {
          clusterKey: key,
          representative: key,
          count: cluster.count,
          reason: '缺少有效标题或可复用步骤',
        });
        return;
      }

      failedMap.delete(key);
      playbookMap.set(key, {
        id: String(parsed.id ?? `cluster-${cluster.id}`).trim(),
        clusterKey: key,
        module: String(parsed.module ?? '其他').trim() || '其他',
        title,
        symptoms: toStrArr(parsed.symptoms),
        colloquialIntents: toStrArr(parsed.colloquialIntents),
        preconditions: toStrArr(parsed.preconditions),
        diagnosticQuestions: toStrArr(parsed.diagnosticQuestions).slice(0, 2),
        resolutionSteps: steps,
        escalationBoundary: String(parsed.escalationBoundary ?? '').trim(),
        frequency: cluster.count,
        sampleQuestions: cluster.sampleQuestions,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failedMap.set(key, { clusterKey: key, representative: key, count: cluster.count, reason: msg });
    } finally {
      completedThisRun += 1;
      if (completedThisRun % 10 === 0 || completedThisRun === todo.length) {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        console.log(
          `  [进度 ${completedThisRun}/${todo.length} | ${elapsedSec}s] Playbook=${playbookMap.size}, skip=${skippedMap.size}, fail=${failedMap.size}`,
        );
        void scheduleCheckpoint(false);
      }
    }
  };

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= todo.length) break;
      await processOne(todo[idx]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, todo.length)) }, () => worker()));
  await scheduleCheckpoint(true);

  const finalOut = buildOutput();
  const totalSec = Math.round((Date.now() - startedAt) / 1000);
  console.log(
    `\n[distill-history-cloud] 完成 (${totalSec}s)！Playbook=${finalOut.stats.distilledPlaybooks}, skip=${finalOut.stats.skipped}, failed=${finalOut.stats.failed} -> ${outPath}`,
  );
}

main().catch((err) => {
  console.error('[distill-history-cloud] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

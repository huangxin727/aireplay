import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import OpenAI from 'openai';
import { loadKnowledgeDirectory, type KnowledgeItem } from '../src/kb/loader.js';

interface ExtractedSectionGuide {
  id: string;
  source: string;
  title: string;
  imageCount: number;
  totalSectionImages?: number;
  originalText: string;
  extracted: {
    menuPath: string;
    controlsAndSwitches: string[];
    preconditions: string[];
    keySteps: string[];
    terminal: string;
    notes: string;
  };
}

interface FailedSection {
  id?: string;
  source: string;
  reason: string;
}

const EXTRACT_VLM_PROMPT = [
  '你是光谱云诊（基层诊所 HIS 系统）产品操作界面分析助手。',
  '下面给你某一知识库章节的原标题、文字说明以及对应的官方操作截图。',
  '请仔细阅读截图中的真实菜单路径、按钮名称、勾选开关、弹窗字段与标注红框，严格只输出一个合法 JSON 对象（不要输出任何额外说明，严禁编造截图中看不到的菜单或按钮）：',
  '{',
  '  "menuPath": "如：顶部【管理】→ 左侧【打印设置】→ 【处方】",',
  '  "controlsAndSwitches": ["截图中可见的关键按钮、复选框、开关、标签页名称"],',
  '  "preconditions": ["执行该操作前必须满足的前提条件或权限要求"],',
  '  "keySteps": ["结合原文与截图整理出的清晰步骤（1-5步）"],',
  '  "terminal": "电脑端|手机端|网页端|通用",',
  '  "notes": "截图中可见的重要提示、灰显条件或易错点"',
  '}',
].join('\n');

const MAX_RAW_IMAGE_BYTES_PER_REQUEST = 6 * 1024 * 1024;
const CHECKPOINT_EVERY = 10;

function sourcePriority(source: string): number {
  if (source.startsWith('光谱云诊系统操作手册.docx')) return 0;
  if (source.startsWith('光谱云诊标准常见回复库(图文版).docx')) return 1;
  if (source.startsWith('会话高频补充问题.docx')) return 2;
  if (source.startsWith('疑难问题.docx')) return 3;
  if (source.startsWith('POCT客服对接流程培训.docx')) return 4;
  return 5;
}

function documentNameOf(source: string): string {
  const idx = source.indexOf(' > ');
  return idx >= 0 ? source.slice(0, idx).trim() : source.trim();
}

function mimeFromPath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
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
  await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
  await fs.rename(tmp, file);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof OpenAI.APIError) {
    const s = err.status ?? 0;
    return s === 429 || s === 408 || s === 409 || s >= 500;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate.?limit|timeout|timed out|ECONNRESET|ETIMEDOUT|ENOTFOUND|50[0234]|fetch failed|socket/i.test(msg);
}

function isPayloadLimitError(err: unknown): boolean {
  if (err instanceof OpenAI.APIError) {
    if (err.status === 413) return true;
    if (err.status === 400 && /size|large|token|length|limit|image/i.test(err.message)) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /413|payload|too large|exceed|context length|image.*size/i.test(msg);
}

function extraBodyForVisionModel(baseUrl: string, model: string): Record<string, unknown> {
  if (!/(?:dashscope|maas)\.aliyuncs\.com/i.test(baseUrl)) return {};
  if (/^(?:qwen[34]|deepseek-v4)/i.test(model)) return { enable_thinking: false };
  return {};
}

async function loadImageParts(
  imgPaths: string[],
  maxCount: number,
  maxTotalBytes: number,
): Promise<{ parts: Array<{ type: 'image_url'; image_url: { url: string } }>; loadedCount: number; totalBytes: number }> {
  const parts: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
  let totalBytes = 0;
  for (const imgPath of imgPaths.slice(0, maxCount)) {
    try {
      const buf = await fs.readFile(imgPath);
      if (parts.length > 0 && totalBytes + buf.byteLength > maxTotalBytes) {
        continue;
      }
      const dataUrl = `data:${mimeFromPath(imgPath)};base64,${buf.toString('base64')}`;
      parts.push({ type: 'image_url', image_url: { url: dataUrl } });
      totalBytes += buf.byteLength;
    } catch {
      // 单张图片缺失时跳过继续
    }
  }
  return { parts, loadedCount: parts.length, totalBytes };
}

async function callVlmWithRetry(
  client: OpenAI,
  baseUrl: string,
  model: string,
  item: KnowledgeItem & { images: string[] },
  maxImages: number,
): Promise<{ parsed: Record<string, unknown>; loadedCount: number }> {
  let activeMaxImages = Math.min(maxImages, item.images.length);
  let lastError: unknown;

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const { parts: imgParts, loadedCount } = await loadImageParts(
      item.images,
      activeMaxImages,
      MAX_RAW_IMAGE_BYTES_PER_REQUEST,
    );
    if (loadedCount === 0) {
      throw new Error('未读取到有效本地截图文件');
    }

    const contentParts: Array<
      | { type: 'text'; text: string }
      | { type: 'image_url'; image_url: { url: string } }
    > = [
      {
        type: 'text',
        text: `章节来源：${item.source}\n章节标题：${item.question ?? ''}\n原文文字：\n${item.content}\n\n共附带 ${loadedCount} 张官方操作截图（本节原含 ${item.images.length} 张），请结合截图提取结构化界面与操作信息，严格仅输出 JSON。`,
      },
      ...imgParts,
    ];

    try {
      const res = await client.chat.completions.create({
        model,
        temperature: 0.1,
        max_tokens: 2048,
        ...extraBodyForVisionModel(baseUrl, model),
        messages: [
          { role: 'system', content: EXTRACT_VLM_PROMPT },
          { role: 'user', content: contentParts },
        ],
      });

      const raw = res.choices[0]?.message?.content ?? '';
      const parsed = parseJsonLoose(raw);
      if (parsed) {
        return { parsed, loadedCount };
      }
      lastError = new Error(`VLM 返回 JSON 解析失败 (raw=${raw.slice(0, 120).replace(/\s+/g, ' ')})`);
      if (attempt < 3) {
        await sleep(800 * attempt);
        continue;
      }
      throw lastError;
    } catch (err) {
      lastError = err;
      if (isPayloadLimitError(err) && activeMaxImages > 2) {
        activeMaxImages = Math.max(2, Math.floor(activeMaxImages / 2));
        await sleep(500);
        continue;
      }
      if (attempt < 4 && isRetryableError(err)) {
        const delayMs = Math.round(1500 * Math.pow(2, attempt - 1) + Math.random() * 500);
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'kb-dir': { type: 'string', default: process.env.KB_DIR || './knowledge' },
      out: { type: 'string', default: './drafts/manual-images-extracted.json' },
      limit: { type: 'string', default: '20' },
      'max-images': { type: 'string', default: '6' },
      concurrency: { type: 'string', default: '4' },
      model: { type: 'string', default: process.env.VISION_MODEL || 'qwen3.8-max' },
      resume: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  });

  const kbDir = path.resolve(process.cwd(), values['kb-dir']!);
  const outPath = path.resolve(process.cwd(), values.out!);
  const limit = Math.max(1, Number.parseInt(values.limit!, 10) || 20);
  const maxImages = Math.max(1, Math.min(10, Number.parseInt(values['max-images']!, 10) || 6));
  const concurrency = Math.max(1, Math.min(12, Number.parseInt(values.concurrency!, 10) || 4));
  const model = values.model!;
  const resume = Boolean(values.resume);
  const dryRun = Boolean(values['dry-run']);

  console.log(`[extract-manual-images-cloud] 扫描知识库目录: ${kbDir}`);
  const items = await loadKnowledgeDirectory(kbDir);
  const withImages = items
    .filter((item): item is KnowledgeItem & { images: string[] } =>
      !item.reviewedCase && !item.correction && Array.isArray(item.images) && item.images.length > 0,
    )
    .sort((a, b) => {
      const pDiff = sourcePriority(a.source) - sourcePriority(b.source);
      if (pDiff !== 0) return pDiff;
      const ratioA = a.images.length / Math.max(20, a.content.length);
      const ratioB = b.images.length / Math.max(20, b.content.length);
      return ratioB - ratioA;
    });

  const totalImages = withImages.reduce((sum, item) => sum + item.images.length, 0);
  const selected = withImages.slice(0, limit);

  const existingById = new Map<string, ExtractedSectionGuide>();
  const existingBySource = new Map<string, ExtractedSectionGuide>();
  if (resume) {
    try {
      const rawExisting = await fs.readFile(outPath, 'utf8');
      const parsed = JSON.parse(rawExisting) as { items?: ExtractedSectionGuide[] };
      if (Array.isArray(parsed.items)) {
        for (const row of parsed.items) {
          if (row?.id && row?.extracted) {
            existingById.set(row.id, row);
            existingBySource.set(row.source, row);
          }
        }
      }
      console.log(`[extract-manual-images-cloud] --resume 已加载历史成功记录 ${existingById.size} 节`);
    } catch {
      console.log('[extract-manual-images-cloud] --resume 未发现可复用输出文件，将从头开始');
    }
  }

  const todo = selected.filter((item) => !existingById.has(item.id) && !existingBySource.has(item.source));
  console.log(
    `[extract-manual-images-cloud] 含截图章节=${withImages.length}, 总截图=${totalImages} 张, 目标=${selected.length} 节, 待跑=${todo.length} 节 (model=${model}, concurrency=${concurrency}, maxImages=${maxImages})`,
  );

  if (dryRun) {
    console.log('\n=== DRY-RUN 优先抽取章节预览（不调用云端 VLM API） ===');
    for (const s of todo.slice(0, 30)) {
      console.log(`- [${s.images.length}图 | ${s.content.length}字] ${s.source}`);
    }
    if (todo.length > 30) {
      console.log(`... 其余 ${todo.length - 30} 节略`);
    }
    return;
  }

  const baseUrl = (process.env.VISION_BASE_URL || process.env.LLM_BASE_URL || '').trim();
  const apiKey = (process.env.VISION_API_KEY || process.env.LLM_API_KEY || '').trim();
  if (!baseUrl || !apiKey) {
    throw new Error('缺少 VISION_BASE_URL/LLM_BASE_URL 或对应 API_KEY，请配置 .env（或使用 --dry-run）');
  }

  const client = new OpenAI({ apiKey, baseURL: baseUrl, timeout: 120000, maxRetries: 0 });
  const resultsMap = new Map<string, ExtractedSectionGuide>(existingById);
  const failedMap = new Map<string, FailedSection>();

  let writeChain: Promise<void> = Promise.resolve();
  const buildPayload = () => {
    const orderedResults: ExtractedSectionGuide[] = [];
    for (const item of selected) {
      const hit = resultsMap.get(item.id) ?? existingBySource.get(item.source);
      if (hit) orderedResults.push(hit);
    }
    const failed = [...failedMap.values()];
    const byDocument: Record<string, { sections: number; images: number }> = {};
    let coveredImages = 0;
    let totalSectionImages = 0;
    for (const r of orderedResults) {
      const doc = documentNameOf(r.source);
      byDocument[doc] ??= { sections: 0, images: 0 };
      byDocument[doc].sections += 1;
      byDocument[doc].images += r.imageCount;
      coveredImages += r.imageCount;
      totalSectionImages += r.totalSectionImages ?? r.imageCount;
    }
    return {
      generatedAt: new Date().toISOString(),
      model,
      stats: {
        totalSectionsWithImages: withImages.length,
        totalImages,
        processed: selected.length,
        succeeded: orderedResults.length,
        failed: failed.length,
        coveredImages,
        totalSectionImages,
        byDocument,
      },
      items: orderedResults,
      failed,
    };
  };

  const flushCheckpoint = (tag: string): Promise<void> => {
    writeChain = writeChain.then(async () => {
      const payload = buildPayload();
      await atomicWrite(outPath, JSON.stringify(payload, null, 2) + '\n');
      console.log(
        `  [checkpoint:${tag}] 已原子落盘: 成功=${payload.stats.succeeded}/${selected.length}, 失败=${payload.stats.failed}, 覆盖截图=${payload.stats.coveredImages} 张`,
      );
    });
    return writeChain;
  };

  const toStrArr = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
      : [];

  let nextIdx = 0;
  let completedThisRun = 0;
  const startedAt = Date.now();

  const worker = async () => {
    while (true) {
      const idx = nextIdx;
      if (idx >= todo.length) return;
      nextIdx += 1;
      const item = todo[idx];
      try {
        const { parsed, loadedCount } = await callVlmWithRetry(client, baseUrl, model, item, maxImages);
        resultsMap.set(item.id, {
          id: item.id,
          source: item.source,
          title: item.question ?? item.source,
          imageCount: loadedCount,
          totalSectionImages: item.images.length,
          originalText: item.content,
          extracted: {
            menuPath: String(parsed.menuPath ?? '').trim(),
            controlsAndSwitches: toStrArr(parsed.controlsAndSwitches),
            preconditions: toStrArr(parsed.preconditions),
            keySteps: toStrArr(parsed.keySteps),
            terminal: String(parsed.terminal ?? '电脑端').trim() || '电脑端',
            notes: String(parsed.notes ?? '').trim(),
          },
        });
        failedMap.delete(item.id);
        completedThisRun += 1;
        console.log(
          `  [${resultsMap.size}/${selected.length}] 已抽取: ${item.source} (${loadedCount}/${item.images.length}图)`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failedMap.set(item.id, { id: item.id, source: item.source, reason: msg });
        completedThisRun += 1;
        console.warn(`  [失败 ${completedThisRun}/${todo.length}] ${item.source}: ${msg}`);
      }

      if (completedThisRun % CHECKPOINT_EVERY === 0) {
        await flushCheckpoint(`${completedThisRun}`);
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, todo.length)) }, () => worker());
  await Promise.all(workers);
  await flushCheckpoint('final');

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  const finalPayload = buildPayload();
  console.log(
    `\n[extract-manual-images-cloud] 完成！耗时 ${elapsedSec}s | 成功 ${finalPayload.stats.succeeded}/${selected.length} 节 | 失败 ${finalPayload.stats.failed} 节 | 覆盖截图 ${finalPayload.stats.coveredImages} 张 -> ${outPath}`,
  );
}

main().catch((err) => {
  console.error('[extract-manual-images-cloud] 执行失败:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

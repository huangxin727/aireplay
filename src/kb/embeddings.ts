import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export interface EmbeddingProvider {
  readonly model: string;
  embedTexts(texts: string[]): Promise<number[][]>;
}

/**
 * 基于本地 Ollama `/api/embed` 的中文语义向量客户端（默认 bge-m3）：
 * - 支持批量向量化（RTX 4060 Ti 379 条知识库首次向量化仅需 ~2-3 秒）
 * - 支持按内容哈希持久化到本地磁盘缓存，重启/热重载几乎 0 耗时
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(options: { baseUrl: string; model: string; timeoutMs?: number }) {
    // 兼容传入带 /v1 后缀的 LLM_BASE_URL，自动归一到 Ollama 根地址
    this.baseUrl = options.baseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '');
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 20000;
  }

  async embedTexts(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          input: texts,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`Ollama embed HTTP ${res.status}`);
      }

      const data = (await res.json()) as { embeddings?: number[][] };
      if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
        throw new Error('Ollama embed 返回向量数量不匹配');
      }
      return data.embeddings;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * OpenAI 兼容云端 Embedding 客户端（支持阿里云百炼 text-embedding-v3/v4、硅基流动 BAAI/bge-m3 等）：
 * - 自动按 batchSize 分批请求（兼容百炼单次最多 10 条的限制）
 * - 适用于无 GPU 的 2C2G 云服务器，彻底摆脱本地 Ollama 内存占用
 */
export class OpenAiEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly batchSize: number;

  constructor(options: {
    baseUrl: string;
    model: string;
    apiKey?: string;
    timeoutMs?: number;
    batchSize?: number;
  }) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.model = options.model;
    this.apiKey = (options.apiKey ?? '').trim();
    this.timeoutMs = options.timeoutMs ?? 20000;
    this.batchSize = Math.max(1, Math.min(32, options.batchSize ?? 10));
  }

  async embedTexts(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const results: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const batchVectors = await this.embedBatch(batch);
      results.push(...batchVectors);
    }
    return results;
  }

  private async embedBatch(texts: string[]): Promise<number[][]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const endpoint = this.baseUrl.endsWith('/embeddings')
      ? this.baseUrl
      : `${this.baseUrl}/embeddings`;
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.model,
          input: texts,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`Cloud embed HTTP ${res.status}${detail ? `: ${detail.slice(0, 120)}` : ''}`);
      }
      const payload = (await res.json()) as {
        data?: Array<{ index?: number; embedding?: number[] }>;
      };
      if (!Array.isArray(payload.data) || payload.data.length !== texts.length) {
        throw new Error('Cloud embed 返回向量数量不匹配');
      }
      const ordered = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      return ordered.map((item) => {
        if (!Array.isArray(item.embedding)) {
          throw new Error('Cloud embed 返回向量格式无效');
        }
        return item.embedding;
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

export function createEmbeddingProvider(options: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  timeoutMs?: number;
}): EmbeddingProvider {
  const normalized = options.baseUrl.trim();
  const isOllama =
    /^https?:\/\/(?:127\.0\.0\.1|localhost|ollama)(?::11434)(?:\/|$)/i.test(normalized) ||
    (!options.apiKey && !/\/v\d+(?:\/|$)|compatible-mode|\/embeddings$/i.test(normalized));
  if (isOllama) {
    return new OllamaEmbeddingProvider({
      baseUrl: normalized,
      model: options.model,
      timeoutMs: options.timeoutMs,
    });
  }
  return new OpenAiEmbeddingProvider(options);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function hashEmbeddingText(model: string, text: string): string {
  return crypto.createHash('md5').update(`${model}\n${text}`).digest('hex');
}

interface DiskCachePayload {
  model: string;
  vectors: Record<string, number[]>;
}

export async function loadEmbeddingCache(cachePath: string, model: string): Promise<Map<string, number[]>> {
  try {
    const raw = await fs.readFile(cachePath, 'utf8');
    const parsed = JSON.parse(raw) as DiskCachePayload;
    if (parsed.model !== model || !parsed.vectors) return new Map();
    return new Map(Object.entries(parsed.vectors));
  } catch {
    return new Map();
  }
}

export async function saveEmbeddingCache(
  cachePath: string,
  model: string,
  vectors: Map<string, number[]>,
): Promise<void> {
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    const payload: DiskCachePayload = {
      model,
      vectors: Object.fromEntries(vectors.entries()),
    };
    await fs.writeFile(cachePath, JSON.stringify(payload), 'utf8');
  } catch {
    // 缓存写入失败不影响主流程
  }
}

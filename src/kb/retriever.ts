import {reviewResources} from '../learning/resources.js';
import {manualChapters,type ManualSection} from './manual.js';
import {correctionKey} from './corrections.js';
import path from 'node:path';
import {
  cosineSimilarity,
  hashEmbeddingText,
  loadEmbeddingCache,
  saveEmbeddingCache,
  type EmbeddingProvider,
} from './embeddings.js';
import type { KnowledgeItem } from './loader.js';
import { expandColloquialQuery, normalizeClinicTypos } from './synonyms.js';

export interface KnowledgeHit {
  item: KnowledgeItem;
  /** 归一化相关性得分（0 ~ 1） */
  score: number;
}

const STOP_CHARS = new Set([
  '的', '了', '吗', '呢', '啊', '吧', '呀', '哦', '嗯', '哈', '是', '在', '有',
  '我', '你', '您', '他', '她', '它', '们', '这', '那', '个', '一', '下', '请问',
  '你好', '您好', '谢谢', '麻烦', '一下', '怎么', '如何', '什么', '可以', '能不能',
]);

/**
 * 轻量中文/中英混合分词器（零原生依赖）：
 * - 英文/数字按完整词切分
 * - 中文按 2-gram + 单字（过滤高频虚词）切分，兼顾召回率与精确度
 */
export function tokenize(text: string): string[] {
  const normalized = text
    .toLowerCase()
    .replace(/[^\u4e00-\u9fa5a-z0-9]+/g, ' ')
    .trim();

  if (!normalized) return [];

  const tokens: string[] = [];
  const segments = normalized.split(/\s+/);

  for (const seg of segments) {
    // 提取英文/数字词
    const alnumMatches = seg.match(/[a-z0-9]+/g);
    if (alnumMatches) {
      tokens.push(...alnumMatches);
    }

    // 提取连续中文串并生成 bigram + 有效单字
    const cjkMatches = seg.match(/[\u4e00-\u9fa5]+/g);
    if (cjkMatches) {
      for (const cjk of cjkMatches) {
        if (cjk.length === 1) {
          if (!STOP_CHARS.has(cjk)) tokens.push(cjk);
          continue;
        }
        for (let i = 0; i < cjk.length - 1; i += 1) {
          const bi = cjk.slice(i, i + 2);
          if (!STOP_CHARS.has(bi)) tokens.push(bi);
        }
        for (let i = 0; i < cjk.length; i += 1) {
          const ch = cjk[i];
          if (!STOP_CHARS.has(ch)) tokens.push(ch);
        }
      }
    }
  }

  return tokens;
}

interface IndexedDoc {
  item: KnowledgeItem;
  searchText: string;
  embedText: string;
  tokenSet: Set<string>;
  tf: Map<string, number>;
  length: number;
  vector?: number[];
}

/**
 * 本地混合检索器（BM25 + 同义词纠错 + 可选本地语义向量 bge-m3 混合召回）。
 * 完全本地运行，带磁盘向量缓存，无需外部向量数据库；向量不可用时自动优雅降级为纯 BM25。
 */
export class KnowledgeBaseRetriever {
  private readonly docs: IndexedDoc[] = [];
  private readonly df = new Map<string, number>();
  private readonly avgDocLen: number;
  private embedder?: EmbeddingProvider;
  private vectorReady = false;

  private readonly exchanges=new Map<string,KnowledgeItem>();
  exchangeFor(key:string){return this.exchanges.get(key);}
  private readonly corrections=new Map<string,KnowledgeItem>();
  private readonly correctionIndex?: KnowledgeBaseRetriever;
  correctionFor(text:string){return this.corrections.get(correctionKey(text));}
  async searchCorrections(query: string, minScore = 0.68): Promise<KnowledgeHit[]> {
    if (!this.correctionIndex || this.correctionIndex.size === 0) return [];
    return this.correctionIndex.searchAsync(query, 2, minScore);
  }

  private readonly caseIndex?: KnowledgeBaseRetriever;

  searchCases(query: string, minScore: number, limit = 1): KnowledgeHit[] {
    return this.caseIndex?.search(query, limit, Math.max(0.7, minScore)) ?? [];
  }

  async searchCasesAsync(query: string, minScore: number, limit = 1): Promise<KnowledgeHit[]> {
    if (!this.caseIndex || this.caseIndex.size === 0) return [];
    return this.caseIndex.searchAsync(query, limit, Math.max(0.68, minScore));
  }

  // 评测使用独立的词法索引，不触发生产向量服务或改变线上索引。
  private readonly evaluationItems:KnowledgeItem[];
  evaluationCopy(){
    const copy=new KnowledgeBaseRetriever(this.evaluationItems);
    copy.routePhrase=this.routePhrase;
    return copy;
  }
  routePhrase?: (question:string,sessionId:string)=>string|undefined;
  readonly manual:ManualSection[];
  readonly guides:ReturnType<typeof reviewResources>;
  constructor(items: KnowledgeItem[]) {
    this.evaluationItems=items;
    this.manual=manualChapters(items);
    this.guides=reviewResources(items);
    const correctionItems: KnowledgeItem[] = [];
    for (const item of items) {
      if (item.correction && item.question) {
        if(item.exchangeKey){this.exchanges.set(item.exchangeKey,item);continue;}
        this.corrections.set(correctionKey(item.question), item);
        correctionItems.push({ ...item, correction: false });
      }
    }
    if (correctionItems.length) {
      this.correctionIndex = new KnowledgeBaseRetriever(correctionItems);
    }
    items = items.filter(item => !item.correction);
    const reviewed = items.filter(item => item.reviewedCase);
    if (reviewed.length) {
      this.caseIndex = new KnowledgeBaseRetriever(reviewed.map(item => ({...item, reviewedCase:false})));
      items = items.filter(item => !item.reviewedCase);
    }
    let totalLen = 0;

    for (const item of items) {
      const kwJoined = (item.keywords ?? []).join(' ');
      const searchText = item.isFaq
        ? `${item.question ?? ''} ${kwJoined} ${item.answer ?? ''}`
        : `${item.question ?? ''} ${kwJoined} ${item.content}`;
      const rawEmbed = item.isFaq
        ? `${item.question ?? ''}\n${kwJoined}\n${item.answer ?? ''}`
        : `${item.question ? `${item.question}\n` : ''}${kwJoined ? `相似问：${kwJoined}\n` : ''}${item.content}`;
      // 长章节保留标题、前半段核心步骤与文末排查/注意事项，避免简单截断导致后半段语义失明
      const embedText = rawEmbed.length <= 720
        ? rawEmbed
        : `${rawEmbed.slice(0, 480)}\n...\n${rawEmbed.slice(-220)}`;
      const tokens = tokenize(searchText);
      const tf = new Map<string, number>();
      const tokenSet = new Set<string>();

      for (const t of tokens) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
        tokenSet.add(t);
      }

      for (const t of tokenSet) {
        this.df.set(t, (this.df.get(t) ?? 0) + 1);
      }

      totalLen += tokens.length;
      this.docs.push({
        item,
        searchText: searchText.toLowerCase(),
        embedText,
        tokenSet,
        tf,
        length: tokens.length || 1,
      });
    }

    this.avgDocLen = this.docs.length > 0 ? totalLen / this.docs.length : 1;
  }

  get size(): number {
    return this.docs.length;
  }

  get hasVectorIndex(): boolean {
    return this.vectorReady;
  }

  getStats(): {
    docs: number;
    faqs: number;
    reviewedCases: number;
    corrections: number;
    manualChapters: number;
    files: Array<{ name: string; count: number; isFaq: boolean }>;
  } {
    let docs = 0;
    let faqs = 0;
    const byFile = new Map<string, { count: number; isFaq: boolean }>();
    for (const d of this.docs) {
      if (d.item.isFaq) faqs += 1;
      else docs += 1;
      const base = (d.item.source || '未知来源').split(/\s*>\s*/)[0].replace(/\[[^\]]+\]$/, '').trim();
      const prev = byFile.get(base);
      if (prev) prev.count += 1;
      else byFile.set(base, { count: 1, isFaq: Boolean(d.item.isFaq) });
    }
    return {
      docs,
      faqs,
      reviewedCases: this.caseIndex?.size ?? 0,
      corrections: this.corrections.size + this.exchanges.size,
      manualChapters: this.manual.length,
      files: Array.from(byFile.entries())
        .map(([name, meta]) => ({ name, count: meta.count, isFaq: meta.isFaq }))
        .sort((a, b) => b.count - a.count),
    };
  }

  listItems(): Array<{
    id: string;
    type: 'doc' | 'faq' | 'reviewed' | 'correction';
    source: string;
    file: string;
    question: string;
    content: string;
    keywords: string[];
    imageCount: number;
  }> {
    const out: Array<{
      id: string;
      type: 'doc' | 'faq' | 'reviewed' | 'correction';
      source: string;
      file: string;
      question: string;
      content: string;
      keywords: string[];
      imageCount: number;
    }> = [];
    const baseName = (src: string) =>
      (src || '未知来源').split(/\s*>\s*/)[0].replace(/\[[^\]]+\]$/, '').trim();

    for (const d of this.docs) {
      const it = d.item;
      out.push({
        id: it.id,
        type: it.isFaq ? 'faq' : 'doc',
        source: it.source,
        file: baseName(it.source),
        question: it.question || it.source,
        content: it.answer || it.content,
        keywords: it.keywords ?? [],
        imageCount: it.images?.length ?? 0,
      });
    }
    if (this.caseIndex) {
      for (const d of this.caseIndex.docs) {
        const it = d.item;
        out.push({
          id: it.id,
          type: 'reviewed',
          source: it.source,
          file: baseName(it.source),
          question: it.question || it.source,
          content: it.answer || it.content,
          keywords: it.keywords ?? [],
          imageCount: it.images?.length ?? 0,
        });
      }
    }
    for (const it of [...this.corrections.values(), ...this.exchanges.values()]) {
      out.push({
        id: it.id,
        type: 'correction',
        source: it.source || '控制台审核纠正',
        file: '控制台审核纠正',
        question: it.question || it.id,
        content: it.answer || it.content,
        keywords: it.keywords ?? [],
        imageCount: it.images?.length ?? 0,
      });
    }
    return out;
  }

  /**
   * 为全部知识条目构建语义向量索引（自动复用 `.kb-images/embeddings-cache.json` 磁盘缓存）。
   */
  async buildVectorIndex(
    embedder: EmbeddingProvider,
    cachePath = path.resolve(process.cwd(), '.kb-images', 'embeddings-cache.json'),
  ): Promise<{ total: number; cached: number; computed: number }> {
    this.embedder = embedder;
    const cache = await loadEmbeddingCache(cachePath, embedder.model);

    const missing: Array<{ doc: IndexedDoc; hash: string }> = [];
    let cachedCount = 0;

    for (const doc of this.docs) {
      const hash = hashEmbeddingText(embedder.model, doc.embedText);
      const hitVec = cache.get(hash);
      if (hitVec && hitVec.length > 0) {
        doc.vector = hitVec;
        cachedCount += 1;
      } else {
        missing.push({ doc, hash });
      }
    }

    // 分批向 Ollama 请求向量（每批 32 条），速度快且不撑爆显存
    const batchSize = 32;
    for (let i = 0; i < missing.length; i += batchSize) {
      const batch = missing.slice(i, i + batchSize);
      const vecs = await embedder.embedTexts(batch.map((m) => m.doc.embedText));
      for (let j = 0; j < batch.length; j += 1) {
        batch[j].doc.vector = vecs[j];
        cache.set(batch[j].hash, vecs[j]);
      }
    }

    if (missing.length > 0) {
      await saveEmbeddingCache(cachePath, embedder.model, cache);
    }

    this.vectorReady = this.docs.some((d) => Boolean(d.vector));
    if (this.correctionIndex && this.correctionIndex.size > 0) {
      await this.correctionIndex.buildVectorIndex(embedder, cachePath).catch(() => undefined);
    }
    if (this.caseIndex && this.caseIndex.size > 0) {
      await this.caseIndex.buildVectorIndex(embedder, cachePath).catch(() => undefined);
    }
    return { total: this.docs.length, cached: cachedCount, computed: missing.length };
  }

  /**
   * 异步混合检索（BM25 + 同义词纠错 + 本地语义向量 bge-m3）。
   * 若未初始化向量索引或向量服务暂时不可用，自动无缝回退到同步 BM25 检索。
   */
  async searchAsync(query: string, topK = 3, minScore = 0.2): Promise<KnowledgeHit[]> {
    if (!this.vectorReady || !this.embedder) {
      return this.search(query, topK, minScore);
    }

    const corrected = normalizeClinicTypos(query);
    if (!corrected) return [];

    // 1. 先算 BM25 + 同义词得分（取较宽候选用于融合）
    const bm25Hits = this.search(corrected, Math.max(topK * 4, 20), 0.05);
    const bm25Map = new Map<string, number>();
    for (const h of bm25Hits) {
      bm25Map.set(h.item.id, h.score);
    }

    // 2. 计算查询向量并与全部文档做余弦相似度
    let queryVec: number[];
    try {
      const [vec] = await this.embedder.embedTexts([corrected]);
      if (!vec || vec.length === 0) {
        return bm25Hits.filter((h) => h.score >= minScore).slice(0, topK);
      }
      queryVec = vec;
    } catch {
      return bm25Hits.filter((h) => h.score >= minScore).slice(0, topK);
    }

    const bm25RankMap = new Map<string, number>();
    bm25Hits.forEach((h, idx) => bm25RankMap.set(h.item.id, idx + 1));

    const vecScored = this.docs.map((doc) => {
      const cos = doc.vector ? cosineSimilarity(queryVec, doc.vector) : 0;
      // bge-m3 典型中文相似度区间：[0.38, 0.80] 线性映射到 [0, 1]
      const vecNorm = Math.max(0, Math.min(1, (cos - 0.38) / 0.42));
      return { doc, vecNorm };
    });
    const vecRanked = [...vecScored]
      .filter((x) => x.vecNorm > 0)
      .sort((a, b) => b.vecNorm - a.vecNorm);
    const vecRankMap = new Map<string, number>();
    vecRanked.forEach((x, idx) => vecRankMap.set(x.doc.item.id, idx + 1));

    const scored: KnowledgeHit[] = [];
    for (const { doc, vecNorm } of vecScored) {
      const bm25Score = bm25Map.get(doc.item.id) ?? 0;
      const bm25Rank = bm25RankMap.get(doc.item.id);
      const vecRank = vecRankMap.get(doc.item.id);
      // RRF 双路一致加权（仅在 BM25 与向量同时召回时提供最高 +0.08 的温和增益）
      const rrfBoost = bm25Rank && vecRank ? Math.min(0.08, (1 / (30 + bm25Rank) + 1 / (30 + vecRank)) * 1.4) : 0;

      // 混合融合：保留 BM25 精准高分，同时让纯语义高相似（字面完全不同的口语问法）也能高分召回
      const hybrid = Math.min(
        1,
        Math.max(bm25Score, bm25Score * 0.55 + vecNorm * 0.55, vecNorm * 0.92) + rrfBoost,
      );
      if (hybrid >= minScore) {
        scored.push({ item: doc.item, score: Number(hybrid.toFixed(4)) });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  search(query: string, topK = 3, minScore = 0.2): KnowledgeHit[] {
    if (this.docs.length === 0) return [];
    const corrected = normalizeClinicTypos(query);
    if (!corrected) return [];

    // 主查询（已纠错）
    const primaryHits = this.scoreQuery(corrected, minScore);
    const expanded = expandColloquialQuery(corrected);
    if (!expanded) {
      return primaryHits.slice(0, topK);
    }

    // 若命中诊所口语同义词，并行按扩展术语再检索一次，每条文档取最高分（不稀释原句精准覆盖率）
    const expandedHits = this.scoreQuery(expanded, minScore);
    const merged = new Map<string, KnowledgeHit>();
    for (const hit of [...primaryHits, ...expandedHits]) {
      const prev = merged.get(hit.item.id);
      if (!prev || hit.score > prev.score) {
        merged.set(hit.item.id, hit);
      }
    }

    return Array.from(merged.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  private scoreQuery(rawQuery: string, minScore: number): KnowledgeHit[] {
    const normalizedQuery = rawQuery.trim().toLowerCase();
    if (!normalizedQuery) return [];

    const queryTokens = Array.from(new Set(tokenize(normalizedQuery)));
    if (queryTokens.length === 0) return [];

    const N = this.docs.length;
    const k1 = 1.2;
    const b = 0.75;

    const scored: KnowledgeHit[] = [];

    for (const doc of this.docs) {
      // 1. 完全相等的 FAQ 问题直接满分
      if (doc.item.isFaq && doc.item.question?.trim().toLowerCase() === normalizedQuery) {
        scored.push({ item: doc.item, score: 1.0 });
        continue;
      }

      // 2. BM25 得分 + 查询词覆盖率
      let bm25 = 0;
      let matchedTokens = 0;

      for (const qt of queryTokens) {
        const freq = doc.tf.get(qt) ?? 0;
        if (freq === 0) continue;
        matchedTokens += 1;

        const docFreq = this.df.get(qt) ?? 1;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        bm25 += idf * ((freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (doc.length / this.avgDocLen))));
      }

      if (matchedTokens === 0) continue;

      const coverage = matchedTokens / queryTokens.length;

      // 3. 关键词精准加权（针对 FAQ 表格的「关键词」列）
      let keywordBoost = 0;
      if (doc.item.keywords && doc.item.keywords.length > 0) {
        for (const kw of doc.item.keywords) {
          if (kw && normalizedQuery.includes(kw.toLowerCase())) {
            keywordBoost = Math.max(keywordBoost, 0.28);
          }
        }
      }

      // 4. 问题/小节标题包含加权
      let titleBoost = 0;
      if (doc.item.question) {
        const qLower = doc.item.question.toLowerCase();
        if (qLower.includes(normalizedQuery) || normalizedQuery.includes(qLower)) {
          titleBoost = 0.25;
        }
      }

      // 归一化到 0 ~ 1
      const bm25Norm = bm25 / (bm25 + 4);
      const finalScore = Math.min(1, coverage * 0.55 + bm25Norm * 0.45 + keywordBoost + titleBoost);

      if (finalScore >= minScore) {
        scored.push({ item: doc.item, score: Number(finalScore.toFixed(4)) });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
  }
}

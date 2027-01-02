import { soldTraceChapter, soldTraceQuery, tracePlatformQuery, platformRecordChapter } from '../domain/traceability.js';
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
import { matchesConfirmedTopic } from './confirmedTopics.js';
import { expandColloquialQuery, normalizeClinicTypos } from './synonyms.js';

export interface KnowledgeHit {
  item: KnowledgeItem;
  /** 归一化相关性得分（0 ~ 1） */
  score: number;
}

/** 兼容契约别名（供云端目录直选路由与编排器复用） */
export type KbSearchHit = KnowledgeHit;

// 多份资料得分触顶时，精确 FAQ 优先，其次为满足场景条件的已确认卡，其他保持原序（跨平台确定性稳定排序）。
function compareHits(query:string, docOrder?: ReadonlyMap<KnowledgeItem, number>) {
  const priority = ({item}:KnowledgeHit) => {
    if (item.isFaq && item.question?.trim().toLowerCase()===query) return 2;
    return matchesConfirmedTopic(item.id,query) ? 1 : 0;
  };
  return (a:KnowledgeHit,b:KnowledgeHit) => {
    const diff = b.score-a.score || priority(b)-priority(a);
    if (diff) return diff;
    const idxA = docOrder?.get(a.item);
    const idxB = docOrder?.get(b.item);
    if (idxA !== undefined && idxB !== undefined && idxA !== idxB) return idxA - idxB;
    return a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0;
  };
}

const STOP_CHARS = new Set([
  '的', '了', '吗', '呢', '啊', '吧', '呀', '哦', '嗯', '哈', '是', '在', '有',
  '我', '你', '您', '他', '她', '它', '们', '这', '那', '个', '一', '下', '请问',
  '你好', '您好', '谢谢', '感谢', '麻烦', '一下', '怎么', '如何', '什么', '可以', '能不能', '能否',
  '老师', '情况', '回事', '问题', '帮忙', '帮我', '看看', '这边', '这个', '那个', '为啥', '咋办', '咋弄',
  '好的', '收到', '明白',
]);

/** 补充高频诊所口语表达扩展（与 synonyms.ts 互补，不修改原句精准覆盖率） */
const EXTRA_COLLOQUIAL_RULES: Array<{ pattern: RegExp; canonical: string }> = [
  { pattern: /开不了单|开不出单|开不了处方|没法开方/i, canonical: '开处方 问诊 搜不到药 药品类型' },
  { pattern: /打不出小票|小票打不出|打不了小票|不出小票|打不出收据/i, canonical: '打印 收费单 收费小票 打印设置 纸张规格' },
  { pattern: /到期日|失效日期|效期/i, canonical: '有效期 采购入库 修改' },
  { pattern: /刷不了医保|医保刷不了|报不了医保|医保报不了/i, canonical: '医保对码 医保结算 医保编码 读卡' },
  { pattern: /读卡器没反应|读不了卡|无法读卡|读卡失败/i, canonical: '医保读卡 读卡插件 重启' },
  { pattern: /退不了费|没法退费|不能退费/i, canonical: '退费 退药 撤销执行 收费' },
  { pattern: /传不上去|上传失败|没同步|同步不了/i, canonical: '码上放心 追溯码 上传 同步 供应商' },
  { pattern: /改不了处方|不能改处方|处方改不了/i, canonical: '未收费 修改处方 已执行 撤销执行' },
  { pattern: /看不到修改|没有修改按钮|修改按钮灰色/i, canonical: '采购入库单 修改 权限 单据状态' },
];

function expandAllColloquials(correctedQuery: string): string | null {
  const base = expandColloquialQuery(correctedQuery);
  const extras: string[] = [];
  for (const rule of EXTRA_COLLOQUIAL_RULES) {
    if (rule.pattern.test(correctedQuery)) {
      extras.push(rule.canonical);
    }
  }
  if (!base && extras.length === 0) return null;
  if (base && extras.length === 0) return base;
  return `${base ?? correctedQuery} ${extras.join(' ')}`;
}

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
  similarTokenSets: Set<string>[];
  tf: Map<string, number>;
  length: number;
  vector?: number[];
}

/**
 * 本地混合检索器（BM25 + 同义词纠错 + 云端目录直选融合 + 可选语义向量混合召回）。
 * 完全本地运行，带磁盘向量缓存，无需外部向量数据库；向量不可用时自动优雅降级为纯 BM25。
 */
export class KnowledgeBaseRetriever {
  private readonly docs: IndexedDoc[] = [];
  private readonly docById = new Map<string, IndexedDoc>();
  private readonly docOrder = new Map<KnowledgeItem, number>();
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
        : `${item.question ? `${item.question}\n` : ''}${kwJoined ? `关键词：${kwJoined}\n` : ''}${item.content}`;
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

      const similarTokenSets = (item.similarQuestions ?? [])
        .map((sq) => new Set(tokenize(sq)))
        .filter((set) => set.size >= 3);

      totalLen += tokens.length;
      const indexed: IndexedDoc = {
        item,
        searchText: searchText.toLowerCase(),
        embedText,
        tokenSet,
        similarTokenSets,
        tf,
        length: tokens.length || 1,
      };
      this.docOrder.set(item, this.docs.length);
      this.docs.push(indexed);
      this.docById.set(item.id, indexed);
    }

    this.avgDocLen = this.docs.length > 0 ? totalLen / this.docs.length : 1;
  }

  get size(): number {
    return this.docs.length;
  }

  get hasVectorIndex(): boolean {
    return this.vectorReady;
  }

  /**
   * 为云端目录直选路由生成紧凑目录摘要（1 行 1 条）：
   * 格式：`[<item.id>] <module/source> | <title> | <简短关键词>`
   * 自动过滤纯空标题/无正文占位节，按来源优先级去重，避免重复标题浪费 Token。
   */
  buildCatalogSummary(maxItems = 260, query = '', candidates: KnowledgeHit[] = []): string {
    const cap = Math.max(1, Math.min(600, Math.floor(maxItems)));
    const sourceRank = (source: string, isFaq: boolean): number => {
      if (source.startsWith('光谱云诊标准常见回复库')) return 0;
      if (isFaq || source.startsWith('七鱼官方常用语知识库')) return 1;
      if (source.startsWith('光谱云诊系统操作手册')) return 2;
      if (source.startsWith('会话高频补充问题')) return 3;
      if (source.startsWith('疑难问题')) return 4;
      if (source.startsWith('POCT客服对接流程培训')) return 5;
      return 6;
    };
    const shortSource = (src: string, isFaq: boolean, question?: string): string => {
      const modMatch = isFaq ? question?.match(/^\[([^\]]+)\]/) : undefined;
      if (modMatch?.[1]) return modMatch[1].trim();
      const base = (src || '知识库').split(/\s*>\s*/)[0].replace(/\[[^\]]+\]$/, '').trim();
      return base
        .replace(/\.docx$|\.xlsx$|\.csv$|\.md$|\.txt$/i, '')
        .replace(/^光谱云诊/, '')
        .replace(/\(图文版\)$/, '')
        .slice(0, 14) || '知识库';
    };

    // 先按本轮相关度排列每个来源，再交错取样，防止常用语挤掉手册和已审流程。
    const terms = new Set(tokenize(normalizeClinicTypos(query)));
    const prior = new Map(candidates.map((hit,i)=>[hit.item.id, 100 + candidates.length - i]));
    const groups = new Map<number, {doc: IndexedDoc; score: number}[]>();
    for (const doc of this.docs) {
      const key = doc.item.source.startsWith('Playbook(') ? 7 : sourceRank(doc.item.source, doc.item.isFaq);
      const group = groups.get(key) ?? [];
      let score = prior.get(doc.item.id) ?? 0;
      for (const term of terms) {
        if (doc.tokenSet.has(term)) score += doc.item.question?.includes(term) ? 4 : 1;
      }
      group.push({doc,score});
      groups.set(key,group);
    }
    const sorted = [...groups.values()].flatMap(group => group
      .sort((a,b)=>b.score-a.score || b.doc.item.content.length-a.doc.item.content.length)
      .map(({doc,score},rank)=>({doc,score,rank})))
      .sort((a,b)=>Number(b.score>=100)-Number(a.score>=100) || a.rank-b.rank || b.score-a.score)
      .map(row=>row.doc);

    const lines: string[] = [];
    const seenKeys = new Set<string>();
    for (const doc of sorted) {
      if (lines.length >= cap) break;
      const item = doc.item;
      const rawTitle = (item.question || '').replace(/^\[[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim();
      const body = (item.answer || item.content || '').replace(/\s+/g, ' ').trim();
      const bodyWithoutTitle = rawTitle && body.startsWith(rawTitle) ? body.slice(rawTitle.length).trim() : body;
      const effectiveTitle = rawTitle || body.slice(0, 42).trim();
      // 过滤纯空标题、仅 1~2 字的大类占位节（无正文且无截图）
      if (effectiveTitle.length < 3) continue;
      if (bodyWithoutTitle.length < 6 && !(item.images && item.images.length > 0)) continue;

      const normKey = effectiveTitle.toLowerCase().replace(/[\s，,。！!？?、；;：:（）()【】]/g, '');
      if (seenKeys.has(normKey)) continue;
      seenKeys.add(normKey);

      const mod = shortSource(item.source, item.isFaq, item.question);
      const kwList = (item.keywords ?? [])
        .map((k) => k.trim())
        .filter((k) => k && k !== mod && !effectiveTitle.includes(k))
        .slice(0, 4);
      const kwSummary = kwList.length > 0
        ? kwList.join('/')
        : bodyWithoutTitle.slice(0, 26).replace(/[|\n\r]/g, ' ').trim();

      const cleanTitle = effectiveTitle.replace(/[|\n\r]/g, ' ').slice(0, 56);
      lines.push(`[${item.id}] ${mod} | ${cleanTitle}${kwSummary ? ` | ${kwSummary}` : ''}`);
    }
    return lines.join('\n');
  }

  /**
   * 融合云端目录直选结果与本地检索候选：
   * - 按 `routedIds` 顺序从正式知识库取出对应条目，赋予 `0.78 - idx * 0.03`（下限 0.55）基础分；
   * - 若条目已在 `baseHits` 中，取两者更高分并给予 +0.04 温和一致加权（上限 1.0）；
   * - 按分数降序截断 `topK`，100% 保持原检索接口向下兼容。
   */
  mergeRoutedHits(baseHits: KnowledgeHit[], routedIds: string[], topK: number): KnowledgeHit[] {
    const cap = Math.max(1, Math.floor(topK));
    const merged = new Map<string, KnowledgeHit>();
    for (const hit of baseHits) {
      const prev = merged.get(hit.item.id);
      if (!prev || hit.score > prev.score) {
        merged.set(hit.item.id, { item: hit.item, score: hit.score });
      }
    }

    const seenRouted = new Set<string>();
    let rank = 0;
    for (const rawId of routedIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || seenRouted.has(id)) continue;
      const doc = this.docById.get(id);
      if (!doc) continue;
      seenRouted.add(id);

      const routeScore = Math.max(0.55, Number((0.78 - rank * 0.03).toFixed(4)));
      rank += 1;

      const existing = merged.get(id);
      if (existing) {
        const fused = Math.min(1, Number((Math.max(existing.score, routeScore) + 0.04).toFixed(4)));
        merged.set(id, { item: doc.item, score: fused });
      } else {
        merged.set(id, { item: doc.item, score: routeScore });
      }
    }

    return Array.from(merged.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, cap);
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
  // 在融合排序之后按正式章节置顶。按标题检索仍须满足原来源、正文与阈值，不能让同名 FAQ 替代手册。
  private prioritizeTrace(query:string,hits:KnowledgeHit[],topK:number,minScore:number) {
    if (topK < 1) return hits;
    const chapter = tracePlatformQuery(query) ? platformRecordChapter : soldTraceQuery(query) ? soldTraceChapter : undefined;
    if (!chapter) return hits;
    const [source,title,evidence] = chapter;
    const manual = this.lexicalSearch(title,20,minScore).find(({item}) =>
      (item.isFaq ? item.source===source && item.question===title : item.source===source+' > '+title)
      && evidence.test(item.answer ?? item.content.slice(title.length)));
    if (!manual) return hits;
    return [manual,...hits.filter(h=>h.item.id!==manual.item.id)].slice(0,topK);
  }

  async searchAsync(query: string, topK = 3, minScore = 0.2): Promise<KnowledgeHit[]> {
    const hits=await this.hybridSearch(query,topK,minScore);
    return this.prioritizeTrace(query,hits,topK,minScore);
  }

  private async hybridSearch(query:string,topK:number,minScore:number) {
    if (!this.vectorReady || !this.embedder) {
      return this.lexicalSearch(query, topK, minScore);
    }

    const corrected = normalizeClinicTypos(query);
    if (!corrected) return [];

    // 1. 先算 BM25 + 同义词得分（取较宽候选用于融合）
    const bm25Hits = this.lexicalSearch(corrected, Math.max(topK * 4, 20), 0.05);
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

    scored.sort(compareHits(corrected.trim().toLowerCase(), this.docOrder));
    return scored.slice(0, topK);
  }

  search(query: string, topK = 3, minScore = 0.2): KnowledgeHit[] {
    return this.prioritizeTrace(query,this.lexicalSearch(query,topK,minScore),topK,minScore);
  }

  private lexicalSearch(query:string,topK:number,minScore:number):KnowledgeHit[] {
    if (this.docs.length === 0) return [];
    const corrected = normalizeClinicTypos(query);
    if (!corrected) return [];

    // 主查询（已纠错）
    const primaryHits = this.scoreQuery(corrected, minScore);
    const expanded = expandAllColloquials(corrected);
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

    const normQuery = corrected.trim().toLowerCase();
    return Array.from(merged.values())
      .sort(compareHits(normQuery, this.docOrder))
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

      // 3. 关键词精准加权（仅针对官方 FAQ 表格的「关键词」列，不含 .similar-questions）
      let keywordBoost = 0;
      if (!doc.item.id.startsWith('code:confirmed:') && doc.item.keywords && doc.item.keywords.length > 0) {
        for (const kw of doc.item.keywords) {
          if (kw && kw.length >= 2 && normalizedQuery.includes(kw.toLowerCase())) {
            keywordBoost = Math.max(keywordBoost, 0.28);
          }
        }
      }

      // 源码卡里的模块名（例如“收费”）不能单独加分。优先匹配受终端和业务状态约束的场景。
      if (doc.item.id.startsWith('code:confirmed:')) {
        const inScope=matchesConfirmedTopic(doc.item.id,normalizedQuery);
        keywordBoost=inScope ? 0.42 : doc.item.keywords?.slice(1).some(kw=>normalizedQuery.includes(kw.toLowerCase())) ? 0.16 : 0;
      }

      // 3b. 清洗后口语相似问仅提供温和低权重辅助分（最高 +0.08，且要求较高词元重叠，杜绝泛句投毒）
      let similarBoost = 0;
      if (normalizedQuery.length >= 6 && doc.similarTokenSets.length > 0) {
        for (const sqTokens of doc.similarTokenSets) {
          let shared = 0;
          for (const qt of queryTokens) {
            if (sqTokens.has(qt)) shared += 1;
          }
          const simRatio = shared / Math.max(queryTokens.length, sqTokens.size);
          if (simRatio >= 0.7) {
            similarBoost = Math.max(similarBoost, 0.08);
            break;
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
      const finalScore = Math.min(1, coverage * 0.55 + bm25Norm * 0.45 + keywordBoost + similarBoost + titleBoost);

      if (finalScore >= minScore) {
        scored.push({ item: doc.item, score: Number(finalScore.toFixed(4)) });
      }
    }

    scored.sort(compareHits(normalizedQuery, this.docOrder));
    return scored;
  }
}

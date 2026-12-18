import path from 'node:path';
import { loadConfig } from '../config/env.js';
import { OllamaEmbeddingProvider } from './embeddings.js';
import { loadKnowledgeDirectory } from './loader.js';
import { KnowledgeBaseRetriever } from './retriever.js';

async function main() {
  const config = loadConfig();
  const query = process.argv.slice(2).join(' ').trim();
  const kbDir = path.resolve(process.cwd(), config.kb.dir);

  const items = await loadKnowledgeDirectory(kbDir);
  const retriever = new KnowledgeBaseRetriever(items);

  console.log(`已加载知识库目录: ${kbDir}`);
  console.log(`共加载条目: ${retriever.size} 条`);

  if (config.kb.vectorEnabled && retriever.size > 0) {
    try {
      const embedder = new OllamaEmbeddingProvider({
        baseUrl: config.kb.embeddingBaseUrl,
        model: config.kb.embeddingModel,
      });
      const stat = await retriever.buildVectorIndex(embedder);
      console.log(`语义向量索引(${embedder.model}): 缓存 ${stat.cached} 条, 新算 ${stat.computed} 条`);
    } catch {
      console.log('语义向量暂不可用，使用 BM25 + 同义词检索');
    }
  }

  if (!query) {
    console.log('用法: npm run kb:test -- "运费怎么算"');
    return;
  }

  const hits = await retriever.searchAsync(query, config.kb.topK, config.kb.minScore);
  console.log(`\n查询: "${query}" -> 命中 ${hits.length} 条:\n`);
  for (const hit of hits) {
    console.log(`[score=${hit.score}] (${hit.item.isFaq ? 'FAQ' : 'DOC'}) ${hit.item.source}`);
    console.log(hit.item.content);
    console.log('---');
  }
}

void main();

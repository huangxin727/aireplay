import {configurePhrases} from './learning/phrases.js';
import {loadCorrections} from './kb/corrections.js';
import path from 'node:path';
import Fastify from 'fastify';
import { AiReplyGenerator } from './ai/llm.js';
import { loadLocalLookupTools, type ReadOnlyLookupTool } from './ai/readOnlyTools.js';
import { loadConfig } from './config/env.js';
import {initializePlaybooks} from './domain/sopPlaybooks.js';
import { createEmbeddingProvider } from './kb/embeddings.js';
import { loadKnowledgeDirectory } from './kb/loader.js';
import { KnowledgeBaseRetriever } from './kb/retriever.js';
import { QiyuOpenApiClient } from './qiyu/client.js';
import { registerQiyuWebhook } from './qiyu/webhook.js';
import { InMemorySessionStore } from './store/memoryStore.js';

export async function buildServer() {
  const config = loadConfig();
  const app = Fastify({
    logger: { level: config.logLevel },
  });

  let kbRetriever: KnowledgeBaseRetriever | undefined;
  let lookupTools: ReadOnlyLookupTool[] = [];
  if (config.kb.enabled) {
    const kbDir = path.resolve(process.cwd(), config.kb.dir);
    await initializePlaybooks(config.kb.dir);
    const items = await loadKnowledgeDirectory(kbDir);
    kbRetriever = new KnowledgeBaseRetriever(items);
    await configurePhrases(config,kbRetriever,await loadCorrections(kbDir));
    lookupTools = await loadLocalLookupTools(kbDir);
    app.log.info({ kbDir, items: kbRetriever.size, lookupTools: lookupTools.length }, '本地知识库已加载');
    if (config.kb.vectorEnabled) {
      const embedder = createEmbeddingProvider({
        baseUrl: config.kb.embeddingBaseUrl,
        model: config.kb.embeddingModel,
        apiKey: config.kb.embeddingApiKey,
      });
      void kbRetriever
        .buildVectorIndex(embedder)
        .then((stats) => app.log.info(stats, '语义向量索引预热完成'))
        .catch((err) => app.log.warn({ err }, '语义向量索引不可用，已降级为 BM25 检索'));
    }
  }

  const qiyuClient = new QiyuOpenApiClient(config.qiyu);
  const replyGenerator = new AiReplyGenerator(config.ai);
  const store = new InMemorySessionStore();

  const debouncer = registerQiyuWebhook(app, {
    config,
    qiyuClient,
    replyGenerator,
    store,
    kbRetriever,
    lookupTools,
  });

  app.get('/health', async () => ({
    status: 'ok',
    aiMode: config.ai.mode,
    kbItems: kbRetriever?.size ?? 0,
    aiStaffId: config.qiyu.aiStaffId || '(未限制)',
  }));

  if (config.qiyu.debugWebhook) {
    app.post<{ Body: { uid: string; sessionId: number | string; content: string } }>(
      '/debug/send-test',
      async (request, reply) => {
        const { uid, sessionId, content } = request.body ?? {};
        if (!uid || !sessionId || !content) {
          return reply.code(400).send({ error: 'uid, sessionId, content 均为必填' });
        }
        const res = await qiyuClient.sendStaffMessage({
          uid,
          sessionId,
          msgType: 'text',
          content,
        });
        return reply.send({ ok: true, qiyuResponse: res });
      },
    );
  }

  app.addHook('onClose', async () => {
    debouncer.dispose();
  });

  return { app, config };
}

async function main() {
  const { app, config } = await buildServer();
  try {
    await app.listen({ port: config.port, host: config.host });
    app.log.info(
      `服务已启动: http://${config.host}:${config.port} | Webhook: POST /qiyu/webhook | AI_MODE=${config.ai.mode}`,
    );
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

const isDirectRun = process.argv[1]?.endsWith('index.ts') || process.argv[1]?.endsWith('index.js');
if (isDirectRun) {
  void main();
}

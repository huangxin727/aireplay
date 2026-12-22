import {configurePhrases} from '../learning/phrases.js';
import {loadCorrections} from '../kb/corrections.js';
import path from 'node:path';
import { AiReplyGenerator } from '../ai/llm.js';
import { ReplyOrchestrator } from '../ai/orchestrator.js';
import { loadLocalLookupTools, type ReadOnlyLookupTool } from '../ai/readOnlyTools.js';
import { OpenAiVisionAnalyzer } from '../ai/vision.js';
import { loadConfig } from '../config/env.js';
import {initializePlaybooks} from '../domain/sopPlaybooks.js';
import { loadKnowledgeDirectory } from '../kb/loader.js';
import { KnowledgeBaseRetriever } from '../kb/retriever.js';
import { FileBackedSessionStore, InMemorySessionStore } from '../store/memoryStore.js';
import { startConsoleServer } from './consoleServer.js';
import { QiyuWorkbenchRpa } from './qiyuWorkbenchRpa.js';
import { RpaRuntimeController } from './runtimeState.js';

async function main() {
  const config = loadConfig();

  // 1. 加载本地文档/表格知识库
  let kbRetriever: KnowledgeBaseRetriever | undefined;
  let lookupTools: ReadOnlyLookupTool[] = [];
  if (config.kb.enabled) {
    const kbDir = path.resolve(process.cwd(), config.kb.dir);
    await initializePlaybooks(config.kb.dir);
    const items = await loadKnowledgeDirectory(kbDir);
    kbRetriever = new KnowledgeBaseRetriever(items);
    await configurePhrases(config,kbRetriever,await loadCorrections(kbDir));
    lookupTools = await loadLocalLookupTools(kbDir);
  }

  // 2. 初始化共享运行时控制器与统一 AI 编排器（含多模态截图视觉分析）
  const persistedStore = config.console.stateFile
    ? new FileBackedSessionStore(path.resolve(process.cwd(), config.console.stateFile))
    : undefined;
  const store = persistedStore ?? new InMemorySessionStore();
  const runtime = new RpaRuntimeController(config, store, kbRetriever);
  if (persistedStore) {
    const restoredCount = persistedStore.getPersistedTakeoverIds().length;
    runtime.addLog(
      'info',
      `已启用状态持久化 (${config.console.stateFile})，恢复人工接管会话 ${restoredCount} 条`,
    );
  }
  if (kbRetriever) {
    runtime.addLog('info', `已加载知识库 (${path.resolve(process.cwd(), config.kb.dir)})，共 ${kbRetriever.size} 条记录`);
    // 后台预热 bge-m3 语义向量索引（首次约 2-3 秒，后续命中磁盘缓存秒开）
    void runtime.warmUpVectorIndex(kbRetriever);
  }
  if (config.vision.enabled) {
    runtime.addLog('info', `已启用视觉截图分析模型: ${config.vision.model} (${config.vision.baseUrl})`);
  }

  const replyGenerator = new AiReplyGenerator(config.ai);
  const visionAnalyzer = config.vision.enabled ? new OpenAiVisionAnalyzer(config.vision) : undefined;
  const orchestrator = new ReplyOrchestrator({
    config,
    store,
    replyGenerator,
    getKbRetriever: () => runtime.getKbRetriever(),
    visionAnalyzer,
    lookupTools,
  });

  // 3. 启动 Playwright 七鱼工作台自动化 & Web「七鱼客服 AI 控制台」
  const rpa = new QiyuWorkbenchRpa({
    config,
    orchestrator,
    store,
    runtime,
  });

  const consoleServer = await startConsoleServer(runtime, config.port, config.host, {
    inspectSidebarDom: () => rpa.inspectSidebarDom(),
    transferSession: (sessionId) => rpa.triggerTransferCurrentSession(sessionId),
    closeSession: (sessionId) => rpa.triggerCloseCurrentSession(sessionId),
    sendDraft: (sessionId, text, createdAt) => rpa.sendPendingDraft(sessionId, text, createdAt),
    setAgentOnline: (online) => rpa.setAgentOnlineState(online),
    loginQiyu: (input) => rpa.loginQiyuWithCredentials(input),
    captureScreenshot: () => rpa.captureWorkbenchScreenshot(),
    getVncStatus: () => rpa.getVncSessionStatus(),
    startVncSession: () => rpa.startVncLoginSession(),
    stopVncSession: () => rpa.stopVncLoginSession(),
    logoutQiyuAgent: () => rpa.logoutQiyuAgent(),
    onAutoLoginChanged: (enabled) => {
      if (enabled) rpa.resetAutoLoginCooldown();
    },
    startLlmService: () => rpa.startLocalLlmService(),
    fetchImage: (url) => rpa.fetchRawImageBuffer(url),
  });
  runtime.addLog('info', `七鱼客服 AI 控制台已启动: http://localhost:${config.port}/console`);

  const shutdown = async () => {
    console.log('\n[RPA] 正在退出并保存浏览器登录态...');
    persistedStore?.flushNow();
    await rpa.stop();
    await consoleServer.close();
    runtime.flushMetricsNow();
    await runtime.flushResolutionStats();
    runtime.closeArchive();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  try {
    await rpa.start();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[RPA] 浏览器启动异常（控制台保持在线，便于排查）:', err);
    runtime.addLog('error', `浏览器启动异常（控制台保持在线）: ${msg}`);
  }
}

void main().catch((err) => {
  console.error('[RPA] 启动失败:', err);
  process.exit(1);
});

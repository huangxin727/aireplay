import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { cleanAsrTranscript, detectAudioFormat, transcribeAudioBuffer } from '../src/ai/asr.js';
import { isGroupNonQuestionChatter, isRemoteSchedulingChatter } from '../src/ai/guard.js';
import { planWorkflow } from '../src/domain/workflows.js';
import { ReplyOrchestrator } from '../src/ai/orchestrator.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { loadConfig } from '../src/config/env.js';
import type { CollectHandoffFlow } from '../src/kb/collectHandoff.js';

function createIsolatedConfig() {
  const cfg = loadConfig();
  cfg.ai.mode = 'llm';
  cfg.ai.inlineVerify = false;
  cfg.kb.enabled = true;
  cfg.kb.strictMode = true;
  cfg.kb.catalogRoutingEnabled = false;
  cfg.vision.enabled = false;
  return cfg;
}

test('Token Plan 语音和视频音轨按原区域走原生 ASR 接口，失败不重试或记录原文', async t => {
  const config = { enabled: true, baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    apiKey: 'test-key', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 5000 };
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    requests.push({ url: String(url), init });
    if (requests.length === 1) return Response.json({ output: { text: '挂号小票在哪里打印' } });
    if (requests.length === 2) return Response.json({ output: { sentence: { text: '采购入库审核失败' } } });
    return new Response('private-audio-details', { status: 400 });
  });
  const voice = { config, audioBuffer: Buffer.from('ID3test'), mimeType: 'audio/mpeg' };
  assert.equal(await transcribeAudioBuffer(voice), '挂号小票在哪里打印');
  assert.equal(requests[0].url, 'https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
  assert.equal(requests[0].init?.redirect, 'error');
  assert.deepEqual(JSON.parse(String(requests[0].init?.body)), {
    model: config.model, parameters: { format: 'mp3' },
    input: { messages: [{ role: 'user', content: [{ type: 'input_audio',
      input_audio: { data: 'data:audio/mpeg;base64,' + voice.audioBuffer.toString('base64') } }] }] },
  });
  const clip = { config, audioBuffer: Buffer.from('RIFFtestWAVE'), mimeType: 'audio/wav' };
  assert.equal(await transcribeAudioBuffer(clip), '采购入库审核失败');
  assert.equal(JSON.parse(String(requests[1].init?.body)).parameters.format, 'wav');
  assert.equal(await transcribeAudioBuffer(clip), null);
  assert.equal(requests.length, 3);
  assert.match(String(warn.mock.calls[0].arguments), /400/);
  assert.doesNotMatch(String(warn.mock.calls[0].arguments), /private-audio-details|test-key/);
});

test('asr.ts：音频格式识别、文本清理、未启用/空数据降级与 OpenAI-compatible 正常/异常调用', async () => {
  // 1. MIME 与魔数识别
  assert.equal(detectAudioFormat('audio/mpeg'), 'mp3');
  assert.equal(detectAudioFormat('audio/wav'), 'wav');
  assert.equal(detectAudioFormat('audio/ogg; codecs=opus'), 'ogg');
  assert.equal(detectAudioFormat('audio/mp4'), 'm4a');
  assert.equal(detectAudioFormat('audio/amr'), 'amr');
  assert.equal(detectAudioFormat('audio/webm'), 'webm');
  assert.equal(detectAudioFormat(undefined, Buffer.from('RIFF\x00\x00\x00\x00WAVEfmt ')), 'wav');
  assert.equal(detectAudioFormat(undefined, Buffer.from('OggS\x00\x02')), 'ogg');
  assert.equal(detectAudioFormat(undefined, Buffer.from('#!AMR\n\x00')), 'amr');
  assert.equal(detectAudioFormat(undefined, Buffer.from('ID3\x03\x00')), 'mp3');
  assert.equal(detectAudioFormat(undefined, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])), 'm4a');
  assert.equal(detectAudioFormat(undefined, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01])), 'webm');

  // 2. 转写文本清理
  assert.equal(cleanAsrTranscript('转写结果：“打印机一直打不出来”'), '打印机一直打不出来');
  assert.equal(cleanAsrTranscript('静音'), null);
  assert.equal(cleanAsrTranscript('   '), null);

  // 3. 未启用 / 缺 Key / 空 Buffer 安全返回 null
  assert.equal(
    await transcribeAudioBuffer({
      audioBuffer: Buffer.from('ID3mock'),
      mimeType: 'audio/mp3',
      config: { enabled: false, baseUrl: 'http://127.0.0.1:9', apiKey: 'k', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 2000 },
    }),
    null,
  );
  assert.equal(
    await transcribeAudioBuffer({
      audioBuffer: Buffer.alloc(0),
      mimeType: 'audio/mp3',
      config: { enabled: true, baseUrl: 'http://127.0.0.1:9', apiKey: 'k', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 2000 },
    }),
    null,
  );
  assert.equal(
    await transcribeAudioBuffer({
      audioBuffer: Buffer.from('ID3mock'),
      mimeType: 'audio/mp3',
      config: { enabled: true, baseUrl: 'http://127.0.0.1:9', apiKey: '', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 2000 },
    }),
    null,
  );

  // 4. 本地临时 mock OpenAI-compatible 服务端：验证 input_audio 请求结构与 500 降级
  let failNext = false;
  let capturedBody: Record<string, unknown> | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        capturedBody = undefined;
      }
      if (failNext) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock upstream error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-asr-1',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'qwen-audio-3.0-asr-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: '老师您好，采购入库单数量填错了怎么改' }, finish_reason: 'stop' }],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  try {
    const text = await transcribeAudioBuffer({
      audioBuffer: Buffer.from('OggS-audio-bytes'),
      mimeType: 'audio/ogg',
      config: { enabled: true, baseUrl, apiKey: 'test-key', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 5000 },
    });
    assert.equal(text, '老师您好，采购入库单数量填错了怎么改');
    assert.equal(capturedBody?.model, 'qwen-audio-3.0-asr-flash');
    const msgs = capturedBody?.messages as Array<{ content: Array<{ type: string; input_audio?: { format: string; data: string } }> }>;
    assert.equal(msgs?.[0]?.content?.[0]?.type, 'input_audio');
    assert.equal(msgs?.[0]?.content?.[0]?.input_audio?.format, 'ogg');
    assert.ok(msgs?.[0]?.content?.[0]?.input_audio?.data.startsWith('data:audio/ogg;base64,'));

    // 服务端异常时绝不抛错，安全返回 null
    failNext = true;
    const degraded = await transcribeAudioBuffer({
      audioBuffer: Buffer.from('OggS-audio-bytes'),
      mimeType: 'audio/ogg',
      config: { enabled: true, baseUrl, apiKey: 'test-key', model: 'qwen-audio-3.0-asr-flash', timeoutMs: 5000 },
    });
    assert.equal(degraded, null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('guard.ts & orchestrator.ts：修复 blind-082 远程排期短句 + 群聊防打扰静默（不误伤寒暄/收料态）', async () => {
  // 1. 远程排期识别
  for (const s of ['你好 现在方便远程吗？ OK', '方便远程吗', '几点方便远程', '明天下午远程可以吗', 'OK 可以远程了']) {
    assert.equal(isRemoteSchedulingChatter(s), true, `应识别远程排期: ${s}`);
  }
  for (const s of ['码上放心不会操作，需要远程帮我绑定', '打印机打不开能不能远程看一下', '采购入库报错麻烦远程帮我看看']) {
    assert.equal(isRemoteSchedulingChatter(s), false, `不应把业务故障求助误判为纯远程排期: ${s}`);
  }

  // 2. 群聊非提问杂音/广告/内部确认静默
  for (const s of ['收到好的辛苦了', '已处理', 'OK了', '好的收到谢谢老师', '诚招代理免费领取扫码领红包']) {
    assert.equal(isGroupNonQuestionChatter(s), true, `应静默群聊杂音: ${s}`);
  }
  for (const s of ['你好', '在吗', '老师您好', '打印机打印不出来', '开票税号怎么填？', '收到，另外问下怎么退费']) {
    assert.equal(isGroupNonQuestionChatter(s), false, `绝不能误静默真实寒暄或提问: ${s}`);
  }

  const config = createIsolatedConfig();
  const store = new InMemorySessionStore();
  const bot = new ReplyOrchestrator({
    config,
    store,
    collectHandoffFlows: [],
    replyGenerator: {
      async generateReply() {
        throw new Error('静默或远程排期直转不应调用主模型');
      },
    },
  });

  // blind-082 实测：直接平滑转人工并附结构化 handoffTicket（category=远程协助排期），不再反问电脑还是手机
  const dRemote = await bot.decide({
    sessionId: 'blind-082-fix',
    uid: 'u1',
    userText: '你好 现在方便远程吗？ OK',
  });
  assert.equal(dRemote.action, 'handoff');
  if (dRemote.action === 'handoff') {
    assert.equal(dRemote.handoffTicket?.category, '远程协助排期');
  }

  // 群聊内部确认：直接 silent 不抢答
  const dChatter = await bot.decide({
    sessionId: 'group-chatter-1',
    uid: 'u2',
    userText: '收到好的辛苦了',
  });
  assert.equal(dChatter.action, 'silent');

  // 真实寒暄仍正常友好回复
  const dGreet = await bot.decide({
    sessionId: 'greet-ok',
    uid: 'u3',
    userText: '你好',
  });
  assert.equal(dGreet.action, 'reply');
  if (dGreet.action === 'reply') assert.equal(dGreet.source, 'greeting');

  // 处于 collectHandoffId 收料态时绝不被群聊静默拦截
  const collectFlow: CollectHandoffFlow = {
    id: 'invoice_request',
    title: '申请开具发票',
    module: '商务开票',
    triggerKeywords: ['开发票'],
    requiredMaterials: ['抬头', '税号'],
    collectPrompt: '请发一下开票抬头和税号',
    handoffConfirmReply: '收到开票信息，马上转同事办理',
    materialSignals: ['已处理好资料'],
  };
  const collectStore = new InMemorySessionStore();
  collectStore.mergeDiagnosisState('collect-active', { collectHandoffId: 'invoice_request' });
  const collectBot = new ReplyOrchestrator({
    config,
    store: collectStore,
    collectHandoffFlows: [collectFlow],
    replyGenerator: {
      async generateReply() {
        throw new Error('不应调用主模型');
      },
    },
  });
  const dInCollect = await collectBot.decide({
    sessionId: 'collect-active',
    uid: 'u4',
    userText: '好的收到',
  });
  assert.equal(dInCollect.action, 'reply', '收料态中短确认不应被群聊静默吞掉');
});

test('workflows.ts：放开高频报错屏蔽后可命中正式排障流程，且不误伤系统崩溃/无关场景', () => {
  const cases: Array<[string, string]> = [
    ['码上放心绑定失败报错怎么办', '码上放心对接流程'],
    ['码上放心入库报错怎么处理', '码上放心一键入库'],
    ['扫条形码报错提示条形码不存在', '扫码提示不存在'],
    ['明明有库存但收费报错提示库存不足', '有库存提示库存不足'],
    ['光谱云诊客户端打不开报错怎么办', '系统进不去排查'],
    ['完成收费之后库存没变化报错怎么回事', '收费后库存未变化'],
    ['处方单打印诊疗项目失败怎么办', '诊疗项目打印'],
  ];
  for (const [query, expectedId] of cases) {
    const plan = planWorkflow(query);
    assert.ok(
      plan.rules.some((r) => r.id === expectedId),
      `应命中高频报错排障流程 ${expectedId}，实际命中: ${plan.rules.map((r) => r.id).join(',') || '(空)'} | query=${query}`,
    );
  }

  // 系统级 500/白屏崩溃仍不误匹配通用客户端排查
  assert.equal(
    planWorkflow('光谱云诊客户端打不开白屏500').rules.some((r) => r.id === '系统进不去排查'),
    false,
  );
});

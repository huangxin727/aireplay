import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import Fastify from 'fastify';
import { loadConfig } from '../src/config/env.js';
import { cleanTopic, deploymentTopic, notifyDeployment } from '../deploy/notify-deployment.mjs';
import {
  createEmbeddingProvider,
  OllamaEmbeddingProvider,
  OpenAiEmbeddingProvider,
} from '../src/kb/embeddings.js';
import { FileBackedSessionStore, InMemorySessionStore } from '../src/store/memoryStore.js';
import { startConsoleServer, verifyBasicAuth } from '../src/rpa/consoleServer.js';
import { RpaRuntimeController } from '../src/rpa/runtimeState.js';
import { computeEffectiveDebounceMs, TurnDebounce, visitorTurn } from '../src/rpa/visitorTurn.js';
import { SessionDecisions } from '../src/rpa/sessionDecisions.js';
import {
  QIYU_SYSTEM_NOTICE_PATTERN,
  isChatContentImageCandidate,
  isQiyuSystemNotice,
  matchQiyuCloseButtonTier,
  matchQiyuCloseConfirmTier,
} from '../src/rpa/qiyuWorkbenchRpa.js';

test('Basic Auth 校验支持正确凭据并拒绝错误或缺失凭据', () => {
  const okHeader = 'Basic ' + Buffer.from('admin:StrongPass123!').toString('base64');
  const badPass = 'Basic ' + Buffer.from('admin:WrongPass').toString('base64');
  const badUser = 'Basic ' + Buffer.from('guest:StrongPass123!').toString('base64');

  assert.equal(verifyBasicAuth(okHeader, 'admin', 'StrongPass123!'), true);
  assert.equal(verifyBasicAuth(badPass, 'admin', 'StrongPass123!'), false);
  assert.equal(verifyBasicAuth(badUser, 'admin', 'StrongPass123!'), false);
  assert.equal(verifyBasicAuth(undefined, 'admin', 'StrongPass123!'), false);
  assert.equal(verifyBasicAuth('Bearer token', 'admin', 'StrongPass123!'), false);
});

test('部署主题优先采用手填说明或对应模块的更新说明，默认只取提交标题', () => {
  const commit = 'fix(rpa): 优化客服和日报 [deploy-daily-report]\n\n内部说明\nService-Update: 改进多轮追问\nReport-Update: 修复日报日期';
  assert.equal(deploymentTopic('service', commit), '改进多轮追问');
  assert.equal(deploymentTopic('report-entry', commit), '修复日报日期');
  assert.equal(deploymentTopic('service', commit, '  调整追问顺序  '), '调整追问顺序');
  assert.equal(deploymentTopic('service', commit.split('Service-Update')[0]), '优化客服和日报');
  assert.equal(cleanTopic('deploy: 更新图文回复\n内部信息'), '更新图文回复');
  assert.equal(cleanTopic('消息 https://example.org/?key=test'), '');
  assert.equal(cleanTopic('token=private'), '');
  assert.equal(cleanTopic(' [deploy-daily-report] '), '');
  assert.equal(cleanTopic('云'.repeat(79) + '💡更新'), '云'.repeat(79) + '…');
});

test('部署通知区分客服、日报入口和业务包，单次发送且不泄露地址', async () => {
  const url = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-only';
  const bodies: string[] = [];
  const send = async (target: string, init: RequestInit) => {
    assert.equal(target, url);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    const body = JSON.parse(String(init.body));
    assert.equal(body.msgtype, 'text');
    bodies.push(body.text.content);
    return Response.json({ errcode: 0 });
  };
  for (const target of ['service', 'report-entry', 'report-package']) {
    const sha = target === 'report-package' ? undefined : 'a'.repeat(40);
    const topic = target === 'service' ? 'fix: 修复演练模式发送失败' : '';
    assert.match(await notifyDeployment(target, sha, url, send, topic), /已获企业微信确认/);
  }
  assert.equal(bodies.length, 3);
  assert.match(bodies[0], /客服系统部署成功.*\/health.*提交 aaaaaaaa/s);
  assert.equal(bodies[0].split('\n')[1], '本次更新｜修复演练模式发送失败');
  assert.match(bodies[0], /提交 aaaaaaaa$/);
  assert.match(bodies[1], /本次更新｜更新并核验日报定时运行入口/);
  assert.match(bodies[1], /日报入口部署成功.*补跑日期未变.*未运行日报/s);
  assert.match(bodies[2], /日报业务包部署成功.*未运行日报.*手动部署/s);
  for (const content of bodies) {
    assert.match(content, /北京时间/);
    assert.doesNotMatch(content, /test-only|webhook|aaaaaaaaa/);
  }
});

test('部署通知只发给企微机器人，拒收、非 JSON 和超时均不重试或打印敏感内容', async () => {
  const url = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test-only';
  let calls = 0;
  const send = async () => {
    calls++;
    if (calls === 1) return Response.json({ errcode: 93000, errmsg: url });
    if (calls === 2) return new Response(url, { status: 502 });
    if (calls === 3) return new Response(url);
    if (calls === 4) return Response.json({});
    throw new Error(url);
  };
  for (const invalid of ['', url.replace('https:', 'http:'), url.replace('.com/', '.com.example/'), url + '&x=1']) {
    assert.match(await notifyDeployment('service', '', invalid, send), /跳过/);
  }
  assert.match(await notifyDeployment('dry-run', '', url, send), /跳过/);
  assert.equal(calls, 0);
  for (const expected of [/93000/, /502/, /未确认/, /未返回有效确认/, /未确认/]) {
    const log = await notifyDeployment('service', '', url, send);
    assert.match(log, expected);
    assert.doesNotMatch(log, /test-only|webhook|已获企业微信确认/);
  }
  assert.equal(calls, 5);
});

test('createEmbeddingProvider 按地址自动选择本地 Ollama 或云端 OpenAI 兼容客户端', () => {
  const local = createEmbeddingProvider({
    baseUrl: 'http://127.0.0.1:11434',
    model: 'bge-m3',
  });
  assert.ok(local instanceof OllamaEmbeddingProvider);

  const cloud = createEmbeddingProvider({
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'text-embedding-v4',
    apiKey: 'sk-test-key',
  });
  assert.ok(cloud instanceof OpenAiEmbeddingProvider);
});

test('FileBackedSessionStore 持久化人工接管状态与历史对话，重启后准确恢复', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-state-'));
  const statePath = path.join(tmpDir, 'session-state.json');
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const store1 = new FileBackedSessionStore(statePath);
  store1.setHumanTakeover('sess-human-1', true);
  store1.appendHistory(
    'sess-ai-1',
    { role: 'user', content: '怎么改库存', timestamp: Date.now() },
    10,
  );
  store1.flushNow();

  const store2 = new FileBackedSessionStore(statePath);
  assert.equal(store2.isHumanTakeover('sess-human-1'), true);
  assert.equal(store2.isHumanTakeover('sess-ai-1'), false);
  assert.equal(store2.getHistory('sess-ai-1').length, 1);
  assert.equal(store2.getHistory('sess-ai-1')[0].content, '怎么改库存');

  store2.setHumanTakeover('sess-human-1', false);
  const store3 = new FileBackedSessionStore(statePath);
  assert.equal(store3.isHumanTakeover('sess-human-1'), false);
});

test('云端模式下控制台开启密码鉴权、放行 /health、支持远程访问 /quality 并将配置持久化到 runtime-config.json', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-console-'));
  const runtimeCfgPath = path.join(tmpDir, 'runtime-config.json');
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const cfg = loadConfig();
  cfg.console.authUsername = 'ops';
  cfg.console.authPassword = 'CloudSecret!99';
  cfg.console.allowRemote = true;
  cfg.console.enableCaseDesk = false;
  cfg.console.runtimeConfigFile = runtimeCfgPath;
  cfg.kb.vectorEnabled = false;

  const runtime = new RpaRuntimeController(cfg, new FileBackedSessionStore(path.join(tmpDir, 'state.json')));
  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  // 1. /health 无需鉴权
  const health = await app.inject({ method: 'GET', url: '/health', remoteAddress: '203.0.113.10' });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json().status, 'ok');

  // 2. 未携带凭据访问 /console 和 /quality 返回 401
  assert.equal((await app.inject({ method: 'GET', url: '/console', remoteAddress: '203.0.113.10' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/quality', remoteAddress: '203.0.113.10' })).statusCode, 401);

  const auth = 'Basic ' + Buffer.from('ops:CloudSecret!99').toString('base64');

  // 3. 凭据正确时，远程 IP 可访问 /quality，且内部链接重写为相对路径 /console
  const qualityRes = await app.inject({
    method: 'GET',
    url: '/quality',
    remoteAddress: '203.0.113.10',
    headers: { host: 'ai.example.com:3000', authorization: auth },
  });
  assert.equal(qualityRes.statusCode, 200);
  assert.ok(qualityRes.body.includes('href="/console"'));
  assert.ok(!qualityRes.body.includes('http://127.0.0.1:3000/console'));

  // 4. 案例审核台关闭时返回友好 503 提示而非崩溃
  const deskRes = await app.inject({
    method: 'GET',
    url: '/quality/desk',
    remoteAddress: '203.0.113.10',
    headers: { host: 'ai.example.com:3000', authorization: auth },
  });
  assert.equal(deskRes.statusCode, 503);
  assert.ok(deskRes.body.includes('ENABLE_CASE_DESK'));

  // 5. 动态配置持久化写入 runtime-config.json 而非项目 .env
  const cfgRes = await app.inject({
    method: 'POST',
    url: '/api/config',
    remoteAddress: '203.0.113.10',
    headers: { host: 'ai.example.com:3000', authorization: auth },
    payload: { ai: { model: 'deepseek-v4.1-flash' }, persistEnv: true },
  });
  assert.equal(cfgRes.statusCode, 200);
  assert.equal(cfgRes.json().persisted, true);
  const saved = JSON.parse(await fs.readFile(runtimeCfgPath, 'utf8'));
  assert.equal(saved.LLM_MODEL, 'deepseek-v4.1-flash');

  // 6. 单端口 /desk/* 代理在开启审核台时把 127.0.0.1:3015 映射为同源路径
  const mockDesk = Fastify();
  mockDesk.get('/version', async () => ({ generated: 1, warning: '', working: '' }));
  mockDesk.get('/quality/cases', async (_req, reply) =>
    reply.type('text/html; charset=utf-8').send('<a href="http://127.0.0.1:3000/console">返回</a><script>fetch(\'/version\')</script>'),
  );
  const origin = await mockDesk.listen({ host: '127.0.0.1', port: 0 });
  const prevDeskPort = process.env.CASE_DESK_PORT;
  process.env.CASE_DESK_PORT = new URL(origin).port;
  t.after(async () => {
    if (prevDeskPort === undefined) delete process.env.CASE_DESK_PORT;
    else process.env.CASE_DESK_PORT = prevDeskPort;
    await mockDesk.close();
  });

  const cfg2 = loadConfig();
  cfg2.console.authUsername = 'ops';
  cfg2.console.authPassword = 'CloudSecret!99';
  cfg2.console.allowRemote = true;
  cfg2.console.enableCaseDesk = true;
  const app2 = await startConsoleServer(new RpaRuntimeController(cfg2, new FileBackedSessionStore(path.join(tmpDir, 'state2.json'))), 0, '127.0.0.1');
  t.after(async () => {
    await app2.close();
  });

  const redirectRes = await app2.inject({
    method: 'GET',
    url: '/quality/desk',
    remoteAddress: '203.0.113.10',
    headers: { host: 'ai.example.com:3000', authorization: auth },
  });
  assert.equal(redirectRes.statusCode, 302);
  assert.equal(redirectRes.headers.location, '/desk/quality/cases');

  const proxiedHtml = await app2.inject({
    method: 'GET',
    url: '/desk/quality/cases',
    remoteAddress: '203.0.113.10',
    headers: { host: 'ai.example.com:3000', authorization: auth },
  });
  assert.equal(proxiedHtml.statusCode, 200);
  assert.ok(proxiedHtml.body.includes('href="/console"'));
  assert.ok(proxiedHtml.body.includes("fetch('/desk/version')"));
});

test('演练模式草稿暂存、控制台确认发送与丢弃草稿接口正常工作', async (t) => {
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;

  const runtime = new RpaRuntimeController(cfg, new FileBackedSessionStore(path.join(os.tmpdir(), `draft-test-${Date.now()}.json`)));
  runtime.recordPendingDraft('sess-draft-1', '康健大药房', {
    text: '老师您好，请到【采购入库】里操作新增库存哦~',
    source: 'kb_llm',
    visitorText: '新到货怎么入库',
    rawVisitorText: '新到货怎么入库',
    replyImages: ['/tmp/img1.png'],
    createdAt: Date.now(),
  });

  const sentCalls: Array<{ sessionId: string; text?: string }> = [];
  const app = await startConsoleServer(runtime, 0, '127.0.0.1', {
    sendDraft: async (sessionId, text) => {
      sentCalls.push({ sessionId, text });
      const finalText = (text || runtime.getSessionDetail(sessionId)?.pendingDraft?.text || '').trim();
      runtime.clearPendingDraft(sessionId);
      runtime.recordReply(sessionId, '康健大药房', '新到货怎么入库', finalText, 'kb_llm · 人工确认发送');
      return { ok: true, sentText: finalText, imageCount: 1 };
    },
  });
  t.after(async () => {
    await app.close();
  });

  // 1. 快照中包含待审核草稿
  const snapBefore = (await app.inject({ method: 'GET', url: '/api/status' })).json();
  assert.equal(snapBefore.sessions[0].pendingDraft.text, '老师您好，请到【采购入库】里操作新增库存哦~');

  // 2. 控制台微调后确认发送
  const sendRes = await app.inject({
    method: 'POST',
    url: '/api/session/send-draft',
    payload: { sessionId: 'sess-draft-1', text: '老师您好，新到货请走【采购入库】录入哦~' },
  });
  assert.equal(sendRes.statusCode, 200);
  assert.equal(sendRes.json().ok, true);
  assert.equal(sendRes.json().imageCount, 1);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].text, '老师您好，新到货请走【采购入库】录入哦~');

  const detailAfter = (await app.inject({ method: 'GET', url: '/api/sessions/sess-draft-1' })).json();
  assert.equal(detailAfter.pendingDraft, undefined);
  assert.equal(detailAfter.lastReplyText, '老师您好，新到货请走【采购入库】录入哦~');

  // 3. 丢弃草稿接口
  runtime.recordPendingDraft('sess-draft-2', '仁心诊所', {
    text: '草稿内容',
    source: 'kb_llm',
    visitorText: '测试问题',
    rawVisitorText: '测试问题',
    createdAt: Date.now(),
  });
  const discardRes = await app.inject({
    method: 'POST',
    url: '/api/session/discard-draft',
    payload: { sessionId: 'sess-draft-2' },
  });
  assert.equal(discardRes.statusCode, 200);
  assert.equal(discardRes.json().cleared, true);
  assert.equal(runtime.getSessionDetail('sess-draft-2')?.pendingDraft, undefined);
});

test('登录页 Cookie 会话登录与退出登录流程正常生效', async (t) => {
  const cfg = loadConfig();
  cfg.console.authUsername = 'admin';
  cfg.console.authPassword = 'MyLogoutPass!88';
  cfg.console.allowRemote = true;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;

  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `auth-cookie-${Date.now()}.json`)),
  );
  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  // 1. 浏览器未登录访问 HTML 页面重定向到 /login
  const htmlRedirect = await app.inject({
    method: 'GET',
    url: '/console',
    headers: { accept: 'text/html,application/xhtml+xml' },
  });
  assert.equal(htmlRedirect.statusCode, 302);
  assert.equal(htmlRedirect.headers.location, '/login?next=%2Fconsole');

  // 2. 登录页可正常打开
  const loginPage = await app.inject({ method: 'GET', url: '/login' });
  assert.equal(loginPage.statusCode, 200);
  assert.ok(loginPage.body.includes('登录控制台'));

  // 3. 错误密码拒绝登录
  const badLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'wrong' },
  });
  assert.equal(badLogin.statusCode, 401);

  // 4. 正确密码签发 HttpOnly 会话 Cookie，可访问 /console 与 /api/status
  const okLogin = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'MyLogoutPass!88' },
  });
  assert.equal(okLogin.statusCode, 200);
  const setCookie = String(okLogin.headers['set-cookie'] || '');
  assert.ok(setCookie.includes('gp_console_session='));
  const cookiePair = setCookie.split(';')[0];

  const statusAuthed = await app.inject({
    method: 'GET',
    url: '/api/status',
    headers: { cookie: cookiePair },
  });
  assert.equal(statusAuthed.statusCode, 200);
  assert.equal(statusAuthed.json().deployment.authEnabled, true);

  // 5. 退出登录清除 Cookie
  const logoutRes = await app.inject({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { cookie: cookiePair },
  });
  assert.equal(logoutRes.statusCode, 200);
  assert.ok(String(logoutRes.headers['set-cookie'] || '').includes('Max-Age=0'));
});

test('七鱼自动登录开关与紧急退出七鱼让出账号接口生效', async (t) => {
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;
  cfg.rpa.autoLogin = true;

  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `qiyu-logout-${Date.now()}.json`)),
  );
  runtime.setMode('auto');

  let autoLoginCallback: boolean | undefined;
  const app = await startConsoleServer(runtime, 0, '127.0.0.1', {
    onAutoLoginChanged: (enabled) => {
      autoLoginCallback = enabled;
    },
  });
  t.after(async () => {
    await app.close();
  });

  // 1. 关闭自动登录
  const offRes = await app.inject({
    method: 'POST',
    url: '/api/agent/auto-login',
    payload: { enabled: false },
  });
  assert.equal(offRes.statusCode, 200);
  assert.equal(offRes.json().autoLogin, false);
  assert.equal(autoLoginCallback, false);
  assert.equal(runtime.getSnapshot().autoLogin, false);

  // 2. 重新开启自动登录
  const onRes = await app.inject({
    method: 'POST',
    url: '/api/agent/auto-login',
    payload: { enabled: true },
  });
  assert.equal(onRes.statusCode, 200);
  assert.equal(onRes.json().autoLogin, true);
  assert.equal(autoLoginCallback, true);

  // 3. 一键退出七鱼让出账号：自动关自动登录、暂停监听、状态更新为离线
  const yieldRes = await app.inject({ method: 'POST', url: '/api/agent/logout' });
  assert.equal(yieldRes.statusCode, 200);
  assert.equal(yieldRes.json().ok, true);
  const snap = runtime.getSnapshot();
  assert.equal(snap.autoLogin, false);
  assert.equal(snap.mode, 'paused');
  assert.equal(snap.agentStatus, 'offline');
});

test('已转接会话具有独立状态 transferred 并支持按状态筛选查询', async (t) => {
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;

  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `transferred-state-${Date.now()}.json`)),
  );
  runtime.upsertSession('s-ai', { title: '仁和诊所', status: 'ai', lastVisitorText: '如何入库' });
  runtime.setSessionTakeover('s-human', true, '待确认');
  runtime.markSessionTransferred('s-trans', '光谱云诊/客服组', '叶集朱维宏诊所');

  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  const snap = (await app.inject({ method: 'GET', url: '/api/status' })).json();
  assert.equal(snap.activeSessionsCount, 2);
  assert.equal(snap.humanTakeoverCount, 1);
  assert.equal(snap.transferredCount, 1);

  const transList = (await app.inject({ method: 'GET', url: '/api/sessions?status=transferred' })).json();
  assert.equal(transList.total, 1);
  assert.equal(transList.transferredCount, 1);
  assert.equal(transList.items[0].sessionId, 's-trans');
  assert.equal(transList.items[0].status, 'transferred');
  assert.equal(transList.items[0].transferredTo, '光谱云诊/客服组');

  const activeList = (await app.inject({ method: 'GET', url: '/api/sessions?status=active' })).json();
  assert.equal(activeList.total, 2);
});

test('登录接口防暴力破解限流：连续错误 10 次后返回 429', async (t) => {
  const cfg = loadConfig();
  cfg.console.authUsername = 'admin';
  cfg.console.authPassword = 'RateLimitSecret!99';
  cfg.console.allowRemote = true;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;

  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `ratelimit-${Date.now()}.json`)),
  );
  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  for (let i = 0; i < 10; i += 1) {
    const r = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '198.51.100.7',
      payload: { username: 'admin', password: `wrong-${i}` },
    });
    assert.equal(r.statusCode, 401);
  }
  const blocked = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress: '198.51.100.7',
    payload: { username: 'admin', password: 'RateLimitSecret!99' },
  });
  assert.equal(blocked.statusCode, 429);
});

test('多会话并发防抖互不干扰，且单会话连续发消息可合并重置并记录巡检心跳', () => {
  const debounce = new TurnDebounce();
  const t0 = 1_000_000;

  // 会话 A 收到首条消息
  assert.equal(debounce.ready('session-101', 'fp-a1', 2500, t0), false);
  // 1 秒后会话 B 也进线，不应冲掉会话 A 的计时器
  assert.equal(debounce.ready('session-202', 'fp-b1', 2500, t0 + 1000), false);
  // t0 + 2600ms 时会话 A 应该就绪，而会话 B 还差 900ms
  assert.equal(debounce.ready('session-101', 'fp-a1', 2500, t0 + 2600), true);
  assert.equal(debounce.ready('session-202', 'fp-b1', 2500, t0 + 2600), false);
  // 会话 B 在 t0 + 3000ms 追加连发消息，防抖重置；t0 + 5600ms 就绪
  assert.equal(debounce.ready('session-202', 'fp-b2', 2500, t0 + 3000), false);
  assert.equal(debounce.ready('session-202', 'fp-b2', 2500, t0 + 5000), false);
  assert.equal(debounce.ready('session-202', 'fp-b2', 2500, t0 + 5600), true);

  // 连续两条客户气泡合并为一个完整问题
  const merged = visitorTurn([
    { text: '旧问题', imageUrls: [], afterStaff: false },
    { text: '你好', imageUrls: [], afterStaff: true },
    { text: '医保结算报错了', imageUrls: ['https://example.com/1.png'], afterStaff: true },
  ]);
  assert.equal(merged.text, '你好\n医保结算报错了');
  assert.deepEqual(merged.imageUrls, ['https://example.com/1.png']);

  // 巡检心跳记录
  const cfg = loadConfig();
  cfg.kb.vectorEnabled = false;
  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `poll-heartbeat-${Date.now()}.json`)),
  );
  assert.equal(runtime.getSnapshot().pollCount, 0);
  runtime.recordPollHeartbeat();
  runtime.recordPollHeartbeat();
  const snap = runtime.getSnapshot();
  assert.equal(snap.pollCount, 2);
  assert.ok(snap.lastPollAt && snap.lastPollAt > 0);
  assert.equal(snap.pollIntervalMs, cfg.rpa.pollIntervalMs);
});

test('连续气泡保留首句和中间截图，忽略历史补载和签名刷新',async()=>{
  const {resolveTurnImages}=await import('../src/rpa/visitorTurn.js');
  const messages=Array.from({length:13},(_,i)=>({text:i?'补充'+i:'别改库存',imageUrls:[] as string[],afterStaff:true}));
  const turn=visitorTurn(messages);
  assert.match(turn.text,/^别改库存/);
  assert.equal(turn.fingerprint,visitorTurn([{text:'旧消息',imageUrls:[],afterStaff:false},...messages]).fingerprint);
  messages[4].imageUrls=['https://example.invalid/a.jpg?expires=1'];
  const updated=visitorTurn(messages);
  assert.notEqual(updated.fingerprint,turn.fingerprint);
  messages[4].imageUrls=['https://example.invalid/a.jpg?expires=2'];
  assert.equal(updated.fingerprint,visitorTurn(messages).fingerprint);
  messages[4].text='我看错了';
  assert.notEqual(updated.fingerprint,visitorTurn(messages).fingerprint);
  const previous={role:'user' as const,timestamp:100,content:'',screenshotUrls:['private']};
  for(const text of ['刚才的截图发错了','换一个问题','不是新货，是原单数量填错了'])
    assert.deepEqual(resolveTurnImages({text,imageUrls:[]},previous,true,200),[]);
});

test('重启恢复有效的业务目标、追问和客户反馈，不恢复图片或已关闭问题',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'task-restore-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'state.json');
  const s=new FileBackedSessionStore(file);
  const now=Date.now();
  for(const [id,timestamp] of [['a',now],['expired',now-65*60_000]] as const){
    s.mergeDiagnosisState(id,{goal:'采购入库有效期修改',turn:8,account:'店员',workflowId:'采购入库纠错'},timestamp);
    s.appendHistory(id,{role:'user',timestamp,content:'已打开',screenshotUrls:['private-url']},12);
    s.appendHistory(id,{role:'assistant',timestamp,content:'状态是什么'},12);
    s.incrementClarificationCount(id);
  }
  s.flushNow();
  assert.doesNotMatch(await fs.readFile(file,'utf8'),/private-url/);
  const reopened=new FileBackedSessionStore(file);
  assert.equal(reopened.getDiagnosisState('a')?.turn,8);
  assert.equal(reopened.getDiagnosisState('a')?.account,'店员');
  assert.equal(reopened.getDiagnosisState('a')?.workflowId,'采购入库纠错');
  assert.equal(reopened.getClarificationCount('a'),1);
  assert.equal(reopened.getHistory('expired').length,0);
  reopened.clearTask('a');
  reopened.flushNow();
  assert.equal(new FileBackedSessionStore(file).getHistory('a').length,0);
});

test('草稿确认前核对版本和最新气泡，过期或客户刚补图时不发送',async()=>{
  const {QiyuWorkbenchRpa}=await import('../src/rpa/qiyuWorkbenchRpa.js');
  const store=new InMemorySessionStore();
  const draft={text:'草稿',createdAt:100};
  const runtime={getSessionDetail:()=>({title:'演练',pendingDraft:draft})};
  const rpa=new QiyuWorkbenchRpa({store,runtime} as any);
  const turn=[{text:'怎么修改',imageUrls:[] as string[],afterStaff:true}];
  let calls=0;
  Object.assign(rpa,{
    resolveWorkbenchPage:()=>({}),
    resolveChatFrame:async()=>({frame:{},input:{}}),
    activateSessionInSidebar:async()=>true,
    readActiveSessionId:async()=>'session-1',
    isLastMessageFromVisitor:async()=>true,
    readVisitorMessages:async()=>turn,
    fillAndOptionallySend:async()=>{calls++;return false},
  });
  (rpa as any).pendingDraftMeta.set('session-1',{fingerprint:visitorTurn(turn).fingerprint});
  assert.match((await rpa.sendPendingDraft('session-1','人工编辑',99)).error!,/草稿版本/);
  turn[0].imageUrls=['mock-image'];
  assert.match((await rpa.sendPendingDraft('session-1','人工编辑',100)).error!,/过期/);
  turn.length = 0;
  assert.match((await rpa.sendPendingDraft('session-1','人工编辑',100)).error!,/尚未加载客户消息/);
  Object.assign(rpa,{isLastMessageFromVisitor:async()=>false});
  assert.match((await rpa.sendPendingDraft('session-1','人工编辑',100)).error!,/已是客服消息/);
  assert.equal(calls,0);
});

test('七鱼页面混排普通气泡和无包装消息时连续收齐文字与图片，系统时间不截断本轮',async(t)=>{
  const {chromium}=await import('playwright');
  const {QiyuWorkbenchRpa}=await import('../src/rpa/qiyuWorkbenchRpa.js');
  const browser=await chromium.launch({headless:true,...(process.platform==='win32'?{channel:'msedge'}:{})})
    .catch(error=>{
      if(/Executable doesn't exist|not found at/.test(String(error)))return;
      throw error;
    });
  if(!browser)return t.skip('未安装本地浏览器');
  try{
    const page=await browser.newPage({offline:true});
    await page.setContent(`
      <div class="msg msg-left"><div class="msg-bubble">旧问题</div></div>
      <div class="msg msg-right" data-msg-id="staff"><div class="msg-bubble">上一轮已答复</div></div>
      <div class="msg msg-left">外治处方保存后病历里看不到<span class="msg-time">09:16</span></div>
      <div class="msg msg-right"><div class="msg-bubble">用户进入</div><span class="time">09:16</span></div>
      <div class="msg msg-left"><div class="msg-bubble">麻烦给看一下怎么回事</div></div>
      <div class="msg msg-left"><div class="msg-bubble"><img width="90" height="80" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="></div></div>`);
    const rpa=new QiyuWorkbenchRpa({} as any);
    const messages=await rpa['readVisitorMessages'](page.mainFrame());
    const turn=visitorTurn(messages);
    assert.equal(turn.text,'外治处方保存后病历里看不到\n麻烦给看一下怎么回事');
    assert.equal(turn.imageUrls.length,1);
    assert.equal(messages.at(-1)?.staffAnchor,'staff');

    // 旧方案在同一可见窗口，但不把前段访客数据、客服整段话或结束事件当成新问题。
    await page.setContent(`
      <div class="msg msg-left">前一个话题</div>
      <div class="msg msg-right">先去打印设置</div>
      <div class="msg msg-left">系统有点卡</div>
      <div class="msg msg-right">请点击【清理缓存】，编号 12345678</div>
      <div class="msg msg-right">完成后再试一下</div>
      <div class="msg msg-right">系统关闭</div>
      <div class="msg msg-right">用户进入</div>
      <div class="msg msg-left">老师，请问一个点一次会不会影响数据\n搞的不敢点了</div>
      <div class="msg msg-left">搞的不敢点了</div>`);
    const resumed=await rpa['readVisitorMessages'](page.mainFrame());
    assert.deepEqual(resumed.at(-1)?.priorSolution,{steps:['清理缓存'],reopened:true});
    for(const [previous,steps] of [['以后盘存上传要不要点',['盘存上传']],['不是盘存上传，是别的操作',[]],['库存情况',[]]]){
      await page.setContent(`
        <div class="msg msg-left">${previous}</div>
        <div class="msg msg-right">一个月点一次就可以了</div>
        <div class="msg msg-right">系统关闭</div>
        <div class="msg msg-right">用户进入</div>
        <div class="msg msg-left">再点会影响数据吗</div>`);
      const turn=await rpa['readVisitorMessages'](page.mainFrame());
      assert.deepEqual(turn.at(-1)?.priorSolution,{steps,reopened:true});
      assert.equal(visitorTurn(turn).text,'再点会影响数据吗');
    }
    assert.equal(visitorTurn(resumed).text,'老师，请问一个点一次会不会影响数据\n搞的不敢点了');
    await page.setContent('<div class="msg msg-left">上次未回复的问题</div><div class="msg msg-right">系统关闭</div><div class="msg msg-right">用户进入</div>');
    assert.deepEqual(await rpa['readVisitorMessages'](page.mainFrame()),[]);
  }finally{await browser.close()}
});

test('在线演练确认时重新获取聊天框，文字只提交一次，图片仍核对会话和接管状态',async()=>{
  const {QiyuWorkbenchRpa}=await import('../src/rpa/qiyuWorkbenchRpa.js');
  for(const kind of ['sent','switched','takeover','unconfirmed','login']){
    const store=new InMemorySessionStore();
    const cfg=loadConfig();
    Object.assign(cfg.console,{stateFile:'',metricsFile:'',alertWebhookUrl:''});
    const runtime=new RpaRuntimeController(cfg,store);
    runtime.setMode('dry_run');
    runtime.updateAgentStatus('online','在线');
    const sid='session-22';
    const draft={text:'退费后点【重新收费】。\n回【问诊】改处方。',visitorText:'如何操作',rawVisitorText:'如何操作',
      source:'kb_rag_llm',replyImages:kind==='sent'?['test.png','next.png']:['test.png'],createdAt:88};
    runtime.recordPendingDraft(sid,'New',draft);
    const turn=[{text:'如何操作',imageUrls:['test.jpg'],afterStaff:true}];
    const rpa=new QiyuWorkbenchRpa({store,config:cfg,runtime,orchestrator:{recordExchange(){}}} as any);
    let frames=0,clicks=0,uploads=0,active=sid;
    const page={url:()=>kind==='login'?'https://example.invalid/login':'https://example.invalid/chat/?id=22'};
    const input={click:async()=>{},fill:async()=>{},evaluate:async()=>draft.text};
    const file={count:async()=>1,setInputFiles:async(file:unknown)=>{if(typeof file==='string')uploads++}};
    const frame={page:()=>page,waitForTimeout:async()=>{},locator:()=>({first:()=>file,last:()=>({count:async()=>0})})};
    Object.assign(rpa,{
      resolveWorkbenchPage:()=>page,activateSessionInSidebar:async()=>true,
      resolveChatFrame:async()=>++frames===1?{frame:{},input:null}:{frame,input},
      readActiveSessionId:async()=>active,isLastMessageFromVisitor:async()=>true,
      readVisitorMessages:async()=>turn,
      findFirstVisible:async()=>({click:async(opts:any)=>{if(!opts.trial)clicks++}}),
      readMessageTexts:async()=>kind!=='unconfirmed'&&clicks?[draft.text]:[],
      countRightMsgBubbles:async()=>({total:clicks+uploads,hasUploading:false,failed:false}),
      prepareFastImage:async()=>{
        if(kind==='switched')active='session-23';
        if(kind==='takeover')store.setHumanTakeover(sid,true);
        return 'test.png';
      }
    });
    (rpa as any).pendingDraftMeta.set(sid,{fingerprint:visitorTurn(turn).fingerprint,rawImageUrls:[]});
    const result=await rpa.sendPendingDraft(sid,draft.text,draft.createdAt);
    assert.equal(result.ok,!['unconfirmed','login'].includes(kind),kind);
    if(kind==='login')assert.match(result.error!,/未登录/);
    if(['switched','takeover'].includes(kind))assert.match(result.warning!,/0\/1/);
    assert.equal(uploads,kind==='sent'?2:0);
    assert.equal((await rpa.sendPendingDraft(sid,draft.text,draft.createdAt)).ok,false);
    assert.equal(clicks,kind==='login'?0:1);
    if (result.ok) {
      // 七鱼可能折叠换行。连续巡检同一条已发送文字，不能多出一条 AI 回复。
      active=sid;
      const bubble={messageId:'sent-1',isLeft:false,text:draft.text.replace('\n',' '),images:[]};
      const dom={...frame,evaluate:async()=>[bubble]};
      for(let i=0;i<3;i++)await rpa['syncSessionTimelineFromDom'](dom as any,sid,'New');
      const session=runtime.getSessionDetail(sid)!;
      assert.equal(session.messages.length,1,'文字只提交一次，回读也只能显示一条');
      const reply=session.messages[0];
      assert.equal(reply.messageId,bubble.messageId);
      assert.equal(reply.text,draft.text);
      assert.equal(session.lastReplyText,draft.text);
      assert.equal(session.replyCount,1);
      assert.equal(reply.evidence?.sentImages,uploads);
      assert.equal(reply.evidence?.expectedImages,draft.replyImages.length);
      assert.match(reply.meta!,/人工确认发送/);
      assert.ok(reply.meta?.includes('截图上传确认 '+uploads+'/'+draft.replyImages.length));
      // 两个不同消息编号即使同文也要展示，不能隐藏真正的重复发送。
      await rpa['syncSessionTimelineFromDom']({...dom,evaluate:async()=>[bubble,{...bubble,messageId:'sent-2'}]} as any,sid,'New');
      assert.deepEqual(runtime.getSessionDetail(sid)!.messages.map(m=>m.messageId),['sent-1','sent-2']);
      assert.equal(clicks,1);
    }
  }
});

test('6 维健康检查 /health 与 /health/ready 精准感知掉线、验证码、模型宕机与巡检停摆', async (t) => {
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;
  cfg.rpa.pollIntervalMs = 1500;

  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `health-6d-${Date.now()}.json`)),
  );
  runtime.setMode('auto');
  runtime.updateBrowserStatus(true, '运行中');
  runtime.updateQiyuLoginStatus(true, '已登录七鱼会话页', false);
  runtime.updateAgentStatus('online', '在线');
  runtime.updateLlmStatus(true, '云端接口可用');
  runtime.recordPollHeartbeat();

  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  // 1. 全链路正常 -> /health 200 status=ok，/health/ready 200
  const okReady = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(okReady.statusCode, 200);
  assert.equal(okReady.json().status, 'ok');
  assert.equal(okReady.json().ready, true);

  // 2. 七鱼掉线/触发验证码 -> /health 仍 200（防 Docker 杀容器）但 status=degraded，/health/ready 返回 503
  runtime.updateQiyuLoginStatus(false, '登录页触发滑块验证码', true);
  const capHealth = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(capHealth.statusCode, 200);
  assert.equal(capHealth.json().status, 'degraded');
  assert.equal(capHealth.json().checks.qiyuLogin.captchaBlocked, true);
  const capReady = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(capReady.statusCode, 503);

  // 3. 恢复登录后模拟大模型宕机 -> status=down，/health/ready 返回 503
  runtime.updateQiyuLoginStatus(true, '已登录七鱼会话页', false);
  runtime.updateLlmStatus(false, 'HTTP 503');
  const llmDown = await app.inject({ method: 'GET', url: '/health/ready' });
  assert.equal(llmDown.statusCode, 503);
  assert.equal(llmDown.json().status, 'down');
  assert.equal(llmDown.json().checks.llm.ok, false);

  // 4. 模拟巡检心跳超时停摆 -> polling check 告警 error
  runtime.updateLlmStatus(true, '恢复正常');
  const futureReport = runtime.getHealthReport(Date.now() + 60_000);
  assert.equal(futureReport.checks.polling.ok, false);
  assert.equal(futureReport.ready, false);
});

test('AlertNotifier 校验 Webhook 安全地址、按编码冷却防刷屏，且控制台支持测试告警', async (t) => {
  const { AlertNotifier, isValidAlertWebhookUrl } = await import('../src/rpa/alertNotifier.js');

  assert.equal(isValidAlertWebhookUrl(''), true);
  assert.equal(isValidAlertWebhookUrl('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=demo'), true);
  assert.equal(isValidAlertWebhookUrl('http://127.0.0.1:9999/hook'), true);
  assert.equal(isValidAlertWebhookUrl('http://evil.example.com/hook'), false);

  const payloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    payloads.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  }) as typeof fetch;

  const notifier = new AlertNotifier(
    () => 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    () => 600_000,
    mockFetch,
  );
  const t0 = 1_700_000_000_000;
  const r1 = await notifier.notify({ code: 'qiyu_logged_out', severity: 'error', title: '七鱼掉线', detail: '回到登录页' }, { now: t0 });
  assert.equal(r1.sent, true);
  assert.equal(payloads[0].body.msgtype, 'text');

  // 冷却期内同类告警不重复发送
  const r2 = await notifier.notify({ code: 'qiyu_logged_out', severity: 'error', title: '七鱼掉线', detail: '回到登录页' }, { now: t0 + 10_000 });
  assert.equal(r2.sent, false);
  assert.match(r2.skippedReason || '', /冷却中/);

  // 超过冷却期恢复发送
  const r3 = await notifier.notify({ code: 'qiyu_logged_out', severity: 'error', title: '七鱼掉线', detail: '回到登录页' }, { now: t0 + 601_000 });
  assert.equal(r3.sent, true);
  assert.equal(payloads.length, 2);

  // 控制台 /api/config 拒绝非 https Webhook，允许保存合法地址并支持 /api/alerts/test
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;
  const runtime = new RpaRuntimeController(
    cfg,
    new FileBackedSessionStore(path.join(os.tmpdir(), `alert-cfg-${Date.now()}.json`)),
  );
  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  const badRes = await app.inject({
    method: 'POST',
    url: '/api/config',
    payload: { alerts: { webhookUrl: 'http://insecure.example.com/hook' } },
  });
  assert.equal(badRes.statusCode, 400);

  const testNoUrl = await app.inject({ method: 'POST', url: '/api/alerts/test' });
  assert.equal(testNoUrl.statusCode, 200);
  assert.equal(testNoUrl.json().ok, false);
});

test('每日质量指标持久化到 metrics-daily.json，重启后恢复当日数据并汇总 7 日趋势', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'daily-metrics-'));
  const metricsPath = path.join(tmpDir, 'metrics-daily.json');
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.console.metricsFile = metricsPath;
  cfg.kb.vectorEnabled = false;

  const r1 = new RpaRuntimeController(cfg, new FileBackedSessionStore(path.join(tmpDir, 's1.json')));
  r1.recordDecision('answer', 800);
  r1.recordDecision('clarify', 600);
  r1.recordDecision('handoff', 1000, '已审核单据无修改入口，需核实权限');
  r1.markSessionTransferred('sess-t1', '光谱云诊/客服组', '测试诊所');
  r1.flushMetricsNow();

  // 模拟容器重启，重新加载同一个 metrics-daily.json
  const r2 = new RpaRuntimeController(cfg, new FileBackedSessionStore(path.join(tmpDir, 's2.json')));
  const snap = r2.getSnapshot();
  assert.equal(snap.quality.answer, 1);
  assert.equal(snap.quality.clarify, 1);
  assert.equal(snap.quality.handoff, 1);
  assert.equal(snap.dailyMetrics.summary7d.total, 3);
  assert.equal(snap.dailyMetrics.summary7d.transferred, 1);
  assert.equal(snap.dailyMetrics.summary7d.resolutionRate, null);
  assert.equal(snap.dailyMetrics.summary7d.topHandoffReasons[0]?.category, '单据状态与权限核实');

  const app = await startConsoleServer(r2, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });
  const qRes = await app.inject({ method: 'GET', url: '/quality/data' });
  assert.equal(qRes.statusCode, 200);
  assert.equal(qRes.json().dailyMetrics.summary7d.total, 3);
});

test('无法切换或侧栏不可见时不假报成功，目标会话有转接凭证才归档', async () => {
  const { QiyuWorkbenchRpa } = await import('../src/rpa/qiyuWorkbenchRpa.js');
  const cfg = loadConfig();
  cfg.kb.vectorEnabled = false;
  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(cfg, store);
  runtime.upsertSession('session-ext-1', { title: '南昌承红医疗服务有限公司-光谱云诊', status: 'ai' });

  const rpa = new QiyuWorkbenchRpa({ config: cfg, store, runtime } as any);
  Object.assign(rpa, {
    resolveWorkbenchPage: () => ({ url: () => 'https://ysb08.qiyukf.com/chat/', mainFrame: () => ({}) }),
    resolveChatFrame: async () => null,
    activateSessionInSidebar: async () => false,
  });

  const failed = await rpa.triggerTransferCurrentSession('session-ext-1');
  assert.equal(failed.ok,false);
  assert.equal(runtime.getSessionDetail('session-ext-1')?.status,'ai');
  assert.equal(store.isHumanTakeover('session-ext-1'),false);
  Object.assign(rpa,{
    resolveChatFrame:async()=>({frame:{}}),
    activateSessionInSidebar:async()=>true,
    readActiveSessionTitle:async()=>'测试',
    hasTransferNotice:async()=>true,
  });
  const res = await rpa.triggerTransferCurrentSession('session-ext-1');
  assert.equal(res.ok, true);
  assert.equal(res.alreadyGone, true);
  assert.match(res.message || '', /已归入「已转接」/);

  const detail = runtime.getSessionDetail('session-ext-1');
  assert.equal(detail?.status, 'transferred');
  assert.equal(detail?.transferredTo, '七鱼已确认转接');
});

test('客户确认解决按实际回复问题计数，追问、看页面和演练决策不算已解决',async t=>{
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'outcome-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const cfg=loadConfig();cfg.console.metricsFile=path.join(tmp,'metrics.json');
  await fs.writeFile(cfg.console.metricsFile,JSON.stringify({days:[{date:'2019-11-01',answer:100}]}));
  const store=new InMemorySessionStore();
  const runtime=new RpaRuntimeController(cfg,store);
  for(let i=0;i<5;i++)runtime.recordDecision('clarify',20);
  const summary=()=>runtime.getDailyMetricsSummary(7).summary7d;
  assert.equal(summary().total,5);
  assert.equal(summary().resolutionRate,null);
  for(const id of ['a','b','c'])store.mergeDiagnosisState(id,{turn:1});
  runtime.recordReply('a','测试','问题','回复','kb_rag_llm',undefined,2,1);
  runtime.recordCustomerConfirmation('a','我先看看');
  runtime.recordCustomerConfirmation('a','找到了');
  assert.equal(summary().resolutionRate,0);
  runtime.recordCustomerConfirmation('a','好了，谢谢');
  runtime.recordCustomerConfirmation('a','解决了');
  runtime.recordReply('b','测试','问题','追问','clarify');
  runtime.recordReply('b','测试','补充','追问','clarify · 人工确认发送');
  runtime.recordCustomerConfirmation('b','解决了');
  runtime.recordReply('c','测试','问题','追问','clarify');
  runtime.recordReply('c','测试','补充','回复','kb_rag_llm');
  runtime.recordCustomerConfirmation('c','解决了');
  runtime.flushMetricsNow();
  const reopened=new RpaRuntimeController(cfg,new InMemorySessionStore());
  const s=reopened.getDailyMetricsSummary(7).summary7d;
  assert.equal(s.served,3);
  assert.equal(s.confirmed,2);
  assert.equal(s.resolutionRate,66.7);
  assert.equal(s.firstResolutionRate,33.3);
  assert.equal(s.imageDeliveryRate,50);
  assert.equal(s.continuedClarificationRate,33.3);
});

test('实际读取侧栏抛错时不误转接，不清草稿，不累计已转接次数',async()=>{
  const {QiyuWorkbenchRpa}=await import('../src/rpa/qiyuWorkbenchRpa.js');
  const cfg=loadConfig();cfg.console.metricsFile='';
  const store=new InMemorySessionStore(),runtime=new RpaRuntimeController(cfg,store);
  const id='session-100';
  runtime.recordPendingDraft(id,'测试',{text:'原有草稿',createdAt:1,visitorText:'客户',source:'clarify'});
  const rpa=new QiyuWorkbenchRpa({config:cfg,store,runtime} as any);
  Object.assign(rpa,{
    resolveWorkbenchPage:()=>({url:()=>'https://example.invalid/chat/?id=200'}),
    resolveChatFrame:async()=>({frame:{evaluate:async()=>{throw Error('模拟侧栏未加载')}}})
  });
  const res=await rpa.triggerTransferCurrentSession(id);
  assert.equal(res.ok,false);
  assert.equal(runtime.getSessionDetail(id)?.pendingDraft?.text,'原有草稿');
  assert.equal(runtime.getDailyMetricsSummary().summary7d.transferred,0);
  assert.equal(store.isHumanTakeover(id),false);
});

test('七鱼登录识别辅助函数与控制台 /api/agent/login、/api/agent/screenshot 接口正常且不泄露密码', async (t) => {
  const {
    isQiyuLoginUrl,
    isQiyuChatUrl,
    isLoginButtonLabel,
    detectLoginCaptchaText,
    extractLoginErrorText,
  } = await import('../src/rpa/qiyuWorkbenchRpa.js');

  assert.equal(isQiyuLoginUrl('https://ysb08.qiyukf.com/login?reqUrl=https://ysb08.qiyukf.com/chat/'), true);
  assert.equal(isQiyuChatUrl('https://ysb08.qiyukf.com/login?reqUrl=https://ysb08.qiyukf.com/chat/'), false);
  assert.equal(isQiyuChatUrl('https://ysb08.qiyukf.com/chat/?id=12345'), true);

  assert.equal(isLoginButtonLabel('登 录'), true);
  assert.equal(isLoginButtonLabel('立即登录'), true);
  assert.equal(isLoginButtonLabel('Sign in'), true);
  assert.equal(isLoginButtonLabel('Login'), true);
  assert.equal(isLoginButtonLabel('忘记密码'), false);

  assert.equal(detectLoginCaptchaText('请向右滑动完成安全验证'), true);
  assert.equal(detectLoginCaptchaText('请输入短信验证码'), true);
  assert.equal(detectLoginCaptchaText('点击完成验证'), true);
  assert.equal(detectLoginCaptchaText('网易七鱼企业登录'), false);

  assert.equal(extractLoginErrorText('欢迎登录\n账号或密码错误，请重新输入\n忘记密码'), '账号或密码错误，请重新输入');
  assert.equal(extractLoginErrorText('欢迎登录\n请输入密码'), '请输入密码');
  assert.equal(extractLoginErrorText('欢迎登录\n企业客服工作台'), null);

  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;
  cfg.console.metricsFile = '';

  const runtime = new RpaRuntimeController(cfg, new InMemorySessionStore());
  let receivedInput: { username?: string; password?: string; rememberInMemory?: boolean; autoOnline?: boolean } | null = null;
  const app = await startConsoleServer(runtime, 0, '127.0.0.1', {
    loginQiyu: async (input) => {
      receivedInput = input;
      return { ok: true, status: 'navigated', detail: '登录成功，坐席已上线（在线）', agentStatusText: '在线' };
    },
    captureScreenshot: async () => ({
      ok: true,
      dataUrl: 'data:image/jpeg;base64,/9j/4AAQ',
      url: 'https://ysb08.qiyukf.com/login',
      isLoginPage: true,
      hasCaptcha: false,
      pageError: '',
    }),
  });
  t.after(async () => {
    await app.close();
  });

  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/agent/login',
    payload: {
      username: 'agent@clinic.com',
      password: 'SecretPass#99',
      rememberInMemory: true,
      autoOnline: true,
    },
  });
  assert.equal(loginRes.statusCode, 200);
  assert.equal(loginRes.json().ok, true);
  assert.ok(!loginRes.body.includes('SecretPass#99'));
  assert.deepEqual(receivedInput, {
    username: 'agent@clinic.com',
    password: 'SecretPass#99',
    rememberInMemory: true,
    autoOnline: true,
  });

  const shotRes = await app.inject({ method: 'GET', url: '/api/agent/screenshot' });
  assert.equal(shotRes.statusCode, 200);
  assert.equal(shotRes.json().ok, true);
  assert.equal(shotRes.json().isLoginPage, true);
});

test('noVNC 安全隧道支持控制台鉴权、HTTP 静态代理、路径穿越拦截与 WebSocket 双向透传', async (t) => {
  const http = await import('node:http');
  const net = await import('node:net');

  let receivedUpstreamUpgradeHeaders = '';
  const mockVnc = http.createServer((req, res) => {
    if (req.url?.startsWith('/vnc.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>mock-novnc-canvas</body></html>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  const openSockets = new Set<import('node:net').Socket>();
  mockVnc.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  mockVnc.on('upgrade', (req, socket) => {
    receivedUpstreamUpgradeHeaders = JSON.stringify(req.headers);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.on('data', (chunk) => {
      socket.write(Buffer.concat([Buffer.from('echo:'), chunk]));
    });
  });

  await new Promise<void>((resolve) => mockVnc.listen(0, '127.0.0.1', resolve));
  const mockAddr = mockVnc.address();
  assert.ok(mockAddr && typeof mockAddr === 'object');
  const mockPort = mockAddr.port;
  t.after(async () => {
    for (const sock of openSockets) sock.destroy();
    mockVnc.closeAllConnections?.();
    await new Promise<void>((resolve) => mockVnc.close(() => resolve()));
  });

  const cfg = loadConfig();
  cfg.console.authUsername = 'admin';
  cfg.console.authPassword = 'VncProxySecret!2026';
  cfg.console.allowRemote = true;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;
  cfg.console.metricsFile = '';

  let vncActive = false;
  const makeStatus = () => ({
    supported: true,
    active: vncActive,
    external: false,
    display: ':99',
    port: mockPort,
    startedAt: vncActive ? Date.now() : 0,
    autoStopAt: vncActive ? Date.now() + 900000 : 0,
    urlPath: '/vnc/vnc.html?path=vnc/websockify&autoconnect=true&resize=scale',
    detail: vncActive ? '运行中' : '未启动',
  });

  const runtime = new RpaRuntimeController(cfg, new InMemorySessionStore());
  const app = await startConsoleServer(runtime, 0, '127.0.0.1', {
    getVncStatus: async () => makeStatus(),
    startVncSession: async () => {
      vncActive = true;
      return { ok: true, status: makeStatus(), detail: 'ok' };
    },
    stopVncSession: async () => {
      vncActive = false;
      return { ok: true, status: makeStatus(), detail: 'stopped' };
    },
  });
  t.after(async () => {
    await app.close();
  });

  const consoleAddr = app.server.address();
  assert.ok(consoleAddr && typeof consoleAddr === 'object');
  const consolePort = consoleAddr.port;

  // 1. 未登录访问 /vnc/* 必须拦截 401
  const unauthHtml = await app.inject({ method: 'GET', url: '/vnc/vnc.html' });
  assert.equal(unauthHtml.statusCode, 401);

  // 2. 登录控制台获取 Cookie
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { username: 'admin', password: 'VncProxySecret!2026' },
  });
  assert.equal(loginRes.statusCode, 200);
  const rawSetCookie = loginRes.headers['set-cookie'];
  const cookieHeader = Array.isArray(rawSetCookie)
    ? rawSetCookie[0].split(';')[0]
    : String(rawSetCookie || '').split(';')[0];
  assert.ok(cookieHeader.includes('gp_console_session='));

  // 3. 未启动时访问 /vnc/vnc.html 返回 503
  const inactiveRes = await app.inject({
    method: 'GET',
    url: '/vnc/vnc.html',
    headers: { cookie: cookieHeader },
  });
  assert.equal(inactiveRes.statusCode, 503);

  // 4. 启动 noVNC 后代理静态页成功，路径穿越被拦截
  const startRes = await app.inject({
    method: 'POST',
    url: '/api/agent/vnc/start',
    headers: { cookie: cookieHeader },
  });
  assert.equal(startRes.statusCode, 200);
  assert.equal(startRes.json().ok, true);

  const okHtml = await app.inject({
    method: 'GET',
    url: '/vnc/vnc.html?path=vnc/websockify',
    headers: { cookie: cookieHeader },
  });
  assert.equal(okHtml.statusCode, 200);
  assert.ok(okHtml.body.includes('mock-novnc-canvas'));

  const traversalRes = await app.inject({
    method: 'GET',
    url: '/vnc/..%2F..%2Fetc%2Fpasswd',
    headers: { cookie: cookieHeader },
  });
  assert.equal(traversalRes.statusCode, 400);

  // 5. 未鉴权 WebSocket Upgrade 必须返回 401
  const unauthWs = await new Promise<string>((resolve, reject) => {
    const s = net.connect(consolePort, '127.0.0.1', () => {
      s.write(
        'GET /vnc/websockify HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    let buf = '';
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error('unauthWs timeout: ' + buf));
    }, 4000);
    const done = () => {
      clearTimeout(timer);
      resolve(buf);
    };
    s.on('data', (c) => {
      buf += c.toString('utf8');
      if (buf.includes('\r\n\r\n')) {
        s.destroy();
        done();
      }
    });
    s.on('close', done);
    s.on('error', (err) => {
      clearTimeout(timer);
      if (buf) resolve(buf);
      else reject(err);
    });
  });
  assert.ok(unauthWs.startsWith('HTTP/1.1 401'));

  // 6. 已鉴权 WebSocket Upgrade 透传成功，且剥离控制台 Cookie
  const wsResult = await new Promise<string>((resolve, reject) => {
    const s = net.connect(consolePort, '127.0.0.1', () => {
      s.write(
        `GET /vnc/websockify HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: ${cookieHeader}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let buf = '';
    let sentPing = false;
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error('wsResult timeout: ' + buf));
    }, 4000);
    s.on('data', (c) => {
      buf += c.toString('utf8');
      if (!sentPing && buf.includes('101 Switching Protocols')) {
        sentPing = true;
        s.write('rfb-hello');
      }
      if (buf.includes('echo:rfb-hello')) {
        clearTimeout(timer);
        s.destroy();
        resolve(buf);
      }
    });
    s.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.ok(wsResult.includes('101 Switching Protocols'));
  assert.ok(wsResult.includes('echo:rfb-hello'));
  assert.ok(!receivedUpstreamUpgradeHeaders.includes('gp_console_session'));

  // 7. 关闭后 /vnc/vnc.html 恢复 503
  const stopRes = await app.inject({
    method: 'POST',
    url: '/api/agent/vnc/stop',
    headers: { cookie: cookieHeader },
  });
  assert.equal(stopRes.statusCode, 200);
  const afterStop = await app.inject({
    method: 'GET',
    url: '/vnc/vnc.html',
    headers: { cookie: cookieHeader },
  });
  assert.equal(afterStop.statusCode, 503);
});

test('热切换浏览器（启动/关闭 noVNC 画布）期间 pollLoop 不退出并自动恢复巡检心跳', async () => {
  const { QiyuWorkbenchRpa } = await import('../src/rpa/qiyuWorkbenchRpa.js');
  const cfg = loadConfig();
  cfg.console.metricsFile = '';
  cfg.rpa.pollIntervalMs = 500;
  cfg.rpa.autoLogin = false;

  const runtime = new RpaRuntimeController(cfg, new InMemorySessionStore());
  runtime.setMode('dry_run');
  const rpa = new QiyuWorkbenchRpa({ config: cfg, store: new InMemorySessionStore(), runtime } as any);

  const fakePage = {
    isClosed: () => false,
    url: () => 'https://ysb08.qiyukf.com/chat/',
  };
  const fakeContext = {
    pages: () => [fakePage],
  };

  let scans = 0;
  Object.assign(rpa, {
    running: true,
    context: undefined,
    relaunching: true,
    checkLlmHealth: async () => true,
    pollAgentStatusReadOnly: async () => {},
    scanOnce: async () => {
      scans += 1;
      if (scans >= 2) {
        (rpa as any).running = false;
      }
    },
  });

  const loopPromise = (rpa as any).pollLoop();
  // 模拟热切换期间 context 暂时为 undefined，600ms 后恢复新 context
  await new Promise((r) => setTimeout(r, 650));
  Object.assign(rpa, { context: fakeContext, relaunching: false });

  await Promise.race([
    loopPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('pollLoop exited or hung')), 4000)),
  ]);

  assert.ok(scans >= 2, `expected >= 2 scans after relaunch, got ${scans}`);
  assert.ok(runtime.getSnapshot().pollCount >= 2);
});

test('告警推送包含具体影响与处理指引、优雅停机不误报 browser_down、恢复后闭环通知并重置冷却', async () => {
  const { AlertNotifier } = await import('../src/rpa/alertNotifier.js');

  const sentBodies: Array<Record<string, unknown>> = [];
  const mockFetch = (async (_url: string | URL, init?: RequestInit) => {
    sentBodies.push(JSON.parse(String(init?.body || '{}')));
    return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
  }) as typeof fetch;

  const notifier = new AlertNotifier(
    () => 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
    () => 600_000,
    mockFetch,
  );

  // 未告警前调用 resolve 不发噪音
  const noOp = await notifier.resolve('qiyu_captcha', { title: '恢复', detail: '已登录' });
  assert.equal(noOp.sent, false);

  const t0 = 1_700_000_000_000;
  const r1 = await notifier.notify(
    {
      code: 'qiyu_captcha',
      severity: 'error',
      title: '七鱼登录触发人机安全验证，需人工介入',
      detail: '登录页出现「点击完成验证」安全校验',
      impact: '云端 AI 暂时无法接收新客户咨询',
      action: '打开控制台点「登录七鱼」→「启动 noVNC 远程验证」',
      context: '模式=仅填草稿(演练) ｜ 七鱼=触发安全验证 ｜ 坐席=离线',
    },
    { now: t0 },
  );
  assert.equal(r1.sent, true);
  const content1 = String((sentBodies[0].text as { content?: string })?.content || '');
  assert.ok(content1.includes('🚨【严重告警】七鱼登录触发人机安全验证'));
  assert.ok(content1.includes('问题现象：登录页出现「点击完成验证」安全校验'));
  assert.ok(content1.includes('业务影响：云端 AI 暂时无法接收新客户咨询'));
  assert.ok(content1.includes('建议处理：打开控制台点「登录七鱼」→「启动 noVNC 远程验证」'));
  assert.ok(content1.includes('当前现场：模式=仅填草稿(演练)'));

  // 故障恢复发送闭环通知并清除冷却
  const rec = await notifier.resolve(
    'qiyu_captcha',
    { title: '七鱼安全验证已通过并恢复登录', detail: '已重新进入七鱼在线会话页' },
    { now: t0 + 5_000 },
  );
  assert.equal(rec.sent, true);
  const content2 = String((sentBodies[1].text as { content?: string })?.content || '');
  assert.ok(content2.includes('✅【故障恢复】七鱼安全验证已通过并恢复登录'));

  // 清除冷却后同编码再次故障可立即告警
  const r2 = await notifier.notify(
    { code: 'qiyu_captcha', severity: 'error', title: '再次触发验证', detail: '需要人工处理' },
    { now: t0 + 10_000 },
  );
  assert.equal(r2.sent, true);

  // 优雅停机（graceful: true）不触发 browser_down 误报
  const cfg = loadConfig();
  cfg.console.metricsFile = '';
  cfg.console.stateFile = '';
  cfg.console.alertWebhookUrl = 'http://127.0.0.1:1/never-called';
  const runtime = new RpaRuntimeController(cfg, new InMemorySessionStore());
  let emitted = 0;
  runtime.emitAlert = (async () => {
    emitted += 1;
    return { sent: true };
  }) as typeof runtime.emitAlert;

  runtime.updateBrowserStatus(true, '运行中 (无头)');
  runtime.updateBrowserStatus(false, '服务正常停止/重启中', { graceful: true });
  assert.equal(emitted, 0);

  // 非优雅崩溃才触发 browser_down 告警
  runtime.updateBrowserStatus(true, '运行中 (无头)');
  runtime.updateBrowserStatus(false, '浏览器实例已关闭或意外断开');
  assert.equal(emitted, 1);
});

test('控制台重启后仅合并旧版上传回执与紧邻的七鱼回读，保留真实消息和图片', async t => {
  const { QiyuWorkbenchRpa } = await import('../src/rpa/qiyuWorkbenchRpa.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qiyu-echo-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const cfg=loadConfig();
  Object.assign(cfg.console,{stateFile:'',metricsFile:'',dbFile:path.join(dir,'test.db'),alertWebhookUrl:''});
  const old=new RpaRuntimeController(cfg,new InMemorySessionStore());
  const text='退费后点【重新收费】。\n再回【问诊】。';
  const legacy=text+' [截图上传确认 2/2]';
  const evidence={source:'kb_rag_llm · 人工确认发送',workflows:[],sources:[],expectedImages:2,sentImages:2,hasVideo:false};
  const visitor={role:'visitor' as const,text:'退费后怎么修改处方？',time:1,messageId:'q1'};
  const sent={role:'ai' as const,text:legacy,time:2,evidence,meta:'来源: '+evidence.source};
  const echo={role:'ai' as const,text:text.replace('\n',' '),time:1002,meta:'AI 回复'};
  const picture={role:'staff' as const,text:'[发送了 1 张图片]',time:1003,images:['https://example.invalid/1.jpg']};
  const sessions=['with-id','without-id'];
  for(const sid of sessions)old.upsertSession(sid,{title:'测试',status:'ai',lastReplyText:legacy,replyCount:1,
    messages:[visitor,sent,{...echo,messageId:sid==='with-id'?'r1':undefined},picture]});
  old.upsertSession('two',{title:'测试',status:'ai',messages:[
    visitor,{...sent,messageId:'a'},{...echo,messageId:'b'}, {...visitor,text:legacy,messageId:'q2'},
    sent,{...echo,time:90000}, {...echo,role:'staff',meta:'人工客服'},
  ]});
  old.closeArchive();
  const store=new InMemorySessionStore();
  const runtime=new RpaRuntimeController(cfg,store);
  t.after(()=>runtime.closeArchive());
  const rpa=new QiyuWorkbenchRpa({store,config:cfg,runtime} as any);
  for(const sid of sessions){
    const session=runtime.getSessionDetail(sid)!;
    assert.equal(session.lastReplyText,text);
    assert.deepEqual(session.messages.map(m=>m.role),['visitor','ai','staff']);
    assert.equal(session.messages[1].text,text);
    assert.equal(session.messages[1].messageId,sid==='with-id'?'r1':undefined);
    assert.match(session.messages[1].meta!,/人工确认发送.*截图上传确认 2\/2/);
    assert.deepEqual(session.messages[2].images,picture.images);
    Object.assign(rpa,{readActiveSessionId:async()=>sid});
    const frame={page:()=>({}),evaluate:async()=>[
      {isLeft:true,text:visitor.text,messageId:'q1',images:[]},
      {isLeft:false,text:echo.text,messageId:'r1',images:[]},
    ]};
    await rpa['syncSessionTimelineFromDom'](frame as any,sid,'测试');
    assert.deepEqual(runtime.getSessionDetail(sid)!.messages.map(m=>m.role),['visitor','ai','staff']);
  }
  const two=runtime.getSessionDetail('two')!.messages;
  assert.equal(two.length,7);
  assert.equal(two[3].text,legacy);
  assert.equal(two.at(-1)?.role,'staff');
});

test('SQLite 数据库持久化转接记录与会话上下文，服务重启后完整恢复且支持标记已沉淀入库', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqlite-archive-test-'));
  const dbPath = path.join(tmpDir, 'console-records.db');
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  const makeCfg = () => {
    const cfg = loadConfig();
    cfg.console.stateFile = '';
    cfg.console.metricsFile = '';
    cfg.console.dbFile = dbPath;
    cfg.console.authPassword = '';
    cfg.console.allowRemote = false;
    cfg.console.enableCaseDesk = false;
    cfg.kb.vectorEnabled = false;
    return cfg;
  };

  // 1. 首次启动：产生一条带视觉诊断与转接摘要的已转接会话 + 一条待人工会话
  const rt1 = new RpaRuntimeController(makeCfg(), new InMemorySessionStore());
  rt1.upsertSession('sess-tr-1', {
    title: '济民诊所-光谱云诊',
    lastVisitorText: '从码上放心导入没法导，这是什么原因',
    diagnosis: '视觉诊断[采购入库 / 电脑]: 批发企业不允许调用医疗机构接口',
    handoffReason: '医保与追溯码报错需核查',
    handoffSummary: '【转人工原因】模块:医保与追溯码 | 报错:企业类型为批发企业不允许调用[码上放心-医疗机构]',
  });
  rt1.appendSessionMessage('sess-tr-1', '济民诊所-光谱云诊', {
    role: 'visitor',
    text: '从码上放心导入没法导，这是什么原因',
    images: ['https://ysb08.qiyukf.com/mock-img.png', 'data:image/png;base64,AAA'],
  });
  rt1.markSessionTransferred('sess-tr-1', '光谱云诊/客服组', '济民诊所-光谱云诊');

  rt1.setSessionTakeover('sess-hum-1', true, '需核对单据状态', '【转人工原因】模块:库存与采购');
  rt1.closeArchive();

  // 2. 模拟容器发版重启：全新 RpaRuntimeController 实例挂载同一 SQLite 文件
  const store2 = new InMemorySessionStore();
  const rt2 = new RpaRuntimeController(makeCfg(), store2);
  t.after(() => {
    rt2.closeArchive();
  });

  const restoredTr = rt2.getSessionDetail('sess-tr-1');
  assert.ok(restoredTr, '重启后已转接会话必须从 SQLite 恢复');
  assert.equal(restoredTr.status, 'transferred');
  assert.equal(restoredTr.transferredTo, '光谱云诊/客服组');
  assert.ok(restoredTr.handoffSummary?.includes('企业类型为批发企业'));
  assert.ok(restoredTr.diagnosis?.includes('批发企业'));
  assert.equal(restoredTr.messages.length, 2);
  // 验证大体积 data:image base64 未写入 SQLite，HTTP 图片 URL 保留
  assert.deepEqual(restoredTr.messages[0].images, ['https://ysb08.qiyukf.com/mock-img.png']);
  assert.equal(store2.isHumanTakeover('sess-tr-1'), true);
  assert.equal(store2.isHumanTakeover('sess-hum-1'), true);

  // 3. 验证 /api/transfers 检索与沉淀状态标记持久化
  const app = await startConsoleServer(rt2, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  const trBefore = (await app.inject({ method: 'GET', url: '/api/transfers?q=码上放心&adopted=pending' })).json();
  assert.equal(trBefore.total, 1);
  assert.equal(trBefore.items[0].sessionId, 'sess-tr-1');
  assert.equal(trBefore.items[0].adoptedToKb, false);

  rt2.markSessionAdoptedToKb('sess-tr-1');
  const trAfter = (await app.inject({ method: 'GET', url: '/api/transfers?adopted=done' })).json();
  assert.equal(trAfter.total, 1);
  assert.equal(trAfter.items[0].adoptedToKb, true);
  assert.equal(rt2.getSessionDetail('sess-tr-1')?.adoptedToKb, true);
});

test('七鱼系统事件提示识别覆盖超时未回复/发起会话/手动结束/无效会话，且不误过滤真实坐席回复', () => {
  const re = new RegExp(QIYU_SYSTEM_NOTICE_PATTERN);
  const systemNotices = [
    '用户长时间未回复，稍后系统将自动结束会话',
    '您长时间未回复，请尽快回复！',
    '客服 子豪 手动结束会话',
    '客服 姜亦俊 手动结束会话',
    '子豪发起了会话',
    '当前会话无访客消息，将默认识别为无效会话',
    '用户进入',
    '会话已结束',
    '系统已自动结束会话',
    '已转接给光谱云诊/客服组',
    '请对本次服务进行评价',
  ];
  for (const text of systemNotices) {
    assert.equal(isQiyuSystemNotice(text), true, `应识别为七鱼系统提示: ${text}`);
    assert.equal(re.test(text.replace(/\s+/g, '')), true, `浏览器端正则应一致识别: ${text}`);
  }

  const realStaffReplies = [
    '电脑端还是手机app呢老师',
    '欢迎开通光谱云诊系统！请先在小程序确认服务事项',
    '老师您好，请进入【采购入库】页面核对一下单据状态',
    '好的老师，我这边马上帮您看下',
  ];
  for (const text of realStaffReplies) {
    assert.equal(isQiyuSystemNotice(text), false, `不应误过滤真人回复: ${text}`);
  }
});

test('主页面状态接口暴露七鱼侧栏实时会话数与标题，console.html 包含实时画面核验卡片', async (t) => {
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;

  const runtime = new RpaRuntimeController(cfg, new InMemorySessionStore());
  runtime.updateQiyuSidebarState(2, ['诊所A-光谱云诊', '诊所B-光谱云诊']);

  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });

  const statusRes = await app.inject({ method: 'GET', url: '/api/status' });
  assert.equal(statusRes.statusCode, 200);
  const body = statusRes.json();
  assert.equal(body.qiyuSidebarCount, 2);
  assert.deepEqual(body.qiyuSidebarTitles, ['诊所A-光谱云诊', '诊所B-光谱云诊']);
  assert.ok(body.qiyuSidebarUpdatedAt > 0);

  const htmlRes = await app.inject({ method: 'GET', url: '/console' });
  assert.equal(htmlRes.statusCode, 200);
  assert.ok(htmlRes.body.includes('id="liveScreenSection"'));
  assert.ok(htmlRes.body.includes('id="liveSidebarBadge"'));
  assert.ok(htmlRes.body.includes('refreshLiveWorkbenchScreen'));
});

test('七鱼会话中(0)连续两次巡检自动归档已结束/离线待人工会话，并支持手动标记已处理', async (t) => {
  const cfg = loadConfig();
  cfg.console.authPassword = '';
  cfg.console.allowRemote = false;
  cfg.console.enableCaseDesk = false;
  cfg.kb.vectorEnabled = false;

  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(cfg, store);
  const oldTime = Date.now() - 30_000;

  runtime.setSessionTakeover('sess-old-human', true, '检测到真人坐席手动回复');
  // 模拟 30 秒前更新的旧待人工会话
  runtime.getSessionDetail('sess-old-human')!.updatedAt = oldTime;
  runtime.setSessionTakeover('sess-manual-resolve', true, '控制台手动切为人工接管');
  runtime.getSessionDetail('sess-manual-resolve')!.updatedAt = Date.now();

  assert.equal(runtime.getSnapshot().humanTakeoverCount, 2);
  assert.equal(runtime.getSnapshot().activeSessionsCount, 2);

  // 第 1 次看到会话中(0)：保守不立即归档（防短暂闪烁）
  assert.deepEqual(runtime.reconcileActiveQiyuSessions(0, [], Date.now()), []);
  assert.equal(runtime.getSnapshot().humanTakeoverCount, 2);

  // 第 2 次连续看到会话中(0)：自动归档超过 10 秒未更新的旧会话，刚更新的新会话暂不误归档
  const archived = runtime.reconcileActiveQiyuSessions(0, [], Date.now());
  assert.deepEqual(archived, ['sess-old-human']);
  assert.equal(runtime.getSessionDetail('sess-old-human')?.status, 'resolved');
  assert.equal(store.isHumanTakeover('sess-old-human'), false);
  assert.equal(runtime.getSnapshot().humanTakeoverCount, 1);
  assert.equal(runtime.getSnapshot().resolvedCount, 1);

  // 手动点击「已处理」归档剩余待人工会话
  const app = await startConsoleServer(runtime, 0, '127.0.0.1');
  t.after(async () => {
    await app.close();
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/session/resolve',
    payload: { sessionId: 'sess-manual-resolve' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().count, 1);
  assert.equal(runtime.getSessionDetail('sess-manual-resolve')?.status, 'resolved');
  assert.equal(runtime.getSnapshot().activeSessionsCount, 0);
  assert.equal(runtime.getSnapshot().humanTakeoverCount, 0);
  assert.equal(runtime.getSnapshot().resolvedCount, 2);

  const qRes = await app.inject({ method: 'GET', url: '/api/sessions?status=resolved' });
  assert.equal(qRes.statusCode, 200);
  assert.equal(qRes.json().total, 2);

  // 一键「结束会话」接口：调用七鱼关闭钩子并支持无钩子降级归档
  runtime.upsertSession('sess-close-1', { title: '康一诊所', status: 'ai', lastVisitorText: '明天吧' });
  let closedId = '';
  const appWithClose = await startConsoleServer(runtime, 0, '127.0.0.1', {
    closeSession: async (sid) => {
      closedId = sid;
      runtime.markSessionResolved(sid, '已在七鱼工作台点击「结束会话」结束会话');
      return { ok: true, message: '已在七鱼工作台执行「结束会话」并归档' };
    },
  });
  t.after(async () => {
    await appWithClose.close();
  });
  const closeRes = await appWithClose.inject({
    method: 'POST',
    url: '/api/session/close',
    payload: { sessionId: 'sess-close-1' },
  });
  assert.equal(closeRes.statusCode, 200);
  assert.equal(closeRes.json().ok, true);
  assert.equal(closedId, 'sess-close-1');
  assert.equal(runtime.getSessionDetail('sess-close-1')?.status, 'resolved');
});

test('聊天图片过滤排除头像企微角标(高清小图)、表情与 SVG 图标，保留真实客户截图', () => {
  // 14x14 渲染的企微头像角标（即便原图是 128x128 高清图）必须被过滤
  assert.equal(
    isChatContentImageCandidate({
      src: 'https://ysb08.qiyukf.net/wecom-corner.png',
      renderedWidth: 14,
      renderedHeight: 14,
      naturalWidth: 128,
      naturalHeight: 128,
    }),
    false,
  );
  // 24x24 小表情必须被过滤
  assert.equal(
    isChatContentImageCandidate({
      src: 'https://ysf.nosdn.127.net/emoji/smile.png',
      renderedWidth: 24,
      renderedHeight: 24,
      naturalWidth: 96,
      naturalHeight: 96,
    }),
    false,
  );
  // SVG 图标必须被过滤
  assert.equal(
    isChatContentImageCandidate({
      src: 'https://ysb08.qiyukf.net/static/chat-badge.svg',
      renderedWidth: 80,
      renderedHeight: 80,
      naturalWidth: 80,
      naturalHeight: 80,
    }),
    false,
  );
  // 真实客户发送的截图（在气泡内渲染 160x120）正常保留
  assert.equal(
    isChatContentImageCandidate({
      src: 'https://ysf.nosdn.127.net/yswx_20261223_demo.jpg',
      insideBubble: true,
      renderedWidth: 160,
      renderedHeight: 120,
      naturalWidth: 1080,
      naturalHeight: 810,
    }),
    true,
  );
});

test('智能连发防抖延长纯发图与短开场白合并窗口，且 SessionDecisions/TurnDebounce 准确报告活跃状态', async () => {
  assert.equal(computeEffectiveDebounceMs(0, { text: '', imageUrls: ['img1'] }), 0);
  assert.equal(computeEffectiveDebounceMs(4000, { text: '', imageUrls: ['img1'] }), 6000);
  assert.equal(computeEffectiveDebounceMs(2500, { text: '老师在吗', imageUrls: [] }), 5000);
  assert.equal(computeEffectiveDebounceMs(4000, { text: '请问采购入库单数量填错了怎么修改？', imageUrls: [] }), 4000);
  assert.equal(computeEffectiveDebounceMs(4000, { text: '这个怎么改', imageUrls: ['img1'] }), 4000);

  const debounce = new TurnDebounce();
  const t0 = 2_000_000;
  assert.equal(debounce.hasPending(t0), false);
  // 纯发图按 6000ms 合并
  assert.equal(debounce.ready('s-img', 'fp-1', 6000, t0), false);
  assert.equal(debounce.hasPending(t0 + 1000), true);
  assert.equal(debounce.isDue('s-img', 4000, t0 + 4500), false);
  assert.equal(debounce.isDue('s-img', 4000, t0 + 6100), true);
  assert.equal(debounce.isDue('s-img', 0, t0 + 1000), true);
  assert.equal(debounce.ready('s-img', 'fp-1', 6000, t0 + 6100), true);
  assert.equal(debounce.hasPending(t0 + 6100), false);

  const decisions = new SessionDecisions();
  assert.equal(decisions.hasActive(), false);
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  await decisions.prepare('s-img', 'dry_run:fp-1', async () => {
    await gate;
    return { action: 'reply', source: 'clarify', replyText: 'ok', hits: [] };
  });
  assert.equal(decisions.hasActive(), true);
  release();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(decisions.hasActive(), true);
  decisions.cancel('s-img');
  assert.equal(decisions.hasActive(), false);
});

test('结束会话按钮匹配优先命中七鱼顶栏「结束服务 / 结束会话」及温馨提示弹窗「结束会话」而非「好的」', () => {
  assert.equal(matchQiyuCloseButtonTier('结束服务'), 1);
  assert.equal(matchQiyuCloseButtonTier(' 结束 服务 '), 1);
  assert.equal(matchQiyuCloseButtonTier('结束会话'), 1);
  assert.equal(matchQiyuCloseButtonTier('清除会话'), 2);
  assert.equal(matchQiyuCloseButtonTier('', '结束服务'), 3);
  assert.equal(matchQiyuCloseButtonTier('会话转接'), 0);
  assert.equal(matchQiyuCloseButtonTier('服务小记'), 0);
  assert.equal(matchQiyuCloseButtonTier('新建工单'), 0);

  assert.equal(matchQiyuCloseConfirmTier('结束会话'), 1);
  assert.equal(matchQiyuCloseConfirmTier(' 确 定 '), 2);
  assert.equal(matchQiyuCloseConfirmTier('好的'), 0);
  assert.equal(matchQiyuCloseConfirmTier('取消'), 0);
});

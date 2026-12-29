import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { qualityRoutes } from './quality.js';
import Fastify, { type FastifyInstance } from 'fastify';
import type { RpaRunMode, RpaRuntimeController, RuntimeFeatureFlags } from './runtimeState.js';
import type { VncStatus } from './vncManager.js';

const SESSION_COOKIE_NAME = 'gp_console_session';
const SESSION_MAX_AGE_SEC = 7 * 24 * 60 * 60;

function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function verifyBasicAuth(
  authHeader: string | undefined,
  expectedUser: string,
  expectedPassword: string,
): boolean {
  if (!authHeader || !authHeader.startsWith('Basic ')) return false;
  let decoded = '';
  try {
    decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  const user = decoded.slice(0, sep);
  const pass = decoded.slice(sep + 1);
  return timingSafeEqualStr(user, expectedUser) && timingSafeEqualStr(pass, expectedPassword);
}

export function createSessionCookieToken(
  username: string,
  password: string,
  nowMs = Date.now(),
): string {
  const exp = Math.floor(nowMs / 1000) + SESSION_MAX_AGE_SEC;
  const payload = Buffer.from(`${username}:${exp}`, 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', `gp-console-v1:${password}`)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionCookie(
  cookieHeader: string | undefined,
  expectedUser: string,
  expectedPassword: string,
  nowMs = Date.now(),
): boolean {
  if (!cookieHeader) return false;
  const parts = cookieHeader.split(';');
  let rawToken = '';
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === SESSION_COOKIE_NAME) {
      rawToken = part.slice(idx + 1).trim();
      break;
    }
  }
  if (!rawToken) return false;
  const dot = rawToken.indexOf('.');
  if (dot <= 0) return false;
  const payload = rawToken.slice(0, dot);
  const sig = rawToken.slice(dot + 1);
  const expectedSig = crypto
    .createHmac('sha256', `gp-console-v1:${expectedPassword}`)
    .update(payload)
    .digest('base64url');
  if (!timingSafeEqualStr(sig, expectedSig)) return false;
  let decoded = '';
  try {
    decoded = Buffer.from(payload, 'base64url').toString('utf8');
  } catch {
    return false;
  }
  const sep = decoded.lastIndexOf(':');
  if (sep < 0) return false;
  const user = decoded.slice(0, sep);
  const exp = Number(decoded.slice(sep + 1));
  if (!Number.isFinite(exp) || exp < Math.floor(nowMs / 1000)) return false;
  return timingSafeEqualStr(user, expectedUser);
}

function renderLoginPage(nextPath: string): string {
  const safeNext = nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/console';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>登录 · 光谱云诊 AI 客服控制台</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #F5F7FA;
      color: #1D2939;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      padding: 20px;
    }
    .card {
      width: 100%;
      max-width: 392px;
      background: #FFFFFF;
      border: 1px solid #EAECF0;
      border-radius: 16px;
      padding: 32px 28px;
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.06);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 8px;
    }
    .logo {
      width: 36px;
      height: 36px;
      border-radius: 10px;
      background: #2563EB;
      color: #fff;
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    h1 { font-size: 18px; font-weight: 700; color: #1D2939; }
    .sub { font-size: 13px; color: #667085; margin-bottom: 24px; }
    .field { margin-bottom: 16px; }
    label { display: block; font-size: 13px; font-weight: 600; color: #344054; margin-bottom: 6px; }
    input {
      width: 100%;
      height: 40px;
      padding: 0 12px;
      border: 1px solid #D0D5DD;
      border-radius: 8px;
      font-size: 14px;
      color: #1D2939;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    input:focus { border-color: #2563EB; box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12); }
    button {
      width: 100%;
      height: 42px;
      margin-top: 6px;
      border: none;
      border-radius: 8px;
      background: #2563EB;
      color: #fff;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    button:hover { background: #1D4ED8; }
    button:disabled { opacity: 0.65; cursor: not-allowed; }
    .err {
      display: none;
      margin-bottom: 14px;
      padding: 9px 12px;
      border-radius: 8px;
      background: #FEF2F2;
      border: 1px solid #FECACA;
      color: #B91C1C;
      font-size: 13px;
    }
    .err.show { display: block; }
  </style>
</head>
<body>
  <form class="card" id="loginForm">
    <div class="brand">
      <span class="logo" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="6" width="16" height="12" rx="3"/><circle cx="9.5" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="14.5" cy="12" r="1.2" fill="currentColor" stroke="none"/><path d="M12 3v3"/></svg>
      </span>
      <h1>光谱云诊 · AI 客服控制台</h1>
    </div>
    <p class="sub">请输入管理员账号与密码以进入云端控制台</p>
    <div id="errBox" class="err"></div>
    <div class="field">
      <label for="username">账号</label>
      <input id="username" name="username" type="text" autocomplete="username" value="admin" required />
    </div>
    <div class="field">
      <label for="password">密码</label>
      <input id="password" name="password" type="password" autocomplete="current-password" placeholder="请输入控制台登录密码" required autofocus />
    </div>
    <button id="submitBtn" type="submit">登录控制台</button>
  </form>
  <script>
    const nextPath = ${JSON.stringify(safeNext)};
    const form = document.getElementById('loginForm');
    const errBox = document.getElementById('errBox');
    const btn = document.getElementById('submitBtn');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errBox.className = 'err';
      btn.disabled = true;
      btn.textContent = '登录中...';
      try {
        const res = await fetch('/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: document.getElementById('username').value.trim(),
            password: document.getElementById('password').value,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          errBox.textContent = data.error || '账号或密码错误，请重试';
          errBox.className = 'err show';
          return;
        }
        window.location.href = nextPath;
      } catch (err) {
        errBox.textContent = '网络请求失败，请稍后重试';
        errBox.className = 'err show';
      } finally {
        btn.disabled = false;
        btn.textContent = '登录控制台';
      }
    });
  </script>
</body>
</html>`;
}

export async function startConsoleServer(
  runtime: RpaRuntimeController,
  port: number,
  host: string,
  debugHooks?: {
    inspectSidebarDom?: () => Promise<unknown>;
    transferSession?: (
      sessionId: string,
    ) => Promise<{ ok: boolean; alreadyGone?: boolean; message?: string; error?: string } | void>;
    closeSession?: (
      sessionId: string,
    ) => Promise<{ ok: boolean; alreadyGone?: boolean; message?: string; error?: string }>;
    sendDraft?: (
      sessionId: string,
      text?: string,
      createdAt?: number,
    ) => Promise<{ ok: boolean; sentText?: string; imageCount?: number; error?: string; warning?: string }>;
    setAgentOnline?: (
      online: boolean,
    ) => Promise<{ ok: boolean; statusText: string; needLogin?: boolean; captchaBlocked?: boolean }>;
    loginQiyu?: (input: {
      username?: string;
      password?: string;
      rememberInMemory?: boolean;
      autoOnline?: boolean;
    }) => Promise<{
      ok: boolean;
      status: string;
      detail: string;
      agentStatusText?: string;
      captchaBlocked?: boolean;
    }>;
    captureScreenshot?: () => Promise<{
      ok: boolean;
      dataUrl?: string;
      url?: string;
      isLoginPage?: boolean;
      hasCaptcha?: boolean;
      pageError?: string;
      error?: string;
    }>;
    getVncStatus?: () => Promise<VncStatus>;
    startVncSession?: () => Promise<{ ok: boolean; status: VncStatus; detail?: string; error?: string }>;
    stopVncSession?: () => Promise<{ ok: boolean; status: VncStatus; detail?: string; error?: string }>;
    logoutQiyuAgent?: () => Promise<{ ok: boolean; statusText: string }>;
    onAutoLoginChanged?: (enabled: boolean) => void;
    startLlmService?: () => Promise<{ ok: boolean; message: string }>;
    fetchImage?: (url: string) => Promise<{ body: Buffer; contentType: string } | null>;
  },
): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  const settings = runtime.getSettings();

  if (settings.console.authPassword) {
    app.addHook('onRequest', async (req, reply) => {
      const pathname = (req.url || '').split('?')[0];
      if (
        pathname === '/health' ||
        pathname === '/health/ready' ||
        pathname === '/login' ||
        pathname === '/api/auth/login' ||
        pathname === '/api/auth/logout' ||
        pathname === '/api/auth/status'
      ) {
        return;
      }
      const authedByCookie = verifySessionCookie(
        req.headers.cookie,
        settings.console.authUsername,
        settings.console.authPassword,
      );
      const authedByBasic = verifyBasicAuth(
        req.headers.authorization,
        settings.console.authUsername,
        settings.console.authPassword,
      );
      if (!authedByCookie && !authedByBasic) {
        const wantsHtml =
          req.method === 'GET' &&
          !pathname.startsWith('/api/') &&
          String(req.headers.accept ?? '').includes('text/html');
        if (wantsHtml) {
          const nextTarget = encodeURIComponent(req.url || '/console');
          return reply.redirect(`/login?next=${nextTarget}`);
        }
        return reply
          .code(401)
          .header('WWW-Authenticate', 'Basic realm="Guangpu AI Console", charset="UTF-8"')
          .send({ error: '需要登录验证才能访问控制台' });
      }
    });
  }

  app.get<{ Querystring: { next?: string } }>('/login', async (req, reply) => {
    if (!settings.console.authPassword) {
      return reply.redirect('/console');
    }
    const nextPath = typeof req.query?.next === 'string' ? req.query.next : '/console';
    return reply
      .header('Cache-Control', 'no-store')
      .type('text/html; charset=utf-8')
      .send(renderLoginPage(nextPath));
  });

  app.get('/api/auth/status', async (req) => {
    const authEnabled = Boolean(settings.console.authPassword);
    const authenticated = !authEnabled
      ? true
      : verifySessionCookie(
          req.headers.cookie,
          settings.console.authUsername,
          settings.console.authPassword,
        ) ||
        verifyBasicAuth(
          req.headers.authorization,
          settings.console.authUsername,
          settings.console.authPassword,
        );
    return {
      authEnabled,
      authenticated,
      username: settings.console.authUsername || 'admin',
    };
  });

  // 登录失败限流（同一 IP 5 分钟内连续失败 10 次锁定 5 分钟，防公网暴力破解）
  const loginFailures = new Map<string, { count: number; resetAt: number }>();

  app.post<{ Body: { username?: string; password?: string } }>(
    '/api/auth/login',
    async (req, reply) => {
      if (!settings.console.authPassword) {
        return { ok: true };
      }
      const ip = req.ip || 'unknown';
      const now = Date.now();
      const rec = loginFailures.get(ip);
      if (rec && rec.resetAt > now && rec.count >= 10) {
        return reply.code(429).send({ ok: false, error: '尝试次数过多，请 5 分钟后再试' });
      }
      if (rec && rec.resetAt <= now) {
        loginFailures.delete(ip);
      }

      const user = String(req.body?.username ?? '').trim();
      const pass = String(req.body?.password ?? '');
      if (
        !timingSafeEqualStr(user, settings.console.authUsername) ||
        !timingSafeEqualStr(pass, settings.console.authPassword)
      ) {
        const prev = loginFailures.get(ip);
        loginFailures.set(ip, {
          count: (prev && prev.resetAt > now ? prev.count : 0) + 1,
          resetAt: prev && prev.resetAt > now ? prev.resetAt : now + 5 * 60_000,
        });
        return reply.code(401).send({ ok: false, error: '账号或密码不正确' });
      }
      loginFailures.delete(ip);
      const token = createSessionCookieToken(
        settings.console.authUsername,
        settings.console.authPassword,
      );
      reply.header(
        'Set-Cookie',
        `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SEC}`,
      );
      return { ok: true };
    },
  );

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.header(
      'Set-Cookie',
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
    return { ok: true };
  });

  app.get('/health', async () => runtime.getHealthReport());

  app.get('/health/ready', async (_req, reply) => {
    const report = runtime.getHealthReport();
    return reply.code(report.ready ? 200 : 503).send(report);
  });

  app.post('/api/alerts/test', async () => {
    const res = await runtime.sendTestAlert();
    return { ok: res.sent, ...res };
  });

  app.register(qualityRoutes, { runtime, startDesk: settings.console.enableCaseDesk });
  app.get('/', async (_req, reply) => reply.redirect('/console'));
  app.get('/console', async (_req, reply) => {
    const html = await fs.readFile(path.resolve(process.cwd(), 'src/rpa/console.html'), 'utf8');
    return reply.header('Cache-Control', 'no-store').type('text/html; charset=utf-8').send(html);
  });

  app.get('/api/status', async () => runtime.getSnapshot());

  app.post('/api/logs/clear', async () => {
    runtime.clearLogs();
    return { ok: true };
  });

  // === 会话管理接口 ===
  app.get<{
    Querystring: { q?: string; status?: string; page?: string; pageSize?: string };
  }>('/api/sessions', async (req) => {
    const rawStatus = req.query?.status;
    const status =
      rawStatus === 'ai' ||
      rawStatus === 'human' ||
      rawStatus === 'transferred' ||
      rawStatus === 'resolved' ||
      rawStatus === 'active'
        ? rawStatus
        : 'all';
    return runtime.querySessions({
      q: req.query?.q,
      status,
      page: Number(req.query?.page) || 1,
      pageSize: Number(req.query?.pageSize) || 10,
    });
  });

  app.get<{ Params: { sessionId: string } }>('/api/sessions/:sessionId', async (req, reply) => {
    const detail = runtime.getSessionDetail(req.params.sessionId);
    if (!detail) return reply.code(404).send({ error: '未找到对应会话' });
    return runtime.sessionView(detail);
  });

  app.post<{ Body: { sessionIds?: string[]; takeover?: boolean } }>(
    '/api/sessions/batch-takeover',
    async (req, reply) => {
      const ids = Array.isArray(req.body?.sessionIds)
        ? req.body.sessionIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      if (!ids.length) return reply.code(400).send({ error: '请先选择至少一个会话' });
      const takeover = Boolean(req.body?.takeover);
      let transferred = 0;
      const errors: string[] = [];
      for (const sid of ids) {
        runtime.setSessionTakeover(sid, takeover, takeover ? '会话管理批量切为人工接管' : undefined);
        if (takeover && debugHooks?.transferSession) {
          const res = await debugHooks.transferSession(sid);
          if (res && res.ok) transferred += 1;
          else if (res && !res.ok && res.error) errors.push(`${sid}: ${res.error}`);
        }
      }
      return { ok: true, count: ids.length, takeover, transferred, errors };
    },
  );

  // === 知识库管理接口 ===
  app.get<{
    Querystring: { type?: string; file?: string; q?: string; page?: string; pageSize?: string };
  }>('/api/kb/items', async (req) => {
    const rawType = req.query?.type;
    const type =
      rawType === 'doc' || rawType === 'faq' || rawType === 'reviewed' || rawType === 'correction'
        ? rawType
        : 'all';
    return runtime.queryKnowledgeItems({
      type,
      file: req.query?.file,
      q: req.query?.q,
      page: Number(req.query?.page) || 1,
      pageSize: Number(req.query?.pageSize) || 12,
    });
  });

  app.get('/api/kb/files', async () => ({ files: await runtime.listKnowledgeFiles() }));

  app.post<{ Body: { filename?: string; contentBase64?: string } }>(
    '/api/kb/upload',
    { bodyLimit: 30 * 1024 * 1024 },
    async (req, reply) => {
      try {
        return await runtime.uploadKnowledgeFile({
          filename: req.body?.filename ?? '',
          contentBase64: req.body?.contentBase64 ?? '',
        });
      } catch (err) {
        return reply.code(400).send({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // === 机器人配置接口 ===
  app.get('/api/config', async () => runtime.getPublicConfig());

  app.post<{
    Body: {
      mode?: RpaRunMode;
      ai?: { model?: string; verifyModel?: string; systemPrompt?: string };
      vision?: { model?: string };
      kb?: {
        topK?: number;
        minScore?: number;
        directFaqThreshold?: number;
        strictMode?: boolean;
        maxReplyImages?: number;
      };
      rpa?: {
        sendHandoffMessage?: boolean;
        autoTransfer?: boolean;
        transferTarget?: string;
        autoLogin?: boolean;
      };
      session?: {
        debounceMs?: number;
        handoffReplyText?: string;
        fallbackReplyText?: string;
      };
      alerts?: {
        webhookUrl?: string;
      };
      featureFlags?: Partial<RuntimeFeatureFlags>;
      persistEnv?: boolean;
    };
  }>('/api/config', async (req, reply) => {
    try {
      return await runtime.updateRuntimeConfig(req.body ?? {});
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // === 实时故障公告板与功能开关接口 ===
  const parseIncidentExpiry = (expiresAt: unknown, durationMinutes: unknown): number | undefined => {
    if (expiresAt !== undefined && expiresAt !== null && expiresAt !== '') {
      if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0) {
        return expiresAt;
      }
      if (typeof expiresAt === 'string') {
        const asNum = Number(expiresAt);
        if (Number.isFinite(asNum) && asNum > 0) return asNum;
        const parsed = Date.parse(expiresAt);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
      return Number.NaN;
    }
    if (durationMinutes !== undefined && durationMinutes !== null && durationMinutes !== '') {
      const mins = Number(durationMinutes);
      if (Number.isFinite(mins) && mins > 0 && mins <= 60 * 24 * 30) {
        return Date.now() + Math.round(mins * 60_000);
      }
      return Number.NaN;
    }
    return undefined;
  };

  app.get<{ Querystring: { activeOnly?: string; includeExpired?: string } }>(
    '/api/incidents',
    async (req) => {
      const now = Date.now();
      const activeOnly = req.query?.activeOnly === 'true' || req.query?.includeExpired === 'false';
      const raw = activeOnly ? runtime.getActiveIncidents(now) : runtime.getAllIncidents();
      const incidents = raw.map((item) => ({
        ...item,
        expired: item.expiresAt <= now,
      }));
      return {
        ok: true,
        incidents,
        activeCount: runtime.getActiveIncidents(now).length,
        featureFlags: runtime.getFeatureFlags(),
      };
    },
  );

  app.post<{
    Body: {
      id?: string;
      title?: string;
      modules?: string[] | string;
      keywords?: string[] | string;
      customerGuidance?: string;
      expiresAt?: number | string;
      durationMinutes?: number;
    };
  }>('/api/incidents', async (req, reply) => {
    try {
      const body = req.body ?? {};
      const parsedExpiry = parseIncidentExpiry(body.expiresAt, body.durationMinutes);
      if (parsedExpiry !== undefined && !Number.isFinite(parsedExpiry)) {
        return reply.code(400).send({ ok: false, error: '公告过期时间格式不正确' });
      }
      const expiresAt = parsedExpiry ?? Date.now() + 2 * 60 * 60 * 1000;
      const incident = runtime.addIncident({
        id: body.id,
        title: body.title ?? '',
        modules: body.modules,
        keywords: body.keywords,
        customerGuidance: body.customerGuidance ?? '',
        expiresAt,
      });
      return {
        ok: true,
        incident,
        incidents: runtime.getAllIncidents(),
      };
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.put<{
    Params: { id: string };
    Body: {
      title?: string;
      modules?: string[] | string;
      keywords?: string[] | string;
      customerGuidance?: string;
      expiresAt?: number | string;
      durationMinutes?: number;
    };
  }>('/api/incidents/:id', async (req, reply) => {
    try {
      const body = req.body ?? {};
      const parsedExpiry = parseIncidentExpiry(body.expiresAt, body.durationMinutes);
      if (parsedExpiry !== undefined && !Number.isFinite(parsedExpiry)) {
        return reply.code(400).send({ ok: false, error: '公告过期时间格式不正确' });
      }
      const updated = runtime.updateIncident(req.params.id, {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.modules !== undefined ? { modules: body.modules } : {}),
        ...(body.keywords !== undefined ? { keywords: body.keywords } : {}),
        ...(body.customerGuidance !== undefined ? { customerGuidance: body.customerGuidance } : {}),
        ...(parsedExpiry !== undefined ? { expiresAt: parsedExpiry } : {}),
      });
      if (!updated) {
        return reply.code(404).send({ ok: false, error: '未找到对应的故障公告' });
      }
      return {
        ok: true,
        incident: updated,
        incidents: runtime.getAllIncidents(),
      };
    } catch (err) {
      return reply.code(400).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.delete<{ Params: { id: string } }>('/api/incidents/:id', async (req, reply) => {
    const removed = runtime.removeIncident(req.params.id);
    if (!removed) {
      return reply.code(404).send({ ok: false, error: '未找到对应的故障公告' });
    }
    return {
      ok: true,
      id: req.params.id,
      incidents: runtime.getAllIncidents(),
    };
  });

  app.get('/api/feature-flags', async () => ({
    ok: true,
    featureFlags: runtime.getFeatureFlags(),
  }));

  const handleFeatureFlagsUpdate = async (
    req: { body?: Partial<RuntimeFeatureFlags> },
    reply: { code: (status: number) => { send: (payload: unknown) => unknown } },
  ) => {
    const body = req.body ?? {};
    const patch: Partial<RuntimeFeatureFlags> = {};
    if (body.enableIncidentNotice !== undefined) {
      if (typeof body.enableIncidentNotice !== 'boolean') {
        return reply.code(400).send({ ok: false, error: 'enableIncidentNotice 必须为布尔值' });
      }
      patch.enableIncidentNotice = body.enableIncidentNotice;
    }
    if (body.enableFrustrationAutoHandoff !== undefined) {
      if (typeof body.enableFrustrationAutoHandoff !== 'boolean') {
        return reply.code(400).send({ ok: false, error: 'enableFrustrationAutoHandoff 必须为布尔值' });
      }
      patch.enableFrustrationAutoHandoff = body.enableFrustrationAutoHandoff;
    }
    if (body.enableVideoSceneExtract !== undefined) {
      if (typeof body.enableVideoSceneExtract !== 'boolean') {
        return reply.code(400).send({ ok: false, error: 'enableVideoSceneExtract 必须为布尔值' });
      }
      patch.enableVideoSceneExtract = body.enableVideoSceneExtract;
    }
    if (body.videoSceneScanEnabled !== undefined) {
      if (typeof body.videoSceneScanEnabled !== 'boolean') {
        return reply.code(400).send({ ok: false, error: 'videoSceneScanEnabled 必须为布尔值' });
      }
      patch.videoSceneScanEnabled = body.videoSceneScanEnabled;
    }
    if (body.visionDynamicChecklist !== undefined) {
      if (typeof body.visionDynamicChecklist !== 'boolean') {
        return reply.code(400).send({ ok: false, error: 'visionDynamicChecklist 必须为布尔值' });
      }
      patch.visionDynamicChecklist = body.visionDynamicChecklist;
    }
    if (body.taskProgressLlmFallback !== undefined) {
      if (typeof body.taskProgressLlmFallback !== 'boolean') {
        return reply.code(400).send({ ok: false, error: 'taskProgressLlmFallback 必须为布尔值' });
      }
      patch.taskProgressLlmFallback = body.taskProgressLlmFallback;
    }
    const featureFlags = runtime.updateFeatureFlags(patch);
    return { ok: true, featureFlags };
  };

  app.post<{ Body: Partial<RuntimeFeatureFlags> }>('/api/feature-flags', handleFeatureFlagsUpdate);
  app.put<{ Body: Partial<RuntimeFeatureFlags> }>('/api/feature-flags', handleFeatureFlagsUpdate);

  // === 原有运行时控制接口（保持完全兼容） ===
  app.post('/api/llm/start', async (_req, reply) => {
    if (!debugHooks?.startLlmService) {
      return reply.code(503).send({ ok: false, message: 'RPA 未就绪' });
    }
    return debugHooks.startLlmService();
  });

  app.post<{ Body: { online: boolean } }>('/api/agent/online', async (req, reply) => {
    if (!debugHooks?.setAgentOnline) {
      return reply.code(503).send({ ok: false, statusText: 'RPA 未就绪' });
    }
    return debugHooks.setAgentOnline(Boolean(req.body?.online));
  });

  app.post<{
    Body: {
      username?: string;
      password?: string;
      rememberInMemory?: boolean;
      autoOnline?: boolean;
    };
  }>('/api/agent/login', async (req, reply) => {
    if (!debugHooks?.loginQiyu) {
      return reply.code(503).send({ ok: false, status: 'error', detail: 'RPA 未就绪' });
    }
    return debugHooks.loginQiyu({
      username: typeof req.body?.username === 'string' ? req.body.username : undefined,
      password: typeof req.body?.password === 'string' ? req.body.password : undefined,
      rememberInMemory: Boolean(req.body?.rememberInMemory),
      autoOnline: req.body?.autoOnline !== false,
    });
  });

  app.get('/api/agent/screenshot', async (_req, reply) => {
    if (!debugHooks?.captureScreenshot) {
      return reply.code(503).send({ ok: false, error: 'RPA 未就绪' });
    }
    return debugHooks.captureScreenshot();
  });

  app.get('/api/agent/vnc/status', async (_req, reply) => {
    if (!debugHooks?.getVncStatus) {
      return reply.code(503).send({ ok: false, error: 'RPA 未就绪' });
    }
    const status = await debugHooks.getVncStatus();
    return { ok: true, status };
  });

  app.post('/api/agent/vnc/start', async (_req, reply) => {
    if (!debugHooks?.startVncSession) {
      return reply.code(503).send({ ok: false, error: 'RPA 未就绪' });
    }
    return debugHooks.startVncSession();
  });

  app.post('/api/agent/vnc/stop', async (_req, reply) => {
    if (!debugHooks?.stopVncSession) {
      return reply.code(503).send({ ok: false, error: 'RPA 未就绪' });
    }
    return debugHooks.stopVncSession();
  });

  // 已鉴权 noVNC 安全通道：将 /vnc/* 静态资源代理到本机内部 websockify（不暴露 6080 到公网）
  app.get('/vnc', async (_req, reply) => {
    return reply.redirect('/vnc/vnc.html?path=vnc/websockify&autoconnect=true&resize=scale');
  });

  app.get<{ Params: { '*': string } }>('/vnc/*', async (req, reply) => {
    if (!debugHooks?.getVncStatus) {
      return reply.code(503).type('text/plain; charset=utf-8').send('noVNC 服务未就绪');
    }
    const status = await debugHooks.getVncStatus();
    if (!status.active) {
      return reply
        .code(503)
        .type('text/plain; charset=utf-8')
        .send('noVNC 远程验证画布尚未启动，请先在控制台点击「启动远程验证画布」');
    }

    const rawWildcard = req.params['*'] || 'vnc.html';
    if (rawWildcard.includes('..') || rawWildcard.includes('\0')) {
      return reply.code(400).send({ error: 'invalid path' });
    }
    const queryIdx = (req.url || '').indexOf('?');
    const querySuffix = queryIdx >= 0 ? req.url.slice(queryIdx) : '';
    const upstreamPath = `/${rawWildcard.replace(/^\/+/, '')}${querySuffix}`;

    const proxied = await new Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
    }>((resolve, reject) => {
      const upstreamReq = http.request(
        {
          host: '127.0.0.1',
          port: status.port,
          path: upstreamPath,
          method: 'GET',
          agent: false,
          headers: {
            accept: req.headers.accept ?? '*/*',
            'accept-encoding': 'identity',
            connection: 'close',
          },
          timeout: 8000,
        },
        (upstreamRes) => {
          const chunks: Buffer[] = [];
          upstreamRes.on('data', (chunk: Buffer | string) => {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          });
          upstreamRes.on('end', () => {
            resolve({
              statusCode: upstreamRes.statusCode ?? 502,
              headers: upstreamRes.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('upstream timeout'));
      });
      upstreamReq.on('error', reject);
      upstreamReq.end();
    }).catch(() => null);

    if (!proxied) {
      return reply.code(502).type('text/plain; charset=utf-8').send('无法连接内部 noVNC 服务');
    }
    const ct = proxied.headers['content-type'];
    if (ct) reply.header('Content-Type', ct);
    reply.header('Cache-Control', 'no-store');
    return reply.code(proxied.statusCode).send(proxied.body);
  });

  // 已鉴权 noVNC WebSocket 隧道：复用控制台 3000 端口与登录态校验，安全转发 /vnc/websockify -> 127.0.0.1:6080/websockify
  app.server.on('upgrade', (req, socket, head) => {
    const rawUrl = req.url || '';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    if (pathname !== '/vnc/websockify' && pathname !== '/vnc/websockify/') {
      return;
    }

    const rejectSocket = (code: number, text: string) => {
      try {
        socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      } catch {
        // ignore
      }
      socket.destroy();
    };

    if (settings.console.authPassword) {
      const okCookie = verifySessionCookie(
        req.headers.cookie,
        settings.console.authUsername,
        settings.console.authPassword,
      );
      const okBasic = verifyBasicAuth(
        req.headers.authorization,
        settings.console.authUsername,
        settings.console.authPassword,
      );
      if (!okCookie && !okBasic) {
        rejectSocket(401, 'Unauthorized');
        return;
      }
    } else if (!settings.console.allowRemote) {
      const addr = req.socket.remoteAddress || '';
      const isLocal = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
      if (!isLocal) {
        rejectSocket(403, 'Forbidden');
        return;
      }
    }

    if (!debugHooks?.getVncStatus) {
      rejectSocket(503, 'Service Unavailable');
      return;
    }

    void debugHooks
      .getVncStatus()
      .then((status) => {
        if (!status.active) {
          rejectSocket(503, 'Service Unavailable');
          return;
        }
        const upstream = net.connect(status.port, '127.0.0.1');
        upstream.on('connect', () => {
          const query = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
          const headerLines: string[] = [`GET /websockify${query} HTTP/1.1`, `Host: 127.0.0.1:${status.port}`];
          for (const [k, v] of Object.entries(req.headers)) {
            if (!v) continue;
            const lk = k.toLowerCase();
            // 不向内部 websockify 透传控制台认证 Cookie / Authorization
            if (lk === 'host' || lk === 'cookie' || lk === 'authorization') continue;
            if (Array.isArray(v)) {
              for (const item of v) headerLines.push(`${k}: ${item}`);
            } else {
              headerLines.push(`${k}: ${v}`);
            }
          }
          headerLines.push('', '');
          upstream.write(headerLines.join('\r\n'));
          if (head && head.length > 0) {
            upstream.write(head);
          }
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        const cleanup = () => {
          if (!socket.destroyed) socket.destroy();
          if (!upstream.destroyed) upstream.destroy();
        };
        upstream.on('error', () => {
          rejectSocket(502, 'Bad Gateway');
          cleanup();
        });
        socket.on('error', cleanup);
        upstream.on('close', cleanup);
        socket.on('close', cleanup);
      })
      .catch(() => {
        rejectSocket(502, 'Bad Gateway');
      });
  });

  app.post<{ Body: { enabled?: boolean } }>('/api/agent/auto-login', async (req) => {
    const enabled = Boolean(req.body?.enabled);
    runtime.setAutoLogin(enabled);
    debugHooks?.onAutoLoginChanged?.(enabled);
    return { ok: true, autoLogin: enabled };
  });

  app.post('/api/agent/logout', async () => {
    if (!debugHooks?.logoutQiyuAgent) {
      runtime.setAutoLogin(false);
      runtime.setDesiredAgentOnline(false);
      if (runtime.getMode() !== 'paused') runtime.setMode('paused');
      runtime.updateAgentStatus('offline', '已退出七鱼(自动登录已关)');
      return { ok: true, statusText: '已关闭自动登录并暂停监听' };
    }
    return debugHooks.logoutQiyuAgent();
  });

  app.post<{ Body: { mode: RpaRunMode } }>('/api/mode', async (req, reply) => {
    const mode = req.body?.mode;
    if (mode !== 'auto' && mode !== 'dry_run' && mode !== 'paused') {
      return reply.code(400).send({ error: 'invalid mode' });
    }
    runtime.setMode(mode);
    return { ok: true, mode };
  });

  app.post<{ Body: { sessionId: string; text?: string; createdAt?: number } }>(
    '/api/session/send-draft',
    async (req, reply) => {
      const sessionId = (req.body?.sessionId ?? '').trim();
      if (!sessionId) return reply.code(400).send({ ok: false, error: 'sessionId required' });
      if (!debugHooks?.sendDraft) {
        return reply.code(503).send({ ok: false, error: 'RPA 工作台未就绪，无法发送草稿' });
      }
      if (req.body.text!==undefined && typeof req.body.text!=='string') {
        return reply.code(400).send({ok:false,error:'请检查草稿文字'});
      }
      const result = await debugHooks.sendDraft(sessionId, req.body?.text, req.body?.createdAt);
      if (!result.ok) {
        const draft=runtime.getSessionDetail(sessionId)?.pendingDraft;
        const error=result.error || '草稿发送失败，请核对七鱼工作台';
        if(draft && draft.createdAt===req.body.createdAt)draft.sendError=error;
        runtime.addLog('warn','[人工确认发送] '+error,sessionId);
        return reply.code(400).send(result);
      }
      if(result.warning)runtime.addLog('warn','[人工确认发送] '+result.warning,sessionId);
      return result;
    },
  );

  app.post<{ Body: { sessionId: string } }>('/api/session/discard-draft', async (req, reply) => {
    const sessionId = (req.body?.sessionId ?? '').trim();
    if (!sessionId) return reply.code(400).send({ ok: false, error: 'sessionId required' });
    const cleared = runtime.clearPendingDraft(sessionId);
    if (cleared) {
      runtime.addLog('info', `控制台已丢弃会话 [${sessionId}] 的待确认草稿`, sessionId);
    }
    return { ok: true, cleared };
  });

  app.post<{ Body: { sessionId: string } }>('/api/session/transfer', async (req, reply) => {
    const sessionId = (req.body?.sessionId ?? '').trim();
    if (!sessionId) return reply.code(400).send({ ok: false, error: 'sessionId required' });
    if (!debugHooks?.transferSession) {
      return reply.code(503).send({ ok: false, error: 'RPA 工作台未就绪，无法执行转接' });
    }
    const res = await debugHooks.transferSession(sessionId);
    if (!res) return reply.code(502).send({ok:false,error:'未收到七鱼转接结果，请核实会话状态'});
    if (!res.ok) {
      return reply.code(400).send(res);
    }
    return { ok: true, alreadyGone: Boolean(res?.alreadyGone), message: res?.message };
  });

  app.post<{ Body: { sessionId: string; takeover: boolean } }>(
    '/api/session/takeover',
    async (req, reply) => {
      const { sessionId, takeover } = req.body ?? {};
      if (!sessionId) return reply.code(400).send({ error: 'sessionId required' });
      runtime.setSessionTakeover(
        sessionId,
        Boolean(takeover),
        takeover ? '控制台手动切为人工接管' : undefined,
      );
      let transferResult: { ok: boolean; error?: string } | undefined;
      if (takeover && debugHooks?.transferSession) {
        const res = await debugHooks.transferSession(sessionId);
        if (res) transferResult = res;
      }
      return { ok: true, transferResult };
    },
  );

  app.post<{ Body: { sessionId?: string; sessionIds?: string[]; reason?: string } }>(
    '/api/session/resolve',
    async (req, reply) => {
      const ids = Array.isArray(req.body?.sessionIds)
        ? req.body.sessionIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : req.body?.sessionId
          ? [req.body.sessionId]
          : [];
      if (ids.length === 0) return reply.code(400).send({ error: 'sessionId required' });
      const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim()
        : '控制台手动标记已处理';
      let count = 0;
      for (const sid of ids) {
        if (runtime.markSessionResolved(sid, reason)) count += 1;
      }
      return { ok: true, count };
    },
  );

  app.post<{ Body: { sessionId?: string } }>(
    '/api/session/close',
    async (req, reply) => {
      const sessionId = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : '';
      if (!sessionId) return reply.code(400).send({ error: 'sessionId required' });
      if (debugHooks?.closeSession) {
        const res = await debugHooks.closeSession(sessionId);
        if (!res.ok) {
          return reply.code(400).send({ ok: false, error: res.error || '结束会话失败' });
        }
        return { ok: true, alreadyGone: Boolean(res.alreadyGone), message: res.message || '已结束会话并归档' };
      }
      runtime.markSessionResolved(sessionId, '控制台已手动结束会话');
      return { ok: true, message: '已结束会话并归档' };
    },
  );

  app.get<{
    Querystring: { q?: string; adopted?: string; page?: string; pageSize?: string };
  }>('/api/transfers', async (req) => {
    const rawAdopted = req.query?.adopted;
    const adopted =
      rawAdopted === 'pending' || rawAdopted === 'done' ? rawAdopted : 'all';
    return runtime.queryTransferRecords({
      q: req.query?.q,
      adopted,
      page: Number(req.query?.page || 1),
      pageSize: Number(req.query?.pageSize || 20),
    });
  });

  app.post('/api/kb/reload', async () => runtime.reloadKnowledgeBase());

  app.post<{ Body: { module?: string; question?: string; answer?: string; keywords?: string; sessionId?: string } }>(
    '/api/kb/add',
    async (req, reply) => {
      try {
        const body = req.body ?? {};
        const result = await runtime.addManualKnowledgeEntry({
          module: body.module ?? '其他',
          question: body.question ?? '',
          answer: body.answer ?? '',
          keywords: body.keywords,
        });
        if (typeof body.sessionId === 'string' && body.sessionId.trim()) {
          runtime.markSessionAdoptedToKb(body.sessionId.trim());
        }
        return result;
      } catch (err) {
        return reply.code(400).send({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.post<{ Body: { query: string } }>('/api/kb/test', async (req) => {
    const query = req.body?.query ?? '';
    return { hits: await runtime.testKnowledgeQuery(query) };
  });

  app.get<{ Querystring: { url?: string } }>('/api/img', async (req, reply) => {
    const url = req.query?.url;
    if (!url || !debugHooks?.fetchImage) {
      return reply.code(404).send('not found');
    }
    const img = await debugHooks.fetchImage(url);
    if (!img) {
      return reply.code(404).send('image unavailable');
    }
    return reply
      .header('Cache-Control', 'private, max-age=300')
      .type(img.contentType)
      .send(img.body);
  });

  app.get('/api/debug/sidebar', async () => {
    if (!debugHooks?.inspectSidebarDom) return { error: 'unavailable' };
    return debugHooks.inspectSidebarDom();
  });

  await app.listen({ port, host });
  return app;
}

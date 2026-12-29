import {createHash} from 'node:crypto';
import {AlertNotifier} from '../rpa/alertNotifier.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config/env.js';
import { SessionMessageDebouncer } from '../ai/debounce.js';
import type { ReplyGenerator } from '../ai/llm.js';
import { ReplyOrchestrator } from '../ai/orchestrator.js';
import type { ReadOnlyLookupTool } from '../ai/readOnlyTools.js';
import type { KnowledgeBaseRetriever } from '../kb/retriever.js';
import type { QiyuOpenApiClient } from './client.js';
import {
  decryptQiyuEchostr,
  verifyWebhookBodyChecksum,
  verifyWebhookUrlSignature,
} from './crypto.js';
import type { QiyuWebhookPayload, QiyuWebhookQuery } from './types.js';
import type { SessionStore } from '../store/memoryStore.js';

export interface WebhookDeps {
  config: AppConfig;
  qiyuClient: QiyuOpenApiClient;
  replyGenerator: ReplyGenerator;
  store: SessionStore;
  kbRetriever?: KnowledgeBaseRetriever;
  lookupTools?: ReadOnlyLookupTool[];
}

interface ParsedWebhookEvent {
  kind: 'visitor_text' | 'staff_message' | 'session_end' | 'ignore';
  sessionId?: string;
  uid?: string;
  staffId?: string;
  msgId?: string;
  text?: string;
}

/**
 * 严格按七鱼「实时消息推送对接」文档解析推送事件：
 * - eventType=CLIENT_MESSAGE 且 from_user=1：访客消息
 * - eventType=STAFF_MESSAGE 且 from_user=0：坐席消息
 * - eventType=CLIENT_MARK_READ：已读事件（忽略）
 * - status=2：已撤回消息（忽略）
 */
function parseQiyuWebhookEvent(
  query: QiyuWebhookQuery,
  body: QiyuWebhookPayload,
): ParsedWebhookEvent {
  const eventType = String(query.eventType ?? body.eventType ?? '').toUpperCase();
  const sessionIdRaw = body.session_id ?? body.sessionId;
  const sessionId =
    sessionIdRaw !== undefined && sessionIdRaw !== null ? String(sessionIdRaw) : undefined;
  const staffIdRaw = body.staff_id ?? body.staffId;
  const staffId =
    staffIdRaw !== undefined && staffIdRaw !== null ? String(staffIdRaw) : undefined;

  // 优先使用 foreign_id（企业外部访客账号），若为空则回退到 user_id / uid
  const uidRaw = body.foreign_id || body.uid || body.user_id;
  const uid = uidRaw !== undefined && uidRaw !== null && String(uidRaw).trim() !== ''
    ? String(uidRaw)
    : undefined;

  if (eventType === 'CLIENT_MARK_READ') {
    return { kind: 'ignore', sessionId, uid, staffId };
  }

  if (eventType.includes('SESSION_END') || eventType.includes('CLOSE')) {
    return { kind: 'session_end', sessionId, staffId };
  }

  // 忽略已撤回的消息（status=2）
  if (body.status === 2) {
    return { kind: 'ignore', sessionId, uid, staffId };
  }

  // 坐席消息（STAFF_MESSAGE 或 from_user=0）：防止 AI 死循环，同时检测人工接管
  if (eventType === 'STAFF_MESSAGE' || body.from_user === 0) {
    return { kind: 'staff_message', sessionId, uid, staffId };
  }

  // 访客消息（CLIENT_MESSAGE 或 from_user=1）
  const isVisitorMessage = eventType === 'CLIENT_MESSAGE' || body.from_user === 1;
  if (!isVisitorMessage) {
    return { kind: 'ignore', sessionId, uid, staffId };
  }

  const rawContent = body.content ?? body.message;
  const text = typeof rawContent === 'string' ? rawContent.trim() : '';
  const msgtype = String(body.msgtype ?? body.msgType ?? 'TEXT').toUpperCase();
  const isTextMsg = msgtype === 'TEXT' || msgtype === '1';

  if (!sessionId || !uid || !isTextMsg || !text) {
    return { kind: 'ignore', sessionId, uid, staffId };
  }

  const msgIdRaw = body.msgidclient ?? body.msgId ?? body.id;
  const msgId =
    msgIdRaw !== undefined
      ? String(msgIdRaw)
      : `${sessionId}:${body.createtime ?? Date.now()}:${text}`;

  return {
    kind: 'visitor_text',
    sessionId,
    uid,
    staffId,
    msgId,
    text,
  };
}

export function registerQiyuWebhook(app: FastifyInstance, deps: WebhookDeps): SessionMessageDebouncer {
  const { config, qiyuClient, replyGenerator, store, kbRetriever, lookupTools } = deps;
  const notifier = new AlertNotifier(()=>config.console?.alertWebhookUrl ?? '',()=>config.console?.alertCooldownMs ?? 600000);
  const orchestrator = new ReplyOrchestrator({
    config,
    store,
    replyGenerator,
    kbRetriever,
    lookupTools,
  });

  // 保留原始 JSON 字符串，确保 checksum 计算时的 MD5(rawBody) 与七鱼侧完全一致
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (request, rawBody: string, done) => {
      (request as FastifyRequest & { rawBody?: string }).rawBody = rawBody;
      if (!rawBody) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(rawBody));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  const debouncer = new SessionMessageDebouncer(config.session.debounceMs, async (batch) => {
    const { sessionId, uid, combinedText } = batch;
    if (store.isHumanTakeover(sessionId)) return;
    if (batch.mixedSpeakers) {
      store.setHumanTakeover(sessionId,true);
      const reason = '群聊多位客户待跟进';
      app.log.warn({sessionId},reason);
      void notifier.notifyHandoffTicket({sessionId,reason,category:reason,customerQuery:''});
      return;
    }
    const speaker = createHash('sha256').update(uid).digest('hex').slice(0,24);
    const decision = await orchestrator.decide({
      sessionId,
      uid,
      userText: combinedText,
      speaker,
      deferState: true,
    });

    if (decision.action === 'silent') {
      if (decision.resolved && decision.feedbackKind!=='thanks') store.clearTask(sessionId);
      app.log.info({ sessionId, reason: decision.reason }, '跳过 AI 回复');
      return;
    }

    if (decision.action === 'handoff') {
      if (store.isHumanTakeover(sessionId)) return;
      store.setHumanTakeover(sessionId, true);
      app.log.info({ sessionId }, '已标记待人工接手');
      void notifier.notifyHandoffTicket({sessionId,customerQuery:combinedText,reason:decision.reason,...decision.handoffTicket})
        .then(sent=>{ if(!sent) app.log.warn({sessionId},'交接通知未送达或已去重，请在七鱼核对'); });
      if (decision.silentHandoff || !decision.replyText.trim()) return;
      try {
        await qiyuClient.sendStaffMessage({
          uid,
          sessionId: Number.isNaN(Number(sessionId)) ? sessionId : Number(sessionId),
          msgType: 'text',
          content: decision.replyText,
        });
      } catch {
        app.log.error({ sessionId }, '发送转人工安抚语失败');
      }
      return;
    }

    if (store.isHumanTakeover(sessionId)) {
      app.log.info({ sessionId }, 'AI 推理期间已被人工接管，取消发送');
      return;
    }

    try {
      await qiyuClient.sendStaffMessage({
        uid,
        sessionId: Number.isNaN(Number(sessionId)) ? sessionId : Number(sessionId),
        msgType: 'text',
        content: decision.replyText,
      });

      if (store.isHumanTakeover(sessionId)) return;
      orchestrator.recordExchange(sessionId, combinedText, decision.replyText, undefined, false, undefined, {
        speaker,
        workflowIds: decision.workflowIds,
        askedSlot: decision.askedSlot,
        progressPatch: decision.progressPatch,
        clarification:decision.source==='clarify',
        pendingTopics:decision.pendingTopics,
        collectHandoffId:decision.collectHandoffId,
      });
      app.log.info(
        { sessionId, source: decision.source, replyLength: decision.replyText.length },
        'AI 已通过七鱼坐席发送回复',
      );
    } catch {
      app.log.error({ sessionId }, '调用七鱼客服发送消息接口失败');
    }
  });

  app.post(
    '/qiyu/webhook',
    async (
      request: FastifyRequest<{ Querystring: QiyuWebhookQuery; Body: QiyuWebhookPayload }>,
      reply: FastifyReply,
    ) => {
      const query = request.query ?? {};
      const body = (request.body ?? {}) as QiyuWebhookPayload;
      const rawBody = (request as FastifyRequest & { rawBody?: string }).rawBody ?? JSON.stringify(body);

      if (config.qiyu.debugWebhook) {
        app.log.info({ payloadLength:rawBody.length }, '收到七鱼 Webhook 回调');
      }

      // 场景 A：七鱼后台点击「保存」时的 URL 验证（带 echostr & nonce）
      if (query.echostr) {
        const echostrDecoded = query.echostr.includes('%')
          ? decodeURIComponent(query.echostr)
          : query.echostr;
        const appkey = query.appkey ?? query.appKey ?? config.qiyu.appKey;

        if (!config.qiyu.skipWebhookVerify && query.time && query.nonce && query.checksum) {
          const ok =
            verifyWebhookUrlSignature({
              tokenOrAppKey: appkey,
              time: query.time,
              nonce: query.nonce,
              echostr: echostrDecoded,
              checksum: query.checksum,
            }) ||
            verifyWebhookUrlSignature({
              tokenOrAppKey: config.qiyu.appSecret,
              time: query.time,
              nonce: query.nonce,
              echostr: echostrDecoded,
              checksum: query.checksum,
            });

          if (!ok) {
            app.log.warn('七鱼 URL 验证签名校验失败');
            return reply.code(403).type('text/plain; charset=utf-8').send('error');
          }
        }

        try {
          const plaintext = decryptQiyuEchostr(echostrDecoded, config.qiyu.msgSecret);
          // 官方要求：1秒内直接返回明文（不能加引号、不能带 BOM、不能带换行、不能带 code）
          return reply.code(200).type('text/plain; charset=utf-8').send(plaintext);
        } catch (err) {
          app.log.error({ err }, '解密七鱼 echostr 失败，请核对 QIYU_APP_SECRET / QIYU_MSG_SECRET');
          return reply.code(500).type('text/plain; charset=utf-8').send('error');
        }
      }

      // 场景 B：正式事件推送签名校验
      if (!config.qiyu.skipWebhookVerify && query.time && query.checksum && config.qiyu.appSecret) {
        const alg: 0 | 1 =
          query.checksumAlgorithm === '1'
            ? 1
            : query.checksumAlgorithm === '0'
              ? 0
              : config.qiyu.checksumAlgorithm;
        const ok = verifyWebhookBodyChecksum(
          config.qiyu.appSecret,
          rawBody,
          query.time,
          query.checksum,
          alg,
        );
        if (!ok) {
          app.log.warn('七鱼消息推送 checksum 校验未通过');
          return reply.code(403).send({ code: 403, message: 'invalid checksum' });
        }
      }

      // 解析事件并异步处理，立即返回 200
      const parsed = parseQiyuWebhookEvent(query, body);

      if (parsed.kind === 'session_end' && parsed.sessionId) {
        debouncer.cancel(parsed.sessionId);
        store.clearSession(parsed.sessionId);
        return reply.code(200).send({ code: 200 });
      }

      if (parsed.kind === 'staff_message' && parsed.sessionId) {
        // 检测到其他人工坐席在当前会话发言，立即标记人工接管并静默 AI
        if (config.qiyu.aiStaffId && parsed.staffId && parsed.staffId !== config.qiyu.aiStaffId) {
          debouncer.cancel(parsed.sessionId);
          store.setHumanTakeover(parsed.sessionId, true);
          app.log.info(
            { sessionId: parsed.sessionId, staffId: parsed.staffId },
            '检测到人工坐席介入，AI 自动静默',
          );
        }
        return reply.code(200).send({ code: 200 });
      }

      if (parsed.kind === 'visitor_text' && parsed.sessionId && parsed.uid && parsed.text && parsed.msgId) {
        if (config.qiyu.aiStaffId && parsed.staffId && parsed.staffId !== config.qiyu.aiStaffId) {
          return reply.code(200).send({ code: 200 });
        }

        // 官方 msgidclient 幂等去重
        if (!store.markMessageIfNew(parsed.msgId)) {
          app.log.debug({ msgId: parsed.msgId }, '忽略重复消息推送');
          return reply.code(200).send({ code: 200 });
        }

        debouncer.enqueue({
          uid: parsed.uid,
          sessionId: parsed.sessionId,
          text: parsed.text,
        });
      }

      return reply.code(200).send({ code: 200 });
    },
  );

  return debouncer;
}

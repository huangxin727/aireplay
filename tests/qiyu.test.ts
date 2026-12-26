import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import Fastify from 'fastify';
import { SessionMessageDebouncer } from '../src/ai/debounce.js';
import { evaluateMessageGuard } from '../src/ai/guard.js';
import type { ReplyGenerator } from '../src/ai/llm.js';
import type { AppConfig } from '../src/config/env.js';
import type { QiyuOpenApiClient } from '../src/qiyu/client.js';
import {
  computeOpenApiChecksum,
  decryptQiyuEchostr,
  encryptQiyuEchostrForTest,
} from '../src/qiyu/crypto.js';
import type { StaffSendMessageRequest } from '../src/qiyu/types.js';
import { registerQiyuWebhook } from '../src/qiyu/webhook.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';

test('computeOpenApiChecksum generates deterministic SHA1 and SHA-256 hex', () => {
  const body = JSON.stringify({ uid: 'u1', sessionId: 1001, msgType: 'text', content: 'hi' });
  const sha1 = computeOpenApiChecksum('secret123', body, 1700000000, 0);
  const sha256 = computeOpenApiChecksum('secret123', body, 1700000000, 1);

  assert.equal(sha1.length, 40);
  assert.equal(sha256.length, 64);
  assert.equal(sha1, computeOpenApiChecksum('secret123', body, 1700000000, 0));
});

test('decryptQiyuEchostr matches official Qiyu base64url + 32-byte PKCS7 + 16+4 header format', () => {
  const secret = '1A82D0D8D18648AB8D304B1FA9BDB99D';
  const plaintext = 'qiyu_verify_ok_12345';
  const encrypted = encryptQiyuEchostrForTest(plaintext, secret, '261a906b23888bcb743de3dae3c4bd17');
  const decrypted = decryptQiyuEchostr(encodeURIComponent(encrypted), secret);
  assert.equal(decrypted, plaintext);
});

test('evaluateMessageGuard flags handoff keywords and allows normal queries', () => {
  assert.equal(evaluateMessageGuard('请问发货后多久能到？').shouldHandoff, false);
  assert.equal(evaluateMessageGuard('我要转人工客服').shouldHandoff, true);
  assert.equal(evaluateMessageGuard('吃了之后有点过敏').shouldHandoff, true);
});

test('SessionMessageDebouncer merges rapid messages in one window', async () => {
  const flushed: Array<{ sessionId: string; combinedText: string; count: number }> = [];
  const debouncer = new SessionMessageDebouncer(40, (batch) => {
    flushed.push({ sessionId: batch.sessionId, combinedText: batch.combinedText, count: batch.count });
  });

  debouncer.enqueue({ uid: 'u1', sessionId: 's1', text: '你好' });
  debouncer.enqueue({ uid: 'u1', sessionId: 's1', text: '查一下订单' });

  await new Promise((r) => setTimeout(r, 90));
  debouncer.dispose();

  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].count, 2);
  assert.equal(flushed[0].combinedText, '你好\n查一下订单');
});

test('Webhook matches official CLIENT_MESSAGE / STAFF_MESSAGE / echostr spec with signature verify enabled', async () => {
  const sent: StaffSendMessageRequest[] = [];
  const mockClient = {
    async sendStaffMessage(req: StaffSendMessageRequest) {
      sent.push(req);
      return { code: 200 };
    },
  } as unknown as QiyuOpenApiClient;

  const mockGenerator: ReplyGenerator = {
    async generateReply({ userText }) {
      return `AI回复:${userText}`;
    },
  };

  const appKey = 'test_app_key';
  const secret = '1234567890abcdef1234567890abcdef';
  const config: AppConfig = {
    port: 0,
    host: '127.0.0.1',
    logLevel: 'silent',
    qiyu: {
      baseUrl: 'https://qiyukf.com',
      appKey,
      appSecret: secret,
      msgSecret: secret,
      checksumAlgorithm: 0,
      aiStaffId: '4126122',
      debugWebhook: false,
      skipWebhookVerify: false,
    },
    ai: {
      mode: 'echo',
      baseUrl: '',
      apiKey: '',
      model: '',
      timeoutMs: 5000,
      systemPrompt: '',
    },
    vision: {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: '',
      timeoutMs: 5000,
    },
    kb: {
      enabled: false,
      dir: './knowledge',
      topK: 3,
      minScore: 0.28,
      directFaqThreshold: 0.85,
      strictMode: true,
      maxReplyImages: 3,
    },
    rpa: {
      workbenchUrl: 'https://qiyukf.com/',
      userDataDir: './.rpa-profile',
      browserChannel: 'msedge',
      headless: false,
      pollIntervalMs: 1500,
      dryRun: true,
      sendHandoffMessage: false,
      autoTransfer: false,
      transferTarget: '光谱云诊/客服组',
    },
    session: {
      debounceMs: 20,
      maxHistoryMessages: 10,
      handoffReplyText: '正在为您转接人工客服',
      fallbackReplyText: '系统繁忙',
    },
  };

  const app = Fastify({ logger: false });
  const store = new InMemorySessionStore();
  const debouncer = registerQiyuWebhook(app, {
    config,
    qiyuClient: mockClient,
    replyGenerator: mockGenerator,
    store,
  });

  // 同一会话多人连发，挂起交给人工处理，不向任何一方发送拼接答案。
  debouncer.enqueue({sessionId:'multi',uid:'a',text:'开票资料'});
  debouncer.enqueue({sessionId:'multi',uid:'b',text:'库存不足'});
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.equal(store.isHumanTakeover('multi'),true);
  assert.equal(sent.length,0);

  // 1. Official echostr URL verification with real SHA1 signature
  const encrypted = encryptQiyuEchostrForTest('hello_qiyu_exact', secret, appKey);
  const time = '1700000000';
  const nonce = '123412323';
  const urlChecksum = crypto
    .createHash('sha1')
    .update([appKey, time, nonce, encrypted].sort().join(''), 'utf8')
    .digest('hex');

  const verifyRes = await app.inject({
    method: 'POST',
    url: `/qiyu/webhook?appkey=${appKey}&time=${time}&nonce=${nonce}&echostr=${encodeURIComponent(encrypted)}&checksum=${urlChecksum}`,
  });
  assert.equal(verifyRes.statusCode, 200);
  assert.equal(verifyRes.body, 'hello_qiyu_exact');

  // 2. Official CLIENT_MESSAGE payload (with real checksum + duplicate msgidclient ignored)
  const clientMsgPayload = {
    createtime: 1625932727657,
    msgidclient: '6383959733#0#36946076bba94a2bb0780bf748606f8c',
    session_id: 6383959733,
    content: '运费怎么算',
    from_user: 1,
    foreign_id: 'wx_visitor_01',
    autoreply: 0,
    user_id: 20627473396,
    staff_id: 4126122,
    id: 31050959281,
    updatetime: 1625932727657,
    corp_id: 3517575,
    msgtype: 'TEXT',
    status: 1,
  };
  const rawClientBody = JSON.stringify(clientMsgPayload);
  const clientChecksum = computeOpenApiChecksum(secret, rawClientBody, time, 0);

  const msgRes = await app.inject({
    method: 'POST',
    url: `/qiyu/webhook?appkey=${appKey}&eventType=CLIENT_MESSAGE&time=${time}&checksum=${clientChecksum}&checksumAlgorithm=0`,
    headers: { 'content-type': 'application/json' },
    payload: rawClientBody,
  });
  assert.equal(msgRes.statusCode, 200);

  // Duplicate msgidclient should be ignored
  await app.inject({
    method: 'POST',
    url: `/qiyu/webhook?appkey=${appKey}&eventType=CLIENT_MESSAGE&time=${time}&checksum=${clientChecksum}&checksumAlgorithm=0`,
    headers: { 'content-type': 'application/json' },
    payload: rawClientBody,
  });

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].uid, 'wx_visitor_01');
  assert.equal(sent[0].sessionId, 6383959733);
  assert.equal(sent[0].content, 'AI回复:运费怎么算');

  // 3. Official STAFF_MESSAGE from another human agent -> AI goes silent
  const staffMsgPayload = {
    createtime: 1625932729758,
    msgidclient: '6383959733#staff#1',
    session_id: 6383959733,
    content: '您好，人工客服为您服务',
    from_user: 0,
    foreign_id: 'wx_visitor_01',
    autoreply: 0,
    user_id: 20627473396,
    staff_id: 6016458, // human staff != AI staff
    msgtype: 'TEXT',
    status: 1,
  };
  const rawStaffBody = JSON.stringify(staffMsgPayload);
  const staffChecksum = computeOpenApiChecksum(secret, rawStaffBody, time, 0);

  await app.inject({
    method: 'POST',
    url: `/qiyu/webhook?appkey=${appKey}&eventType=STAFF_MESSAGE&time=${time}&checksum=${staffChecksum}&checksumAlgorithm=0`,
    headers: { 'content-type': 'application/json' },
    payload: rawStaffBody,
  });

  const clientMsg2 = {
    ...clientMsgPayload,
    msgidclient: '6383959733#0#second_msg',
    content: '人工在吗',
  };
  const rawClientBody2 = JSON.stringify(clientMsg2);
  const clientChecksum2 = computeOpenApiChecksum(secret, rawClientBody2, time, 0);

  await app.inject({
    method: 'POST',
    url: `/qiyu/webhook?appkey=${appKey}&eventType=CLIENT_MESSAGE&time=${time}&checksum=${clientChecksum2}&checksumAlgorithm=0`,
    headers: { 'content-type': 'application/json' },
    payload: rawClientBody2,
  });

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sent.length, 1); // no new AI reply after human takeover

  debouncer.dispose();
  await app.close();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import Fastify from 'fastify';
import { loadConfig } from '../src/config/env.js';
import { InMemorySessionStore } from '../src/store/memoryStore.js';
import { RpaRuntimeController } from '../src/rpa/runtimeState.js';
import { qualityRoutes } from '../src/rpa/quality.js';
import {
  DEFAULT_SILENT_QUIET_MS,
  ResolutionTracker,
  classifyResolutionFeedback,
} from '../src/rpa/resolutionTracker.js';

test('classifyResolutionFeedback 准确区分显式确认、换题确认、感谢、未解决与中性消息', () => {
  for (const text of [
    '好了',
    '搞定了',
    '弄好了',
    '弄完了',
    '可以了',
    '可以用了',
    '可以用了谢谢',
    '解决了',
    '改好了',
    '打出来了',
    '成功了',
    '找到了',
    '好了，谢谢老师',
    '好了，另外问一下医保怎么对码',
    '可以用了，另外问一下打印设置',
    '解决了，再问一个打印问题',
  ]) {
    assert.equal(classifyResolutionFeedback(text), 'explicit_confirmed', `应判为 explicit_confirmed: ${text}`);
  }

  for (const text of ['谢谢', '好的谢谢', '明白了谢谢', '收到谢谢', '谢谢老师！', '行了,谢谢']) {
    assert.equal(classifyResolutionFeedback(text), 'ack_thanks', `应判为 ack_thanks: ${text}`);
  }

  for (const text of [
    '还是不行',
    '还是没用',
    '仍然不行',
    '没解决',
    '还是找不到',
    '还是报错',
    '依然不行',
    '好了，但还是报错',
  ]) {
    assert.equal(classifyResolutionFeedback(text), 'explicit_unresolved', `应判为 explicit_unresolved: ${text}`);
  }

  for (const text of ['', '我先看看', '好的', '收到', '采购入库怎么操作']) {
    assert.equal(classifyResolutionFeedback(text), 'neutral', `应判为 neutral: ${text}`);
  }
});

test('ResolutionTracker 完整验证三层解决率隔离、20 分钟静默归因、升级归因、重开回退与跨重启原子持久化', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resolution-ledger-'));
  const ledgerFile = path.join(dir, 'resolution-ledger.json');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const baseNow = Date.now() - 2 * 60 * 60_000; // 2 小时前（仍在 24h 内且属当日）
  const tracker = new ResolutionTracker(ledgerFile);

  // 0. 寒暄不计入 served
  assert.equal(tracker.recordAiReply('s0', { source: 'greeting', now: baseNow }), null);

  // 1. 会话 s1：先追问再实质答复（不重复加 served），纯追问阶段不能确认，答复后显式确认
  tracker.recordAiReply('s1', { source: 'clarify', module: '打印设备', isClarify: true, now: baseNow });
  assert.equal(tracker.recordConfirmed('s1', 'explicit_confirmed', baseNow + 1000), false);
  tracker.recordAiReply('s1', { source: 'kb_rag_llm', module: '打印设备', isClarify: false, now: baseNow + 2000 });
  assert.equal(tracker.recordConfirmed('s1', 'explicit_confirmed', baseNow + 5000), true);

  // 换题附带确认后的下一题：s1 再次收到回复应开启新问题（served +1）
  tracker.recordAiReply('s1', { source: 'kb_rag_llm', module: '医保追溯码', isClarify: false, now: baseNow + 10_000 });
  assert.equal(tracker.recordConfirmed('s1', 'ack_thanks', baseNow + 15_000), true);

  // 2. 会话 s2：实质答复后 20 分钟无追问 -> 归入独立 silent_resolved，绝不混入 confirmed
  tracker.recordAiReply('s2', { source: 'kb_rag_llm', module: '库存管理', isClarify: false, now: baseNow });
  // 会话 s-clarify-only：仅处于追问态 -> 即使超过 20 分钟也不得归为 silent_resolved
  tracker.recordAiReply('s-clarify-only', { source: 'clarify', module: '库存管理', isClarify: true, now: baseNow });

  // 未满 20 分钟不归因
  assert.equal(tracker.sweepSilentResolved(baseNow + DEFAULT_SILENT_QUIET_MS - 1000), 0);
  // 满 20 分钟后仅 s2 归为 silent_resolved
  assert.equal(tracker.sweepSilentResolved(baseNow + DEFAULT_SILENT_QUIET_MS), 1);
  assert.equal(tracker.getActiveIssue('s2', baseNow + DEFAULT_SILENT_QUIET_MS)?.status, 'silent_resolved');
  assert.equal(tracker.getActiveIssue('s-clarify-only', baseNow + DEFAULT_SILENT_QUIET_MS)?.status, 'open');

  // 3. 会话 s3：AI 答复后客户反馈未解决，再转人工升级 -> escalatedAfterReply 计 1 且不重复计 unresolved
  tracker.recordAiReply('s3', { source: 'kb_rag_llm', module: '收费退费', isClarify: false, now: baseNow + 1000 });
  tracker.recordUnresolved('s3', { module: '收费退费', now: baseNow + 3000 });
  tracker.recordEscalated('s3', baseNow + 4000);
  // 幂等校验（接管后再转接不重复加）
  tracker.recordEscalated('s3', baseNow + 5000);
  // 未曾被 AI 回复过的会话转人工不计入 escalatedAfterReply
  assert.equal(tracker.recordEscalated('s-never-replied', baseNow + 5000), null);

  // 4. 重开场景（reopened）：会话 s4 确认解决后，24h 内同模块再次反馈未解决 -> 回退 confirmed，reopened +1，unresolved +1
  tracker.recordAiReply('s4', { source: 'kb_rag_llm', module: '问诊处方', isClarify: false, now: baseNow + 1000 });
  assert.equal(tracker.recordConfirmed('s4', 'explicit_confirmed', baseNow + 2000), true);
  const reopened = tracker.recordUnresolved('s4', { module: '问诊处方', now: baseNow + 60_000 });
  assert.equal(reopened?.status, 'reopened');
  assert.equal(reopened?.reopenedCount, 1);

  // 校验汇总：共 served 6 条（s1×2, s2, s-clarify-only, s3, s4）
  // s1 确认 1 条，另 1 条仅致谢；s4 已回退
  // silentResolved = 1 (s2)
  // unresolved = 1 (s4)
  // escalatedAfterReply = 1 (s3)
  // reopened = 1 (s4)
  const summary = tracker.getSummary(7, baseNow + DEFAULT_SILENT_QUIET_MS + 60_000);
  assert.equal(summary.served, 6);
  assert.equal(summary.confirmed, 1);
  assert.equal(summary.thanked, 1);
  assert.equal(summary.silentResolved, 1);
  assert.equal(summary.unresolved, 1);
  assert.equal(summary.escalatedAfterReply, 1);
  assert.equal(summary.reopened, 1);
  assert.equal(summary.open, 1); // s-clarify-only
  assert.equal(summary.explicitResolutionRate, 16.7);
  assert.equal(summary.estimatedResolutionRate, 33.3);
  assert.equal(summary.unresolvedRate, 33.3);

  // 5. 验证原子写盘（无残留 tmp）、零 PII/原文落盘、跨重启完整恢复
  await tracker.flush();
  const files = await fs.readdir(dir);
  assert.deepEqual(files, ['resolution-ledger.json']);
  const rawDisk = await fs.readFile(ledgerFile, 'utf8');
  const parsedDisk = JSON.parse(rawDisk);
  for (const item of parsedDisk.issues) {
    assert.equal('text' in item, false);
    assert.equal('visitorText' in item, false);
    assert.equal('reason' in item, false);
  }

  const restarted = new ResolutionTracker(ledgerFile);
  const reloadedSummary = restarted.getSummary(7, baseNow + DEFAULT_SILENT_QUIET_MS + 60_000);
  assert.equal(reloadedSummary.served, 6);
  assert.equal(reloadedSummary.confirmed, 1);
  assert.equal(reloadedSummary.thanked, 1);
  assert.equal(reloadedSummary.silentResolved, 1);
  assert.equal(reloadedSummary.unresolved, 1);
  assert.equal(reloadedSummary.escalatedAfterReply, 1);
  assert.equal(reloadedSummary.reopened, 1);
});

test('RpaRuntimeController 与 /quality/data 暴露三层 resolutionStats，且 quality.html / console.html 展示与脚本语法均通过', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resolution-runtime-'));
  const kbDir = path.join(dir, 'kb');
  await fs.mkdir(kbDir, { recursive: true });
  await fs.writeFile(path.join(kbDir, 'base.txt'), '打印设置说明。', 'utf8');

  const cfg = loadConfig();
  cfg.kb.dir = kbDir;
  cfg.kb.enabled = true;
  cfg.kb.vectorEnabled = false;
  cfg.ai.mode = 'echo';
  cfg.console.metricsFile = path.join(dir, 'state', 'metrics-daily.json');
  cfg.console.stateFile = path.join(dir, 'state', 'rpa-state.json');
  cfg.console.enableCaseDesk = false;

  const store = new InMemorySessionStore();
  const runtime = new RpaRuntimeController(cfg, store);
  await runtime.reloadKnowledgeBase();

  const app = Fastify();
  t.after(async () => {
    await app.close();
    await runtime.flushResolutionStats();
    await fs.rm(dir, { recursive: true, force: true });
  });
  app.register(qualityRoutes, { runtime });

  // 1. 会话 a：AI 回复后客户确认解决（含“找到了”）
  store.mergeDiagnosisState('a', { module: '打印设备', turn: 1 });
  runtime.recordReply('a', '诊所A', '打印设置在哪', '进入系统设置-打印设置即可', 'kb_rag_llm', undefined, 0, 0, ['收费打印纸张']);
  runtime.recordCustomerConfirmation('a', '找到了');

  // 2. 会话 b：AI 回复后转人工（即使 store.setHumanTakeover 调用 clearTask，仍保留 escalatedAfterReply）
  store.mergeDiagnosisState('b', { module: '库存管理', turn: 1 });
  runtime.recordReply('b', '诊所B', '入库单怎么改', '请先确认单据审核状态', 'kb_rag_llm', undefined, 0, 0, ['采购入库纠错']);
  runtime.recordCustomerUnresolved('b', '还是不行');
  runtime.setSessionTakeover('b', true, '检测到真人坐席手动回复');

  // 3. 会话 c：AI 回复后 20 分钟静默疑似解决
  store.mergeDiagnosisState('c', { module: '收费退费', turn: 1 });
  runtime.recordReply('c', '诊所C', '怎么部分退费', '选择需退项目填写数量提交退费', 'kb_rag_llm', undefined, 0, 0, ['部分退费']);
  runtime.sweepResolutionSilent(Date.now() + DEFAULT_SILENT_QUIET_MS + 1000);

  // 4. 快照、dailyMetrics、/quality/data 一致输出 resolutionStats
  const snap = runtime.getSnapshot();
  assert.equal(snap.resolutionStats.served, 3);
  assert.equal(snap.resolutionStats.confirmed, 1);
  assert.equal(snap.resolutionStats.silentResolved, 1);
  assert.equal(snap.resolutionStats.escalatedAfterReply, 1);
  assert.equal(snap.resolutionStats.unresolved, 0);
  assert.equal(snap.resolutionStats.explicitResolutionRate, 33.3);
  assert.equal(snap.resolutionStats.estimatedResolutionRate, 66.7);
  assert.equal(snap.resolutionStats.unresolvedRate, 33.3);

  const dataRes = await app.inject({ url: '/quality/data', headers: { host: '127.0.0.1' } });
  assert.equal(dataRes.statusCode, 200);
  const dataJson = dataRes.json();
  assert.deepEqual(dataJson.resolutionStats, snap.resolutionStats);
  assert.deepEqual(dataJson.dailyMetrics.resolutionStats, snap.resolutionStats);

  // 5. 校验 quality.html 与 console.html 均包含分层展示且内联 <script> 通过 vm.Script 语法检查
  for (const htmlFile of ['src/rpa/quality.html', 'src/rpa/console.html']) {
    const html = await fs.readFile(htmlFile, 'utf8');
    assert.match(html, /显式确认/);
    assert.match(html, /静默疑似解决/);
    assert.match(html, /重开/);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length >= 1, `${htmlFile} 应包含内联脚本`);
    for (const [idx, m] of scripts.entries()) {
      assert.doesNotThrow(
        () => new vm.Script(m[1], { filename: `${htmlFile}#script-${idx}` }),
        `${htmlFile} 第 ${idx + 1} 段内联脚本语法错误`,
      );
    }
  }
});

test('同模块分流程归因，未解决回到点名的问题，连续接管与转接只升级一次',()=>{
 const t=new ResolutionTracker(),now=Date.now();
 const a=t.recordAiReply('s',{module:'库存管理',workflowId:'新到货入库',now});
 const b=t.recordAiReply('s',{module:'库存管理',workflowId:'采购入库纠错',now:now+1});
 t.recordAiReply('s',{module:'打印设备',now:now+2});
 assert.notEqual(a?.issueId,b?.issueId);
 assert.equal(t.recordUnresolved('s',{module:'库存管理',now:now+3})?.issueId,b?.issueId);
 assert.equal(t.recordUnresolved('s',{module:'库存管理',workflowId:'新到货入库',now:now+4})?.issueId,a?.issueId);
 assert.equal(t.recordEscalated('s',now+5)?.issueId,a?.issueId);
 assert.equal(t.recordEscalated('s',now+6),null);
 const summary=t.getSummary(7,now+6);
 assert.equal(summary.served,3);assert.equal(summary.open,1);assert.equal(summary.escalatedAfterReply,1);assert.equal(summary.unresolved,1);
});

test('仅致谢与明确确认分开计算，重复反馈不串到旧问题',()=>{
 const t=new ResolutionTracker();
 t.recordAiReply('x',{module:'库存管理'});
 t.recordAiReply('x',{module:'打印设备'});
 assert.ok(t.recordConfirmed('x','ack_thanks'));
 assert.equal(t.recordConfirmed('x','ack_thanks'),false);
 assert.equal(t.getSummary().thanked,1);assert.equal(t.getSummary().confirmed,0);
 assert.ok(t.recordConfirmed('x','explicit_confirmed'));
 assert.equal(t.recordConfirmed('x','explicit_confirmed'),false);
 assert.equal(t.getSummary().thanked,0);assert.equal(t.getSummary().confirmed,1);
 assert.equal(t.getSummary().open,1);
});

test('磁盘临时不可用时不阻止转人工，重试后原子恢复账本',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'resolution-fail-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const blocked=path.join(dir,'blocked');
 await fs.writeFile(blocked,'test');
 const cfg=loadConfig();
 cfg.console.stateFile='';cfg.console.metricsFile=path.join(blocked,'metrics.json');
 cfg.console.alertWebhookUrl='';
 const store=new InMemorySessionStore(),runtime=new RpaRuntimeController(cfg,store);
 runtime.recordReply('s','test','新到货怎么入库','请采购入库','kb_rag_llm',undefined,0,0,['新到货入库']);
 runtime.recordReply('s','test','打印设置在哪','进入打印设置','kb_rag_llm',undefined,0,0,['打印设置']);
 runtime.recordCustomerUnresolved('s','库存还是不行');
 runtime.setSessionTakeover('s',true,'核实');
 runtime.markSessionTransferred('s','客服组');
 await runtime.flushResolutionStats();
 assert.ok(store.isHumanTakeover('s'));
 assert.equal(runtime.getResolutionStats().escalatedAfterReply,1);
 assert.equal(runtime.getResolutionStats().unresolved,0);
 await fs.unlink(blocked);await runtime.flushResolutionStats();
 const restored=new ResolutionTracker(path.join(blocked,'resolution-ledger.json'));
 assert.equal(restored.getSummary().served,2);
 assert.equal(restored.getSummary().escalatedAfterReply,1);
 assert.equal(restored.getActiveIssue('s')?.workflowId,'新到货入库');
 runtime.flushMetricsNow();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSlotSummary,
  extractTextDocumentStatus,
  extractVisualDocumentStatus,
  hasSlot,
  isSearchPlanMissingSuppressed,
  planNextQuestion,
} from '../src/ai/questionPlanner.js';
import { interpretScreenshot } from '../src/ai/screenshot.js';
import type { SessionDiagnosisState } from '../src/store/memoryStore.js';
import type { VisionAnalysis } from '../src/ai/vision.js';

test('Wave 4 (Q21): 视觉已识别 state=已发药 时认定单据/发药状态已确认，不再重复追问状态', () => {
  const q21State: SessionDiagnosisState = {
    module: '医保与追溯码',
    terminal: '电脑',
    visualTrail: [
      {
        turn: 1,
        page: '码上放心',
        pageTitle: '追溯码采集',
        module: '医保与追溯码',
        terminal: '电脑',
        state: '已发药,应采6盒,已采0盒',
        formAnomaly: '已采数量为0,追溯码列显示为--,未录入追溯码',
        visibleActions: ['确定', '取消'],
        issueType: 'need_more_info',
        at: Date.now(),
      },
    ],
    updatedAt: Date.now(),
  };

  assert.equal(extractVisualDocumentStatus(q21State), '已发药');
  assert.equal(hasSlot(q21State, 'orderStatus'), true);
  assert.equal(hasSlot(q21State, 'billStatus'), true);
  assert.equal(isSearchPlanMissingSuppressed(q21State, 'status'), true);
  assert.match(buildSlotSummary(q21State), /单据状态：已发药/);

  const p1 = planNextQuestion(
    '这个怎么补扫追溯码',
    q21State,
    '请帮我看一下，这张单据现在显示的状态是什么？',
  );
  assert.equal(p1.action, 'skip', '视觉已识别“已发药”后不得再追问单据状态');

  const p2 = planNextQuestion(
    '这个怎么补扫追溯码',
    q21State,
    '另外，这单是还没出库直接重扫，还是已经发药了需要走特殊流程呀？',
  );
  assert.equal(p2.action, 'skip', '视觉已识别“已发药”后不得再追问是否已发药');
});

test('Wave 4 (Q21 T2): 客户补答“标记欠费了”识别为已确认状态，不倒回去重复问单据或发药状态', () => {
  assert.equal(extractTextDocumentStatus('标记欠费了'), '欠费');
  assert.equal(extractTextDocumentStatus('现在显示欠费状态'), '欠费');
  assert.equal(extractTextDocumentStatus('请问是不是已发药了？'), undefined, '纯疑问句不应误判为已确认状态');

  const baseState: SessionDiagnosisState = {
    module: '医保与追溯码',
    terminal: '电脑',
    lastReply: '请问这批药还在库里，还是已经发药出库了？',
    updatedAt: Date.now(),
  };

  const p = planNextQuestion(
    '标记欠费了',
    baseState,
    '那这单是还没出库直接重扫，还是已经发药了需要走特殊流程呀？',
  );
  assert.equal(p.action, 'skip', '客户明确告知“标记欠费了”后不应倒退追问发药/单据状态');

  const pStatus = planNextQuestion(
    '标记欠费了',
    baseState,
    '麻烦看下单据当前显示什么状态？',
  );
  assert.equal(pStatus.action, 'skip', '客户明确告知“标记欠费了”后不应再追问单据显示什么状态');
});

test('Wave 4 (Q57): 手机蓝牙配对页→App“找不到设备”页连图不被误判 conflict，且透传排障线索', () => {
  const q57Vision: VisionAnalysis = {
    page: '未知',
    pageTitle: '找不到设备',
    terminal: '手机',
    module: '未知',
    state: '找不到设备',
    errorText: '找不到设备',
    popupErrorText: '找不到设备',
    issueType: 'user_operation',
    conflict: true,
    stepTransition: 'next_step',
    summary: '手机端打印或连接设备时提示“找不到设备”，页面显示需检查蓝牙、定位及微信授权等操作指引。',
    reason: '与上一张手机蓝牙设置页面不同',
  };

  const res = interpretScreenshot('手机蓝牙连着打印机，点打印还是这样', q57Vision, 1);
  assert.notEqual(res.conflict, true, '蓝牙/打印机同链路辅助截图不得误判 conflict');
  assert.equal(res.question, undefined, '已有明确弹窗报错“找不到设备”时应直接透传主流程排障');
  assert.match(res.routingText, /找不到设备/);
  assert.match(res.routingText, /手机/);
});

test('Wave 4: 真正跨业务域硬矛盾（如问退费退药却发无关采购入库单）仍保留 conflict 保护', () => {
  const stockVision: VisionAnalysis = {
    page: '采购入库',
    terminal: '电脑',
    module: '库存管理',
    state: '已审核',
    errorText: '',
    issueType: 'user_operation',
    conflict: false,
    summary: '电脑端采购入库单详情页',
    reason: '与退费无关',
  };

  const crossDomain = interpretScreenshot('这笔收费单怎么退费退药呀', stockVision, 1);
  assert.equal(crossDomain.conflict, true, '退费退药文字配无关采购入库单应保留 conflict 保护');
  assert.match(crossDomain.question ?? '', /不太对应/);

  const terminalConflict = interpretScreenshot('我在手机上操作入库单改不了', stockVision, 1);
  assert.equal(terminalConflict.conflict, true, '手机文字配电脑端采购入库单仍保留终端冲突保护');
});

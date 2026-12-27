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
import { hasSpecificOperationalQuestion, interpretScreenshot } from '../src/ai/screenshot.js';
import { checkAnswer } from '../src/ai/answerCheck.js';
import { evaluateMessageGuard } from '../src/ai/guard.js';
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

test('因果直导优化：明确操作疑问识别、真实系统菜单白名单与软件显示护栏放行', () => {
  // 1. 明确系统操作疑问识别（带无红字报错截图时直通检索，不触发空泛反问）
  assert.equal(hasSpecificOperationalQuestion('为什么这个药有库存,但开方调不出来?'), true);
  assert.equal(hasSpecificOperationalQuestion('为什么库存总量和可售库存数不一样'), true);
  assert.equal(hasSpecificOperationalQuestion('确定收费以后 为什么会出现药房发药?'), true);
  assert.equal(hasSpecificOperationalQuestion('平板能连接打印机打印吗'), true);
  // 纯名词、纯指代或空泛催问仍保持追问
  assert.equal(hasSpecificOperationalQuestion('库存信息'), false);
  assert.equal(hasSpecificOperationalQuestion('就是这种的'), false);
  assert.equal(hasSpecificOperationalQuestion('麻烦给看一下怎么回事'), false);

  // 2. 真实系统菜单地图白名单与解释性“状态重置/盘点中”不被 checkAnswer 误杀，虚构菜单仍严格拦截
  const sources = ['已收费的处方无法直接修改，需先办理退费退药后重新收费回到待收状态。'];
  assert.equal(
    checkAnswer('退费不是作废处方哦，请先在【收费】完成退费退药把单据状态重置，再点【重新收费】回【问诊】修改（可在【管理-收费设置】确认退费同时退药）。', sources, [], '退费的就是作废处方,对吗'),
    undefined,
  );
  assert.equal(
    checkAnswer('请打开【系统高级诊断工具】操作。', sources, []),
    '菜单或按钮缺少资料依据',
  );

  // 3. 软件界面字段显示与挂单流程提及处方放行，真实用药剂量仍拦截
  assert.equal(evaluateMessageGuard('不显示怎么服用').shouldHandoff, false);
  assert.equal(evaluateMessageGuard('欠费都可以,挂单提出来能加就不用重新写处方了').shouldHandoff, false);
  assert.equal(evaluateMessageGuard('打印处方，药吃几片').shouldHandoff, true);

  // 4. 平板打印系统边界（安卓支持、苹果不行、鸿蒙看适配性）护栏校验
  const tabletSources = [
    '平板能否连接打印机打印取决于平板操作系统：1）安卓（Android）系统的平板支持连接打印机进行打印；2）苹果平板（iPad / iOS 系统）不支持打印；3）鸿蒙（HarmonyOS）系统的平板需要看具体系统版本与打印机型号的适配性。',
  ];
  assert.ok(
    checkAnswer('平板端目前不支持直接连接打印机，建议换电脑操作。', tabletSources, [], '平板能连接打印机打印吗'),
    '一刀切说所有平板都不支持打印必须被拦截纠偏',
  );
  assert.ok(
    checkAnswer('苹果iPad可以直接连接打印机打印。', tabletSources, [], 'iPad能打印吗'),
    '宣称苹果平板支持打印必须被拦截',
  );
  assert.equal(
    checkAnswer(
      '安卓系统的平板是可以连接打印机打印的；苹果iPad不支持打印；如果是鸿蒙系统平板则需要看具体机型与打印机的适配性。',
      tabletSources,
      [],
      '平板能连接打印机打印吗',
    ),
    undefined,
  );
});

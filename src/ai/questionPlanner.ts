import type { SessionDiagnosisState } from '../store/memoryStore.js';
import type { SearchPlanMissing } from './clinicIntent.js';
import { taskSummary } from './conversation.js';

export type SlotKey =
  | 'terminal'
  | 'module'
  | 'page'
  | 'docType'
  | 'actionGoal'
  | 'orderOpened'
  | 'orderStatus'
  | 'editButton'
  | 'billStatus'
  | 'errorText'
  | 'preview'
  | 'printerModel'
  | 'connectionType'
  | 'account'
  | 'screenshot';

export interface SlotRule {
  sceneId: string;
  matches: (text: string, state?: SessionDiagnosisState) => boolean;
  /** 按信息增益排序的必需槽位，每次只追问优先级最高的第 1 个缺失且未问过的槽 */
  requiredSlots: SlotKey[];
  /** 所有必需槽齐备或已问过时的默认动作 */
  readyAction?: 'route' | 'handoff';
  handoffReason?: (state?: SessionDiagnosisState) => string;
  prompts: Partial<Record<SlotKey, (state?: SessionDiagnosisState) => string>>;
}

export type PlannedQuestionResult =
  | { action: 'ask'; question: string; slot: SlotKey; sceneId?: string; ackPrefix?: string }
  | { action: 'skip'; reason: string; suppressedSlot?: SlotKey; sceneId?: string }
  | { action: 'handoff'; reason: string; sceneId: string; summary: string }
  | { action: 'passthrough'; question?: string; slot?: SlotKey };

const GENERIC_SLOT_PROMPTS: Partial<Record<SlotKey, string>> = {
  terminal: '请问您是在电脑端、网页版还是手机端操作的呀？',
  page: '方便说一下您当前在哪个页面操作的吗？',
  docType: '请问涉及的是哪一种单据呀（如处方单、收费单、小票或采购入库单）？',
  actionGoal: '想确认一下您这边具体想完成什么操作呢？',
  orderOpened: '麻烦看下您现在打开的是对应的采购入库单详情页吗？',
  orderStatus: '麻烦看下单据当前显示什么状态，或者发一张完整的单据页面截图给我核对~',
  billStatus: '方便核对一下这笔单据当前的收费/退费/退药状态吗？',
  errorText: '请问页面上弹出什么提示了呀？麻烦把报错文字告诉我，或发一张完整报错截图~',
  preview: '请问在光谱云诊里点打印后，能看到打印预览吗？',
  printerModel: '请问这台打印机的品牌和型号是什么？我帮您核对对应规格和连接方式~',
  connectionType: '请问您使用的是有线、无线还是蓝牙连接方式呀？',
  account: '方便告诉我一下您当前登录的是管理员账号还是店员账号吗？',
};

const VISUAL_STATUS_RE =
  /(已发药|未发药|待发药|已出库|未出库|已收费|未收费|待收费|待收|已退费|退费中|已退药|欠费|挂单|已入库|待入库|未入库|草稿|已审核|未审核|已作废|已完成)/;

const TEXT_STATUS_RE =
  /(已发药|未发药|待发药|已出库|未出库|已收费|未收费|待收费|已退费|退费中|已退药|欠费|挂单|已入库|待入库|未入库|草稿|已审核|未审核|已作废|已完成)/;

/** 只有当前页面的选中状态和标题可作为单据状态。报错里的提示条件不代表当前单据。 */
export function extractVisualDocumentStatus(state: SessionDiagnosisState | undefined): string | undefined {
  const trail = state?.visualTrail;
  if (!trail?.length) return undefined;
  for (let i = trail.length - 1; i >= 0; i--) {
    const v = trail[i];
    if (v.stepTransition==='unrelated') return;
    // 筛选条件、多个互斥选项、错误文案中的假设都不是选中单据的状态。
    const combined = [v.state,v.pageTitle].filter(Boolean).join(' ');
    if (/筛选|是否|如果|假如|请选择|不确定|未选中|已发药.*未发药|未发药.*已发药|已收费.*未收费|未收费.*已收费/.test(combined)) return;
    const match = combined.match(VISUAL_STATUS_RE);
    if (match?.[1]) return match[1];
    if (v.stepTransition==='switched_page' || v.page && trail[i-1]?.page && v.page!==trail[i-1].page) return;
  }
  return undefined;
}

/** 从客户当前回复文本中提取明确陈述的单据/发药/欠费状态（排除纯疑问句如“是不是已发药/有没有发药”） */
export function extractTextDocumentStatus(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const clean = text.replace(/\s+/g, '');
  if (!clean) return undefined;
  const match = clean.match(TEXT_STATUS_RE);
  if (!match?.[1]) return undefined;
  const idx = match.index ?? 0;
  const before = clean.slice(Math.max(0, idx - 6), idx);
  const after = clean.slice(idx + match[1].length, idx + match[1].length + 4);
  if (/(?:是不是|是否|有没有|还是|怎么|如何|如果|假如)$/.test(before)) return undefined;
  if (/^(?:吗|呢|还是|怎么办|怎么弄)/.test(after) && !/标记|显示|状态|已经|现在|目前|是/.test(before)) {
    return undefined;
  }
  return match[1];
}

export function hasSlot(state: SessionDiagnosisState | undefined, slot: SlotKey): boolean {
  if (!state) return false;
  const lastVisual = state.visualTrail?.at(-1);
  switch (slot) {
    case 'terminal':
      return Boolean(state.terminal || lastVisual?.terminal);
    case 'module':
      return Boolean(state.module || lastVisual?.module);
    case 'page':
      return Boolean(state.page || lastVisual?.page || lastVisual?.pageTitle);
    case 'docType':
      return Boolean(state.docType);
    case 'actionGoal':
      return Boolean(state.actionGoal);
    case 'orderOpened':
      return Boolean(
        state.orderOpened ||
          (lastVisual?.page === '采购入库' && /详情/.test(lastVisual.state ?? '')),
      );
    case 'orderStatus':
      return Boolean(
        state.orderStatus ||
          extractVisualDocumentStatus(state) ||
          (state.billStatus && TEXT_STATUS_RE.test(state.billStatus)),
      );
    case 'editButton':
      return Boolean(
        state.editButton ||
          (lastVisual?.page === '采购入库' &&
            /详情/.test(lastVisual.state ?? '') &&
            Boolean(lastVisual.visibleActions?.length)),
      );
    case 'billStatus':
      return Boolean(state.billStatus || extractVisualDocumentStatus(state));
    case 'errorText':
      return Boolean(state.errorText || lastVisual?.errorText || lastVisual?.popupErrorText);
    case 'preview':
      return Boolean(state.preview);
    case 'printerModel':
      return Boolean(state.printerModel);
    case 'connectionType':
      return Boolean(state.connectionType);
    case 'account':
      return Boolean(state.account);
    case 'screenshot':
      return Boolean(
        lastVisual &&
          (lastVisual.page || lastVisual.pageTitle || lastVisual.errorText || lastVisual.popupErrorText || lastVisual.state),
      );
    default:
      return false;
  }
}

export function hasAskedSlot(state: SessionDiagnosisState | undefined, slot: SlotKey): boolean {
  return Boolean(state?.askedSlots?.includes(slot));
}

export function mapSearchPlanMissingToSlot(missing?: SearchPlanMissing | string): SlotKey | undefined {
  switch (missing) {
    case 'terminal':
      return 'terminal';
    case 'page':
      return 'page';
    case 'status':
      return 'orderStatus';
    case 'error':
      return 'errorText';
    case 'document':
      return 'docType';
    case 'action':
      return 'actionGoal';
    default:
      return undefined;
  }
}

export function isSearchPlanMissingSuppressed(
  state: SessionDiagnosisState | undefined,
  missing?: SearchPlanMissing | string,
): boolean {
  if (!state || !missing) return false;
  if (missing === 'status') {
    return (
      hasSlot(state, 'orderStatus') ||
      hasSlot(state, 'billStatus') ||
      hasAskedSlot(state, 'orderStatus') ||
      hasAskedSlot(state, 'billStatus')
    );
  }
  if (missing === 'action') {
    return (
      hasSlot(state, 'actionGoal') ||
      hasAskedSlot(state, 'actionGoal') ||
      Boolean(state.workflowId || state.goal || state.lastReply || state.visualTrail?.length)
    );
  }
  const slot = mapSearchPlanMissingToSlot(missing);
  if (!slot) return false;
  return hasSlot(state, slot) || hasAskedSlot(state, slot);
}

export function buildConfirmedAck(
  state: SessionDiagnosisState | undefined,
  excludeSlot?: SlotKey,
): string | undefined {
  if (!state) return undefined;
  const lastVisual = state.visualTrail?.at(-1);
  const items: string[] = [];

  const terminal = state.terminal ?? lastVisual?.terminal;
  if (terminal && excludeSlot !== 'terminal') items.push(`${terminal}端操作`);
  if (state.orderOpened && excludeSlot !== 'orderOpened') items.push('已打开原单');
  if (state.account && excludeSlot !== 'account') items.push(`${state.account}账号`);
  if (state.docType && excludeSlot !== 'docType') items.push(`打印${state.docType}`);
  if (state.printerModel && excludeSlot !== 'printerModel') items.push(`机型${state.printerModel}`);
  const page = state.page ?? lastVisual?.page ?? lastVisual?.pageTitle;
  if (page && excludeSlot !== 'page' && !state.orderOpened) items.push(`当前在【${page}】页面`);
  if (state.connectionType && excludeSlot !== 'connectionType') items.push(`${state.connectionType}连接`);
  const visualStatus = extractVisualDocumentStatus(state);
  if (state.orderStatus && excludeSlot !== 'orderStatus') items.push(`单据状态为${state.orderStatus}`);
  if (state.billStatus && excludeSlot !== 'billStatus') items.push(`当前${state.billStatus}`);
  if (!state.orderStatus && !state.billStatus && visualStatus && excludeSlot !== 'orderStatus' && excludeSlot !== 'billStatus') {
    items.push(`单据显示${visualStatus}`);
  }
  if (state.preview && excludeSlot !== 'preview') items.push(`打印预览${state.preview}`);

  const picked = items.slice(0, 2);
  return picked.length ? `明白啦，您这边${picked.join('、')}` : undefined;
}

export function buildSlotSummary(state: SessionDiagnosisState | undefined): string {
  if (!state) return '';
  const lastVisual = state.visualTrail?.at(-1);
  const base = taskSummary(state);
  const page = state.page || lastVisual?.page || lastVisual?.pageTitle;
  const error = state.errorText || lastVisual?.popupErrorText || lastVisual?.errorText;
  const visualStatus = !state.orderStatus && !state.billStatus ? extractVisualDocumentStatus(state) : undefined;
  const extras = [
    state.module ? `模块：${state.module}` : lastVisual?.module ? `模块：${lastVisual.module}` : '',
    page ? `页面：${page}` : '',
    visualStatus ? `单据状态：${visualStatus}` : '',
    error ? `报错：${error}` : '',
  ].filter(Boolean);
  return [base, ...extras].filter(Boolean).join('，');
}

export function inferSlotsFromQuestion(question: string): SlotKey[] {
  if (!question) return [];
  const slots: SlotKey[] = [];
  const add = (slot: SlotKey) => {
    if (!slots.includes(slot)) slots.push(slot);
  };

  if (/仅凭文字暂时还不太好确认.*截图/.test(question)) {
    add('screenshot');
    return slots;
  }
  if (/手机(?:端)?还是电脑|电脑(?:客户端)?、网页版还是手机|用手机还是电脑|安卓手机、苹果手机还是电脑|电脑完成的，还是用手机完成的/.test(question)) {
    add('terminal');
  }
  if (/品牌和型号|打印机的?型号/.test(question)) add('printerModel');
  if (/打开的是对应的采购入库单/.test(question)) add('orderOpened');
  if (/单据(?:上|目前|当前|现在)?显示(?:的|是什么|什么)?状态|这张单据现在显示的状态是什么/.test(question)) add('orderStatus');
  if (/是否已经?收款|是否已经?保存并完成接诊|是否已?发药|已经?发药|还没出库.{0,12}发药|发药(?:还是|或)未发药|退费状态/.test(question)) {
    add('billStatus');
  }
  if (/小票、处方|哪一种单据|处方、收费单还是其他单据/.test(question)) add('docType');
  if (/能看到打印预览吗|打印预览和实际小票/.test(question)) add('preview');
  if (/有线扫码枪还是无线扫码枪|蓝牙还是同一个网络/.test(question)) add('connectionType');
  if (/弹出什么提示|报错文字|有什么提示/.test(question)) add('errorText');
  if (/在哪个页面/.test(question)) add('page');
  if (/具体想完成什么操作|比如新增录入/.test(question)) add('actionGoal');
  return slots;
}

export function inferPrimarySlotFromQuestion(question: string): SlotKey | undefined {
  return inferSlotsFromQuestion(question)[0];
}

export const slotRules: readonly SlotRule[] = [
  {
    sceneId: '采购入库修改异常',
    matches: (text, state) =>
      (state?.workflowId === '采购入库纠错' ||
        state?.progress === '已建议修改入库单' ||
        /采购|入库单|原单/.test(text)) &&
      (state?.editButton === '未显示' ||
        state?.editButton === '灰色' ||
        /没有修改|找不到修改|看不到修改|修改按钮.*(?:灰|点不了|不显示)|只有查看和打印|改不了/.test(text)),
    requiredSlots: ['orderOpened', 'orderStatus'],
    readyAction: 'handoff',
    handoffReason: () => '已核对采购入库原单与单据状态，仍无可用修改入口，需人工核实权限',
    prompts: {
      orderOpened: () => '麻烦看下您现在打开的是对应的采购入库单详情页吗？',
      orderStatus: () => '麻烦看下单据当前显示什么状态，或者发一张完整的单据页面截图给我核对~',
    },
  },
  {
    sceneId: '蓝牙打印机连接',
    matches: (text) =>
      /打印机|小票机|标签机/.test(text) &&
      /蓝牙/.test(text) &&
      /需不需要|要不要|用不用|需要|必须|要连|得连|要用|得用|用蓝牙|连蓝牙|接蓝牙|支持蓝牙|可以连|要开蓝牙|怎么连|连接/.test(
        text,
      ) &&
      !/坏了|不通电|无法开机|开不了机/.test(text),
    requiredSlots: ['terminal', 'printerModel'],
    readyAction: 'handoff',
    handoffReason: () => '具体机型的连接方式或耗材规格需核对厂家资料，不能按其他机型推断',
    prompts: {
      terminal: () => '请问您准备用手机还是电脑连接这台打印机呀？',
      printerModel: () => '请问这台打印机的品牌和型号是什么？我帮您核对连接方式~',
    },
  },
  {
    sceneId: '打印纸张规格',
    matches: (text) =>
      /打印纸|小票纸|热敏纸|打印机.{0,8}纸张|配什么纸|用什么纸/.test(text) &&
      !/医疗(?:收费)?票据|设置|调整|修改|换纸|卡纸|偏移/.test(text),
    requiredSlots: ['docType', 'printerModel'],
    readyAction: 'handoff',
    handoffReason: () => '具体机型的连接方式或耗材规格需核对厂家资料，不能按其他机型推断',
    prompts: {
      docType: () => '请问您要打印的是小票、处方、标签还是医疗收费票据呀？',
      printerModel: () => '请问打印机的品牌和型号是什么？我帮您核对适用的打印纸规格~',
    },
  },
  {
    sceneId: '零售追溯码出库',
    matches: (text) =>
      /追溯码|追索码|追朔码/.test(text) && /出库|发药|收费|零售/.test(text),
    requiredSlots: ['terminal'],
    readyAction: 'route',
    prompts: {
      terminal: () => '请问您是在手机端还是电脑端操作出库扫码呀？',
    },
  },
  {
    sceneId: '扫码枪连接',
    matches: (text) => /扫码枪/.test(text) && /连|安装/.test(text),
    requiredSlots: ['connectionType'],
    readyAction: 'route',
    prompts: {
      connectionType: () => '请问您用的是有线扫码枪还是无线扫码枪呀？我按对应方式给您说步骤~',
    },
  },
  {
    sceneId: '上传失败报错',
    matches: (text) => /上传失败|上传不了/.test(text),
    requiredSlots: ['errorText'],
    readyAction: 'handoff',
    handoffReason: () => '已获取上传失败报错提示，需人工进一步核查',
    prompts: {
      errorText: () => '请问上传失败时页面上弹出什么提示了呀？麻烦把报错文字告诉我，或发一张完整报错截图~',
    },
  },
  {
    sceneId: '打印异常排查',
    matches: (text, state) =>
      (state?.progress === '待确认打印故障' ||
        /打印不出|打印不了|打不出|打印空白|点打印.{0,8}没反应/.test(text)) &&
      !/无法开机|开不了机|不通电|按电源键没反应|医嘱|签名|诊疗项目|其他软件|别的软件|其他文档|别的文档/.test(
        text,
      ),
    requiredSlots: ['docType', 'preview', 'errorText'],
    readyAction: 'handoff',
    handoffReason: () => '打印单据、预览与报错信息已核对完毕仍无法打印，需人工排查',
    prompts: {
      docType: () => '请问您是要打印处方、收费单、小票还是其他单据呀？',
      preview: () => '请问在光谱云诊里点打印后，能看到打印预览吗？',
      errorText: () => '请问点打印后页面有没有弹出报错提示？方便把提示文字或完整截图发给我看看~',
    },
  },
];

/**
 * 槽位驱动的统一追问规划器：
 * 1. 已满槽位 & 已问槽位（askedSlots）硬拦截，杜绝重复提问；
 * 2. 结合 state 与 visualTrail.at(-1) 生成 1~2 项已确认事实承接，每次只问优先级最高的 1 个缺失槽；
 * 3. 满槽或已问完仍卡死时，按规则直接返回 handoff 并附带完整槽位摘要。
 */
export function planNextQuestion(
  text: string,
  state?: SessionDiagnosisState,
  candidateAsk?: string,
): PlannedQuestionResult {
  const clean = text.replace(/\s+/g, '');
  const isGsp = /验收记录|gsp/i.test(clean);
  const candidateSlots = candidateAsk ? inferSlotsFromQuestion(candidateAsk) : [];
  const textStatus = extractTextDocumentStatus(clean);
  const hasEffectiveSlot = (slot: SlotKey): boolean =>
    hasSlot(state, slot) || (Boolean(textStatus) && (slot === 'billStatus' || slot === 'orderStatus'));
  const lastVisual = state?.visualTrail?.at(-1);
  const hasRealError = Boolean(
    (state?.errorText && !/^无报错/.test(state.errorText)) ||
      lastVisual?.errorText ||
      lastVisual?.popupErrorText,
  );
  const isFollowUpTurn = Boolean(
    state?.lastReply || state?.askedSlots?.length || state?.visualTrail?.length,
  );

  // 已有明确上文主题时，客户发“怎么弄呢/怎么操作呀”类短句，绝不落入泛化 actionGoal 反问
  if (
    candidateSlots.includes('actionGoal') &&
    Boolean(
      state?.workflowId ||
        state?.goal ||
        state?.module ||
        state?.page ||
        state?.lastReply ||
        state?.visualTrail?.length,
    ) &&
    /^(?:那|这个|这|请问|老师)?(?:怎么|咋|如何)(?:弄|操作|办|处理|搞|设置|用)(?:呢|呀|啊|吗|嘛)?[？?。！!]*$/.test(clean)
  ) {
    return {
      action: 'skip',
      reason: '已有明确上文主题，抑制泛化 actionGoal 反问',
      suppressedSlot: 'actionGoal',
    };
  }

  const matchedRule = slotRules.find((rule) => rule.matches(clean, state));
  if (matchedRule) {
    // 视觉或文本已识别明确报错（如“没找到可用的打印机”）时，跳过机械单据类型/打印预览盘问，直接交回主流程按报错排障
    if (matchedRule.sceneId === '打印异常排查' && hasRealError) {
      return {
        action: 'skip',
        reason: '视觉或文本已识别明确打印报错，跳过机械单据/预览追问直接排障',
        suppressedSlot: 'docType',
        sceneId: matchedRule.sceneId,
      };
    }

    const anySlotAlreadyKnownOrAsked = matchedRule.requiredSlots.some(
      (s) => hasEffectiveSlot(s) || hasAskedSlot(state, s),
    );
    // 当有候选标准追问且当前无任何已知/已问槽位冲突时，原样透传以保持已有单轮标准追问与精确跟进匹配
    if (candidateAsk && !anySlotAlreadyKnownOrAsked) {
      return { action: 'passthrough', question: candidateAsk, slot: candidateSlots[0] ?? matchedRule.requiredSlots[0] };
    }

    const missingUnasked = matchedRule.requiredSlots.filter(
      (s) => !hasEffectiveSlot(s) && !hasAskedSlot(state, s),
    );

    if (missingUnasked.length === 0) {
      if (matchedRule.readyAction === 'handoff') {
        const baseSummary = buildSlotSummary(state);
        const summary =
          textStatus && !baseSummary.includes(textStatus)
            ? [baseSummary, `单据状态：${textStatus}`].filter(Boolean).join('，')
            : baseSummary;
        return {
          action: 'handoff',
          reason: matchedRule.handoffReason?.(state) ?? '关键排查槽位已核对完毕，需人工进一步核实',
          sceneId: matchedRule.sceneId,
          summary,
        };
      }
      return {
        action: 'skip',
        reason: `场景 ${matchedRule.sceneId} 必需槽位已齐备或已追问，跳过重复追问`,
        suppressedSlot: matchedRule.requiredSlots[0],
        sceneId: matchedRule.sceneId,
      };
    }

    const nextSlot = missingUnasked[0];
    const body = matchedRule.prompts[nextSlot]?.(state) ?? GENERIC_SLOT_PROMPTS[nextSlot];
    if (body) {
      const ack = buildConfirmedAck(state, nextSlot);
      const question = ack ? `${ack}，${body}` : isFollowUpTurn ? body : `老师您好，${body}`;
      return { action: 'ask', question, slot: nextSlot, sceneId: matchedRule.sceneId, ackPrefix: ack };
    }
  }

  if (!candidateAsk) {
    return { action: 'passthrough' };
  }

  if (candidateSlots.length > 0 && !(isGsp && candidateSlots.includes('terminal'))) {
    const remaining = candidateSlots.filter((s) => !hasEffectiveSlot(s) && !hasAskedSlot(state, s));
    if (remaining.length === 0) {
      return {
        action: 'skip',
        reason: `槽位 ${candidateSlots.join('/')} 已确认或已追问，抑制重复追问`,
        suppressedSlot: candidateSlots[0],
      };
    }
    if (remaining.length < candidateSlots.length) {
      const nextSlot = remaining[0];
      const body = GENERIC_SLOT_PROMPTS[nextSlot];
      if (body) {
        const ack = buildConfirmedAck(state, nextSlot);
        const question = ack ? `${ack}，${body}` : isFollowUpTurn ? body : `老师您好，${body}`;
        return { action: 'ask', question, slot: nextSlot, ackPrefix: ack };
      }
    }
  }

  return { action: 'passthrough', question: candidateAsk, slot: candidateSlots[0] };
}

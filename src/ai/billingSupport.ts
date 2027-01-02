import { discountDebtSteps, mentions, partialSteps, repriceAction, refundAction, resumeTerms } from '../domain/supportPolicy.js';
import { billingFacts, mixedRefund } from '../domain/billingProgress.js';
import { resumeDispensing, zeroItemRefund } from '../domain/confirmedRules.js';
import { refundImpact } from '../domain/traceProgress.js';
import { workflowHit } from '../domain/workflows.js';
import type { KnowledgeBaseRetriever } from '../kb/retriever.js';
import type { SessionDiagnosisState } from '../store/memoryStore.js';
import type { VisionAnalysis } from './vision.js';
import { confirmedRefund } from './confirmedOperations.js';

export const billingFlow = '收费单排障';
const faq = '七鱼官方常用语知识库.xlsx[七鱼官方常用语]';
const chapters = {
  replenish: ['手动入库如何操作？可以录入哪些信息？', /采购入库.*完成入库/],
  stockMatch: ['收费时提示“库存不足”，但库存信息里明明有这个药的库存，怎么回事？', /规格[\s\S]*生产厂家/],
  split: ['[药房] 药房菜单分次发药', /分次发药[\s\S]*单个药品/, faq],
  hold: ['待付款的患者如何处理？挂单操作如何进行？', /挂单[\s\S]*右下角[\s\S]*欠费[\s\S]*还款/],
  prescription: ['[操作小视频] 已收费该如何修改处方？', /退费[\s\S]*重新收费[\s\S]*问诊[\s\S]*保存/, faq],
  reopen: ['已经发药了的处方还能修改吗', /重新收费[\s\S]*待收状态[\s\S]*问诊/, '会话高频补充问题.docx'],
  executed: ['[问诊] 未收费怎么不能修改处方', /已经执行[\s\S]*不能直接修改/, faq],
  visit: ['[操作小视频] 有多条接诊记录如何打印历史的处方和病历？', /问诊[\s\S]*搜索患者[\s\S]*历史就诊记录/, faq],
  usage: ['成药处方可以开什么类型的药品？系统默认用法用量有什么特点？', /问诊[\s\S]*用法用量编辑栏/],
  cost: ['数据权限', /库存信息[\s\S]*进价[\s\S]*仅管理员可见/, '光谱云诊系统操作手册.docx'],
  staff: ['[打印] 审核、调配、核发人员怎么打印', /药房[\s\S]*发药人[\s\S]*调配人[\s\S]*审核人/, faq],
  manual: ['[收费] 库存量没减少', /同时发药[\s\S]*手动去药房/, faq],
  stock: ['完成收费之后，库存页面的库存总量没有变化是怎么回事？', /发药记录[\s\S]*变动记录/],
  refund: ['退费退药有哪两种方式？请分别描述操作步骤。', /退费同时退药[\s\S]*药房[\s\S]*退药/],
  retry: ['退费后如何重新收费？', /已退费[\s\S]*右下角[\s\S]*重新收费/],
  price: ['收费单议价如何操作？单项议价和整单议价分别如何操作？', /整单议价[\s\S]*实收/],
  partialPrice: ['[收费] 收取了部分费用整单议价', /全部收费[\s\S]*退费[\s\S]*重新收费[\s\S]*整单议价/, faq],
  limit: ['[收费] 为什么不能整单议价', /收费设置[\s\S]*还没收过任何费用/, faq],
  issue: ['医生接诊完成后如何进行收费？如何同时发药？', /同时发药[\s\S]*完成收费/],
  debt: ['如何开启允许欠费功能？欠费后药品能否正常发药？如何还款？', /允许欠费[\s\S]*还款单据/],
  ledger: ['如何查看收费/退费记录？收费看板有哪些筛选功能？', /收费看板[\s\S]*全部类型/],
  change: ['已收费的记录是否可以修改', /无法直接修改[\s\S]*退费/, '会话高频补充问题.docx'],
} as const;
export type BillingChapter = keyof typeof chapters;
type Chapter = BillingChapter;
export function billingEvidence(index: KnowledgeBaseRetriever, key: Chapter, min: number) {
  const [title, evidence, source] = chapters[key];
  return workflowHit(
    index,
    { id: billingFlow, title, evidence, source, matches: () => false, boundary: '仅核对原单当前步骤' },
    min,
  );
}
export function billingScreen(v?: VisionAnalysis) {
  return v && !v.conflict && v.stepTransition !== 'unrelated' && /^(收费单|药房|零售收费)$/.test(v.page ?? '')
    ? v.state?.replace(/(?:未见|未显示|没有显示|看不到|未标注|无)(?:明显|明确|任何|“|「|【|的|标记|标签|状态|[:： ])*(?:已退费|已发药|已退药|已收费|待发药)(?:或(?:已退费|已发药|已退药|已收费|待发药))*/g, '')
    : undefined;
}
const guide = (text: string, ...sources: Chapter[]) => ({ text, sources });
const priceGuide = '整单议价只适用于还没收过钱的单。先在【管理】→【收费设置】核对是否允许整单议价。未收款时选中待收单，打开收费弹窗点【整单议价】，输入总价或折扣，点【确定】后核对实收。';
const priceTotal = '还没收款的话，不用逐项改。在收费弹窗点【整单议价】，直接输入总价或折扣。';
// R10 的操作依据只绑定到本分支，不能授权其他场景或模型生成的重新发药建议。
const conditionalResume =
  '如果这笔还没退费，回【药房】打开原单，核对刚退回的药品和数量，重新发药即可。已退费或已经重新发过的，先别再发。';
const resumeGuide = (confirmed: boolean) => ({
  ...guide(confirmed ? resumeDispensing : conditionalResume, 'refund', 'manual', 'split'),
  confirmedRule: resumeDispensing,
  ...(confirmed ? {} : { slot: 'resumeDispensing' }),
});
const stop = (
  reason: string,
  notice = '先保留原单，不要重复收款、退费或发药。我请同事核对原单状态后再继续。',
) => ({ reason, notice });
export const noRefundForStock = '不用退费。补足这款药的库存后，回【药房】选原单，只勾选还没发的药品发药。';
const repay =
  '在【收费】左侧选【欠费】，找到对应患者，点右下角【还款】。只勾选本次要还的单据，核对未还金额和实际收款后再确定，别另开收费单。';
const checkIssue = '先到【药房】核对原单，这项药品显示已发药、未发药，还是已退药？';
const disabledRefund =
  /退费(?:按钮|这里|这|那个|那里|这个|键|是|的|怎么|为|现在|一直|变成|变|了|都|显示|呈|[（(]){0,6}(?:灰|置灰|不可|无法|点不|不能点|按不|禁用|不让点)|(?:点不了|点不动|不能点|无法点击|无法点|禁用|灰色的)退费/;
const refundSteps =
  '在【药房】选这张已发原单，点右下角【退药】，只勾实际退回的药品和数量，点【确定】。再回【收费】选原单，点【退费】，核对项目和金额后确定。';
// 只使用当前原单的明确状态，灰色控件只决定指导路径，不代表交易已完成。
export function billingOperation(text: string, session?: SessionDiagnosisState, v?: VisionAnalysis) {
  const t = text.replace(/\s/g, '');
  const screen = billingScreen(v) ?? '';
  const err = v?.popupErrorText || v?.errorText || '';
  const controls =
    v?.disabledOrMissingControls?.filter((x) => !/缺失|没有|未显示|找不到|未见/.test(x)).join(' ') ?? '';
  const info = t + ' ' + screen + ' ' + err;
  if (
    session?.trace ||
    session?.askedSlots?.includes('paymentResult') ||
    v?.conflict ||
    v?.stepTransition === 'unrelated' ||
    v?.issueType === 'system_bug' ||
    (v && !/^(?:收费单|零售收费|药房|未知)$/.test(v.page ?? '未知')) ||
    /投诉|人工|作废|代办|转账|账户|验证码|微信|支付宝|重复收|多收|扣款|扣钱|原路|到账|退款|支付|失败|异常|没成功|中断|闪退|不一致|对不上|退费中|权限|追[溯朔]|撤销|欠费|挂账|已执行|执行过|收费为0元|另一|换单|其他患者|手机|移动端|平板|app|医保|打印/i.test(
      info + (v?.terminal ?? ''),
    ) ||
    mixedRefund(info) ||
    refundImpact(t) ||
    (err && !/仅未发药|仅退费|已发药.*先退药|先退药再退费|部分收费.*议价/.test(err))
  )
    return;
  const disabled =
    disabledRefund.test(t) ||
    /先退药再退费|已发药.*先退药|仅未发药/.test(err) ||
    (/收费单|零售收费/.test(v?.page ?? '') &&
      /退费/.test(controls) &&
      !/重新收费|退费记录/.test(controls) &&
      (!t || /退|点不|灰色|这里|怎么|这个/.test(t)));
  const result = billingFacts(session?.billing, t || (disabled ? '退费' : ''), screen);
  if (result?.conflict || result?.state.executed || result?.state.payment === 'owed') return;
  const { payment, medicine, task } = result?.state ?? {};
  if (
    payment === 'partial' &&
    /实际没收|还没付|未付款|已付清|已经付了|不想收|不能收|不补收|不同意|拒绝|钱已收|收了两次/.test(info)
  )
    return stop(
      '实收流水和应补金额未核实',
      '先别再收款。请保留原单，我请同事核对实际支付和系统流水，避免重复收款。',
    );
  if (
    session?.billing?.task === 'refund' &&
    (medicine === 'returned' || /已(?:经)?退药/.test(t)) &&
    /还是点不了|还是灰色|仍然不能|仍点不了/.test(t)
  )
    return stop(
      '退药后退费仍被禁用，需核实原单可退范围',
      '药品已经退回，不要再退。请保留原单，我请同事核实剩余项目是否可退。',
    );
  if (disabled && /未发药|没发药|尚未发药|已(?:经)?退药/.test(info) && !medicine) return;
  if (
    payment === 'refunded' &&
    medicine !== 'issued' &&
    /重新收|重收/.test(t) &&
    !/灰色|不能|点不|没有|无法/.test(t)
  )
    return guide(
      '退费已经完成，药品未发或已退回后，在【收费】选原单，点右下角【重新收费】。回到待收再改价，不用新开单。',
      'retry',
      'refund',
    );
  if (payment === 'refunded' && disabled)
    return guide(
      '这笔已显示退费，不要再点退费。原单有药品时到【药房】查看退药记录，避免重复退药。',
      'refund',
    );
  const retailRefund = /现金结账.*不能退费|零售.*不能退费/.test(t) && (!v || v.page === '零售收费' || (v.page === '未知' && v.module === '收费与药房'));
  if (
    session?.billing?.task === 'refund' &&
    /^(?:怎么退|咋退|如何退)[?？。]*$/.test(t) &&
    !payment &&
    !medicine &&
    !session.askedSlots?.includes('refundLines')
  )
    return guide(
      '在【收费】选原来的已收单，点右下角【退费】，只勾要退的项目，核对金额后点【确定】。已发药且退费点不了的，先到【药房】退药，再回来退费。',
      'refund',
    );
  if (
    (disabled || retailRefund) &&
    payment !== 'partial' &&
    payment !== 'unpaid' &&
    !/重新收费|重新退费|取消退药|不退了|已执行|退费成功|部分退|无可退|没有可退|诊疗|检查费|服务费/.test(info)
  ) {
    if (medicine === 'returned' || medicine === 'pending' || medicine === 'none')
      return guide(
        '这项不用再退药。回【收费】选中原来的已收单，点【退费】，只勾未退项目。仍是灰色就保留原单，请售后核实可退范围。',
        'refund',
      );
    if (result?.state.simultaneous)
      return guide(
        '已设置退费同时退药时，不要再单独退药。请在【收费】打开原已收单，只处理未退行。按钮仍不可用时保留原单交售后核实。',
        'refund',
      );
    if (retailRefund && !disabled && !medicine)
      return guide('先到【收费】选中这笔已收的零售单，看右下角【退费】。如果药已经发出，且需要分开办理，先到【药房】按实际退回数量退药，再回原单退费。', 'refund');
    return guide(
      medicine === 'issued'
        ? '这笔已发药，先退药再退费。\n' + refundSteps
        : '退费点不了，已发的药先退药，再退费。\n' + refundSteps + '\n未发药或已经退药的，跳过退药这一步。',
      'refund',
    );
  }
  if (
    session?.askedSlots?.includes('billRetry') &&
    /^(?:原单|整单|单据|状态|显示|为)*已退费[。！!]*$/.test(v?.state ?? '') &&
    !/改不了|不能|无法|不行|灰色/.test(t)
  )
    return guide(
      '图里能看到已退费。原单药品未发或已退回后，回【收费】选这张已退单，点右下角【重新收费】，回到待收再改。不要另开新单。',
      'retry',
      'refund',
    );
  if (
    payment === 'partial' &&
    task === 'balance' &&
    !/收费记录|收费看板|查询|发药|退费|退药|收款异常/.test(t)
  )
    return guide('如果是要改价，按这个顺序操作。' + partialSteps, 'partialPrice', 'refund', 'price');
  if (
    task !== 'reprice' ||
    !payment ||
    /不想收|不能收|没收钱|不补收|拒绝|多扣|收费记录|实际没收|还没付|未付款|已付清|不同意/.test(info)
  )
    return;
  if (session?.billing?.task === 'reprice' && !v && /没收完|没收齐|还差|没付完|没结清/.test(t))
    return guide(
      '还没收齐时不要先退费或改价。原单的【全部收费】只收剩余部分，已收金额不要再收。',
      'partialPrice',
      'refund',
    );
  if (
    !v &&
    !/收费|收齐|收完|实收|余款|剩下|下一步|怎么|然后|议价|改价|优惠|退药|退费|折扣|打折|已收|哪里/.test(t)
  )
    return;
  if (payment === 'partial' && mentions(info,['退药成功','已退药','退费了','已退费','试过','收不了','点不动','还是不行']))
    return stop('部分收费改价受阻，核实原单收退流水');
  const action = repriceAction({payment,medicine,simultaneous:result?.state.simultaneous},
    session?.billing?.payment, mentions(t,['灰色','点不','不行','没有按钮']));
  if (action) return payment === 'unpaid' ? guide(action,'price','issue') : guide(action,'partialPrice','refund','price');
}

// 有明确上下文时优先做只读核对。不能只凭截图推定资金到账、已退药或已上传。
export function billingRecovery(text: string, session?: SessionDiagnosisState, v?: VisionAnalysis) {
  const t = text.replace(/\s/g, '');
  if (
    v?.conflict ||
    v?.stepTransition === 'unrelated' ||
    v?.issueType === 'system_bug' ||
    /转人工|投诉|远程|密码|验证码|换单|另一笔|另一张|换个问题|另一个问题|另外|换个患者|帮我改|作废/.test(t)
  )
    return;
  const seen = (name: string) => session?.askedSlots?.includes(name);
  const screenError = v?.popupErrorText || v?.errorText || '';
  const ask = (slot: string, text: string, ...sources: Chapter[]) => ({ ...guide(text, ...sources), slot });
  if (/退费撤回|撤回退费|撤销退费/.test(t))
    return stop('需核对退费进度，不能再次发起退费','先别再点退费。请保留原单和退费记录，我请售后核对这笔退费的进度和能否撤回。');
  if (/实收/.test(t) && /仍.{0,4}未收费|还.{0,4}未收费/.test(t))
    return stop('实收与收费状态待核实','先别再点收费。请保留原单和支付记录，我请同事核对这笔是否已经收款。');
  if (!screenError && /重新收费/.test(t) && /没找到|没有|找不到|没弹|未弹/.test(t) &&
      /未退费项目|部分退费|已退[￥¥]?\d|已退费标签/.test(t + (v?.state ?? '')))
    return ask('billRetry','先别再退或另开单。请在【收费】选中原单，核对需要改的项目哪些已退费、哪些还没退，药品是否未发或已退回。都符合仍看不到【重新收费】，请保留原单交售后核实。','refund','retry');
  if (seen('refundMode') && !screenError && !v) {
    if (/^(?:显示|写的是|是)?(?:退费)?同时退药[。！!]*$/.test(t))
      return guide(
        '这是同步办理方式。先确认药品实际已退回且未单独退药，核对原单项目和可退数量。若仍提示没有可退费的项目，先保留原单交售后核实，不要再单独退药。',
        'refund',
      );
    if (/^(?:显示|写的是|是)?仅退费[。！!]*$/.test(t))
      return guide(
        '仅退费时，先看【药房】的原单。已退药的不要再退。确认药品实际退回且系统尚未退药，才在【药房】核对【退药】项目和数量，完成后回【收费】查看可退范围。',
        'refund',
      );
  }
  const refundError = /没有可退费的项目|无可退项目|没有可退项目/;
  const interrupted =
    /收款|收费|付款|支付/.test(t) &&
    /中途|一半|收款时|付款时|支付时/.test(t) &&
    /消失|闪退|退出|关闭|断开/.test(t);
  const checking = seen('paymentResult') || seen('paymentLedger');
  if (
    interrupted ||
    (checking &&
      ((v && /收费单|零售收费/.test(v.page ?? '')) ||
        /收款|收到|没收|已收|未收|付款|流水|到账|扣款|交易|待收|收费|查账|账单|没了|不见了|不确定|查不到|不清楚|不知道|没有|没看到|对不上|查哪里|哪里查|在哪看|怎么查|^有$|^已付|^没付|^付了/.test(
          t + screenError,
        )))
  ) {
    if (
      /扣款|扣了|不一致|对不上|重复收|重复扣|支付中|处理中|退款|退费|已付.*待收|待收.*已付/.test(
        t + screenError,
      )
    )
      return stop(
        '中断后涉及扣款或交易状态冲突，需对照支付流水和原单',
        '先别再收款或发药。保留原单和交易结果，我请同事核对原单与实际收款是否一致。无需发送付款码或完整交易号。',
      );
    if (
      checking &&
      /^(?:已经|已)?(?:收到了|已收款|收款成功|收到钱了|确认收到|到账了|已到账|两边都已收)[。！!]*$/.test(t)
    )
      return guide(
        '已确认收到款，先不要再收。请在【收费看板】按日期核对本次收款记录，再回【收费】看原单。若仍显示待收或记录不符，保留原单交售后核对。',
        'ledger',
        'issue',
      );
    if (
      checking &&
      /^(?:原单)?(?:显示)?待收[，,。]?(?:渠道|实际|也|确实|确认)*(?:未收款|没收到钱|没有收款)[。！!]*$/.test(
        t,
      )
    )
      return guide(
        '原单仍待收，先在【收费看板】核对同一时间有无流水。如果两边都确认未收款且没有处理中交易，再回【收费】选原来的待收单核对，别新开单。',
        'ledger',
        'issue',
      );
    if (checking && (seen('paymentLedger') || !/在哪|哪里|怎么查|如何查/.test(t)))
      return stop(
        '收款中断且支付结果未核实，需对照原单流水',
        '收款窗口消失不能证明收款失败。先不要重收，也别另开单。我请同事核对原单和实际收款记录。无需发送付款码或完整交易号。',
      );
    if (checking)
      return ask(
        'paymentLedger',
        '电脑端回到工作台，左下角点【收费看板】，选交易当天，查看下方【收费/退费记录】。先别重收。这里能找到同一笔收款吗？',
        'ledger',
      );
    return ask(
      'paymentResult',
      '先不要再次收款。电脑工作台左下角打开【收费看板】，按日期查看【收费/退费记录】，再对照原单状态和实际收款结果。只需说明两边是否一致，不用发付款信息。能确认这笔款已收到吗？',
      'ledger',
    );
  }
  // 兼容旧会话记录的发药勾选问题。
  if (seen('dispenseLock') && !v && /^(?:那|还)?(?:需要|用|要|要不要|需不需要)退费[吗嘛呢?？]*$/.test(t))
    return guide(noRefundForStock, 'replenish', 'manual', 'split');
  const saleTrace =
    session?.trace?.task === 'sale' ||
    seen('traceSettlement') ||
    (/追[溯朔索]码/.test(t) && /漏|忘|补采|补扫|没扫|未扫/.test(t));
  const screen = billingScreen(v) ?? '';
  if (saleTrace && /欠费|挂账/.test(screen) && !/筛选|标签|未欠费|没欠费|已还款|按钮|是否|如果/.test(screen))
    return stop(
      '追溯补采界面有欠费状态，需核实单据结算及发药记录',
      '截图涉及欠费。先不要为了补码还款、退费或重复发药。请保留原单和原包装码，我请同事核实结算与采集状态。',
    );
  if (saleTrace && /欠费|挂账|欠款/.test(t) && !/没有欠费|不是欠费|未欠费|已经还款|没欠费|取消欠费/.test(t)) {
    if (/如果|假如|是否|是不是|有没有|欠费吗/.test(t))
      return guide(
        '先确认原单的实际结算状态。欠费和发药是两件事，漏扫不影响正常发药扣库存。先别重复发药或收款。原单显示欠费、已收还是待收？',
        'debt',
      );
    return stop(
      '漏扫涉及欠费或挂账，需核对原单结算、发药及采集记录',
      '这笔涉及欠费。若已正常发药，漏扫不影响库存扣减。不要为补码先还款、退费或重复发药。请保留原单和实际售出药盒的原码，不用发送完整码。我请同事核实原单补采方式。',
    );
  }
  const receipt = /医保(?:订单|结算)撤销成功/.test([t, v?.state, screenError].join(' '));
  if (receipt && !saleTrace && !/未成功|没有成功|失败|重复扣款|未到账/.test(t + screenError))
    return ask(
      'refundReceipt',
      '“医保订单撤销成功”只说明医保撤销这一步。回【收费】看原单的项目，已退费的不要重复退。再到【收费看板】按日期查退费记录，实际到账以原支付渠道为准。',
      'refund',
      'ledger',
    );
  if (seen('refundReceipt') && /退费成功|退成功|退完|成功了吗|算退|退好|是退费/.test(t))
    return guide(
      '只凭这条提示还不能确认。请在电脑工作台左下角打开【收费看板】，按日期核对【收费/退费记录】的项目和金额。实际退回还要核对原支付渠道，记录不符先别重复操作，请售后核实。',
      'ledger',
    );
  if (session?.trace || seen('traceSettlement') || /追溯码|医保|扫码|上传|到账|扣款|退款|支付/.test(t))
    return;
  if (/^(?:在)?(?:零售)?收费(?:页面|界面|单|页)(?:上)?(?:显示)?已退费[了。！!]*$/.test(t))
    return ask(
      'refundReceipt',
      '页面的“已退费”是系统记录，不能证明款项已到账，也不代表药品已退回。核对款项看【收费看板】和原支付渠道，核对退药看【药房】原单。',
      'ledger',
      'refund',
    );
  const detail = t + ' ' + screen;
  const resume = seen('resumeDispensing') && session?.lastReply === conditionalResume &&
    (/^(?:没有|没|已|未|已经|还没|还没有)退费了?[。！!]*$/.test(t) || (!t && /已退费|未退费/.test(screen)));
  const checkingReturn = seen('returnStatus') && session?.lastReply?.includes('点过退药还要核对结果') &&
    /已退药|退药成功|已退费|退费中/.test(t) && !/怎么退费|我要退费/.test(t);
  if (resume || checkingReturn || mentions(t, resumeTerms)) {
    const facts = billingFacts(session?.billing ?? { task: 'refund' }, t, screen);
    const returned = facts?.state.medicine === 'returned' ||
      /退了药|药房里?退的.{0,6}药|已(?:经)?退药|退药成功|退过药|药房退药了/.test(detail);
    if (!returned && !resume && /(?:点|按|摁)(?:击)?了.{0,3}退药/.test(t)) {
      if (screenError || /已退费|退费中|已发药|已出库|已交付|已重新发|部分|失败/.test(detail + (v?.state ?? '')))
        return stop('退药后重发需核实原单进度');
      return ask('returnStatus','先别再退费或发药。点过退药还要核对结果，请看【药房】原单是否已退药，以及【收费】原单是否已退费。','refund','manual');
    }
    if (checkingReturn && !returned) return stop('退药恢复条件未确认，需核实原单记录');
    if (returned || resume) {
      if (!facts || facts.conflict || screenError ||
          /部分|已(?:经)?发药|已(?:经)?重新发|已出库|已交付|退费中|退费成功|已(?:经)?退费|退完费|退了费|(?<!没|没有|未)退费了|未退药|没(?:有)?退药|没退成功|欠费|筛选|列表|不确定|如果|权限|失败|未选中|另一单|不同单/.test(detail) ||
          (facts.state.payment && facts.state.payment !== 'paid') || session?.billing?.payment === 'refunded')
        return stop('退药恢复条件不明确或已退费，核对原单和发药记录');
      return resumeGuide(/未退费|没(?:有)?退费/.test(detail));
    }
  }
  if (seen('refundReceipt') && /去药房|查退药|看退药|查药房|^\d{1,2}月/.test(t))
    return guide(
      /^(?:[1-9]|1[0-2])月/.test(t)
        ? '把日期范围选到对应年份的' + t.match(/^\d+月/)![0] + '，按药名和原单日期查退药记录。有退药记录就不用再退。'
        : '在【药房】按原单日期找到同一笔，先核对发药、退药记录和数量。有退药记录就别重复退。',
      'refund',
      'stock',
    );
  if (mixedRefund(t + ' ' + screen) && !/欠费|已执行|还款/.test(t + screen))
    return {
      slot: 'refundLines',
      ...guide(
        '已退的项目不用再退。只处理未退行。已发药的先到【药房】选原单点【退药】，只勾实际退回的药，再回【收费】退费。未发药或已退药的直接办理退费。已执行的诊疗项目先保留。',
        'refund',
      ),
    };
  if (seen('refundLines') && /^(?:怎么退|咋退|如何退|怎么操作|下一步|退不了)[？?。]*$/.test(t))
    return guide(
      '在【收费】选原单，打开【退费】只查看未退行。勾选可退项目，填本次退的数量，核对金额后点【确定】。药品不能勾选时，先到【药房】办理退药。已执行项目请先保留。',
      'refund',
    );
  // R09 项目本身免费与只把实收改为零分开处理。保留明细不代表退费失败。
  const selectedZero = /已收费/.test(screen) && !/多行|多项|筛选|列表|未选中/.test(screen) &&
    /(?:选中|当前)(?:的)?(?:项目|诊察费)(?:金额|单价)?[为：:\s]*[￥¥]?0(?:\.0+)?(?![\d.])/.test(screen);
  const zero = selectedZero || /(?:零|(?<![\d.])0(?:\.0+)?)元(?:的)?项目|(?:项目|收费|单价|诊察费)(?:金额)?(?:为|是|改成|改为|[：:])?(?:零|0(?:\.0+)?)元/.test(t);
  const zeroFollow = seen('refundZero') && (!session?.lastReply || /零元|应退 0 元/.test(session.lastReply));
  if ((zero && /退费|退完/.test(t)) || zeroFollow) {
    if (screenError || /退费失败|退费不成功|退费中|提示.*未退费|仍显示未退费/.test(detail))
      return stop('零元项目有退费错误或状态未更新，核实原单记录');
    if (/实收|部分收费|未收费|待收|欠费|已执行|退药|药品|另一个|其他项目/.test(detail)) return;
    if (/已退费|退费成功|退完了/.test(detail) && !/是否|如果|不是|有没有|筛选|列表/.test(detail))
      return guide('零元项目退完费仍会保留记录。已退费的项目不用再退。', 'refund', 'ledger');
    if (/没反应|没有退费|挂在|已经点过|点了确定|还在|仍在|还显示|记录还/.test(t))
      return guide('零元项目退完费，原单仍会保留记录。先别重复点。到【收费看板】按日期查【退费记录】，有这一项就退好了。没有记录请保留原单让售后核实。', 'refund', 'ledger');
    if (zeroFollow && /应退(?:金额)?[：:]?\s*[￥¥]?0(?:\.0+)?(?![\d.])/.test(screen))
      return ask('refundZero', '图里应退 0 元。只选了这个零元项目、还没提交的话，点一次【确定】。退完后记录仍会保留。', 'refund');
    if (zero && /退费/.test(t))
      return ask('refundZero', zeroItemRefund + '在【收费】打开原已收单，点【退费】，只勾这项，核对后点【确定】。已退费的不用再退。', 'refund', 'ledger');
  }
  if (!screenError && !/手机|移动端|平板|小程序|app/i.test(t)) {
    if (!v && /已(?:经)?确认收费/.test(t) && /能取消|可以取消/.test(t) &&
        !/已发药|已退|欠费|部分|已执行|支付|扣款|医保|撤销|失败|记录|打印|设置|同时发药|挂单/.test(t))
      return ask('billCheck','先不要再次收费或改设置。您是要退掉这笔费用，还是修改后重新收费？请先核对原单有没有已发药或已执行的项目。','refund','retry');
    if (/^处方单[：:]?.*(?:调配|审核).*发药/.test(t) && !/代签|补签|修改历史/.test(t))
      return ask(
        'staffPrint',
        v && /调配|核发|审核/.test(v.summary) ? '图里是处方单底部的经办人栏。先到电脑端【药房】按实际经办人选择审核人、调配人和发药人，再看打印预览。' : '处方打印时经办人姓名空白，可以到电脑端【药房】核对发药人、调配人和审核人。',
        'staff',
      );
    if (seen('staffPrint') && /没.*显示|空白|编辑名字|姓名/.test(t))
      return guide(
        /名字|姓名/.test(t)
          ? '发药和调配请按实际经办人在电脑端【药房】核对人员选择。医生姓名请先核对接诊记录，不要代签或改动历史记录。'
          : '如果已经选好人员，先看处方打印预览。预览里连栏目都没有，就检查当前的处方打印模板，不要重复发药。',
        'staff',
      );
    if (/^(?:已|已经)收费了[。！!]*$/.test(t) && !session?.billing && !session?.askedSlots?.length && !v)
      return ask(
        'billCheck',
        '已收费的原单先别重复收。您下一步是要发药、核对采码情况，还是要修改单据？',
        'issue',
      );
    if (!/已执行|已发药|部分|欠费|挂账|未退药|还没退药|没退费|未退费|失败/.test(t + screen)) {
      if (/(?:退费退药|退药退费)(?:完成|成功|了)?后.{0,6}(?:重新|从新)(?:开药|开方|开处方)/.test(t) &&
          !/退费中|退药中|没退|未退|不成功|重新发药|医保|另一单|新患者|撤销/.test(t+screen))
        return guide('先核对原单，确认需要修改的项目已退费、药品已退回后，不用重复退。在【收费】选这张原单，点【重新收费】，回到待收后再修改。','retry','refund','change');
      if (/退费退药后.*修改|整单退费后.*(?:重新收|重收)|费用有误.*退费.*重新收费/.test(t))
        return ask(
          'billRetry',
          '在【收费】选原单。已完成退费退药的，直接点右下角【重新收费】，回到待收后修改。还没退的，已发药品先到【药房】退药，再回【收费】退费。未发药的不用退药。',
          'retry',
          'refund',
          'change',
        );
      if ((seen('billRetry') || seen('retryButton')) && /重新问诊|接诊/.test(t))
        return guide(
          '这里要找的是原来的收费单。先别新建问诊。在【收费】核对需修改的项目是否都已退费，药品是否未发或已退药。状态都符合但仍没有【重新收费】时，请保留原单交售后核实。',
          'retry',
          'refund',
        );
      if (seen('retryButton') && /^退了[。！!]*$/.test(t))
        return guide(
          '原单已退费且药房已退药后，到【收费】选原单点【重新收费】。如果只退了药，先在【收费】完成该项退费。别重复退药。',
          'refund',
          'retry',
        );
      if (seen('billRetry') && /这里吗|要重新收|不能重新收|无法重新收/.test(t))
        return ask(
          'retryButton',
          '不用重新接诊或开新单。回【收费】选已退费的原单，点右下角【重新收费】。如果按钮不可用，先看药品行，已发但还没退回的药品先去【药房】办理退药。',
          'retry',
          'refund',
        );
      if (/药房.*退[的了]?.{0,4}药.*退费/.test(t) && /还能|能再|没法|可以/.test(t))
        return guide(
          '可以。药房退药后，如果这项已收、还没退费，回【收费】打开原单，点【退费】，只选刚退的药品，核对后确定。',
          'refund',
        );
    }
  }
  if (
    !screenError &&
    !v &&
    (seen('staffField') || seen('staffGoal') || seen('staffPurpose') || /发药人|调配人|审核人/.test(t))
  ) {
    if (/手机|app|移动端/i.test(t) && (seen('staffField') || /发药人|调配人|审核人/.test(t))) {
      if (seen('staffPurpose') || /只用手机|只有手机|必须.*手机|手机.*找不到/.test(t))
        return stop(
          '需核实移动端发药人员字段的版本和权限',
          '手机端这个人员字段的位置还需核实。请先保留原单，不用再发药。我请同事核实当前版本是否支持。',
        );
      return ask(
        'staffPurpose',
        '手机端这个字段的位置还不能确认。如果是处方打印时人员栏空白，电脑端可在【药房】核对发药人、调配人和审核人。无需重新发药。您要查原单经办人，还是让处方打印出姓名？',
        'staff',
      );
    }
    if (/处方|打印|签名|签字/.test(t) && !/修改历史|冒签|代签|删除|补签/.test(t))
      return guide(
        '处方打印的人员栏要先在【药房】核对发药人、调配人和审核人。请按实际经办人员选择，再看打印预览。无需重新收费或发药。',
        'staff',
      );
    if (seen('staffPurpose') && /谁发|经办|查原单|查看记录/.test(t))
      return guide(
        '查原单时先在电脑端【药房】按患者或零售时间找到原单，核对【发药记录】。若看不到经办人，请保留原记录交售后核实字段权限，不要改打印签名。',
        'stock',
      );
  }
  if (
    (seen('refundItem') || seen('refundScope')) &&
    /^(?:原单|显示|药品|药房|已经|已)*(?:已发药|发药了|已发)[。！!]*$/.test(t)
  )
    return ask(
      'refundMode',
      '既然药已发，先在【药房】核对这项有无退回记录，避免重复退。若尚未退回，再看原单退费弹窗底部的说明。写的是“仅退费”还是“退费同时退药”？',
      'refund',
    );
  if (
    (seen('refundItem') || seen('refundScope')) &&
    /已执行|执行了|执行过了/.test(t) &&
    !/没|未|是否|如果|吗/.test(t)
  )
    return stop(
      '已执行项目无可退项，需核对实际执行记录',
      '这项已经执行，请保留执行记录，不要直接撤销或重复提交。我请同事核对实际执行和可退范围。',
    );
  if (!v && refundError.test(t) && !seen('refundItem'))
    return ask(
      'refundItem',
      '先不要重复提交。请在【收费】核对原单是否已收、已退费。药品另查【药房】是否已发或已退药，诊疗项目看是否已执行。要退的是药品还是诊疗项目？',
      'refund',
    );
  const itemType = /^(?:是|只有|要退的是)?(?:药品|药|诊疗项目|项目|检查项目)[。！!]*$/.test(t);
  if (
    !seen('refundItem') &&
    !seen('refundCheck') &&
    !seen('refundScope') &&
    !(session?.billing?.task === 'refund' && itemType)
  )
    return;
  if (screenError && !refundError.test(screenError)) return;
  if (
    /不清楚|不知道|都没有|两者都没有|没执行|未执行|没有执行|没发药|未发药|已退药|已退费|没找到|还是不行|没有可退/.test(
      t,
    )
  ) {
    if (seen('refundCheck') || /已退费|还是不行|都核对过/.test(t))
      return stop(
        '可退项目为空，需核实原单已收、已退明细及执行情况',
        '先不要重复提交。请保留原单和无可退项目提示，我请同事核对该项是否已退费、已执行或不在本次可退范围。',
      );
    return ask(
      'refundCheck',
      '先在【收费看板】按日期查这笔收费和退费流水，对照原单该项目。药房退药和收费退费要分开看，先别重复退。现在能找到该项的收款记录或退费记录吗？',
      'ledger',
      'refund',
    );
  }
  if (
    seen('refundCheck') &&
    /^(?:有|没有|没找到|已收|有收款|只有收款记录|有退费记录|查不到)[。！!]*$/.test(t)
  )
    return stop(
      '无可退项目，流水已核对但退费范围仍不明确',
      '先不要重复提交。请保留这笔原单及已核对的流水，我请同事核实项目可退范围。',
    );
  if (itemType)
    return /药/.test(t)
      ? ask(
          'refundScope',
          '请在【药房】找到原单的【发药记录】，只看要退的药品。当前是未发、已发，还是已退药？',
          'stock',
          'refund',
        )
      : ask(
          'refundScope',
          '请在【执行】核对原单该项的记录，先别撤销。项目显示已执行、未执行还是没有对应记录？',
          'refund',
        );
}

export function billingStep(text: string, session?: SessionDiagnosisState, v?: VisionAnalysis) {
  const t = text.replace(/\s+/g, '');
  const prev = session?.billing;
  if (
    session?.trace ||
    session?.askedSlots?.includes('traceSettlement') ||
    v?.conflict ||
    v?.stepTransition === 'unrelated' ||
    v?.issueType === 'system_bug' ||
    /手机|移动端|安卓|小程序|app|投诉|作废|帮我|代办|远程|转人工|密码|账户|零售价|另外|顺便|能否删除|删除|换绑|充值/i.test(
      t + (v?.terminal ?? session?.terminal ?? ''),
    )
  )
    return;
  if (!v && /^(?:谢谢|好的?|知道了|明白了|可以了|解决了|嗯|行了|收到)[。！!]*$/.test(t)) return;
  const operation = billingOperation(text, session, v);
  if (operation) return operation;
  const result = billingFacts(prev, t, billingScreen(v));
  if (!result) return;
  const { task, payment, medicine, executed, simultaneous } = result.state;
  const err = v?.popupErrorText || v?.errorText || '';
  if (
    refundImpact(t) ||
    /扣款|扣钱|原路|到账|重复收|多收了|退费中|退款中|退费失败|退药失败|支付失败|闪退|对不上|收款异常|钱退|退钱|微信|支付宝|交易异常/.test(
      t + err,
    )
  )
    return stop('涉及交易结果或退款影响，需要核实支付记录');
  if (result.conflict)
    return stop(
      '同一轮收费或发药状态冲突',
      '文字或画面中的单据状态不一致。请先不要提交，我请同事核实是否为同一笔单、同一项目。',
    );
  if (v && /执行.{0,6}\d+\s*\/\s*\d+/.test(v.state ?? '')) return;
  if (v && !billingScreen(v) && prev && !/退费|药房|退药|议价|收费/.test(t)) return;
  if (err) return; // 弹窗交给专项排障，不能借用普通操作路径绕过报错
  if (payment === 'owed' && /优惠|议价|减免|抹零|改价/.test(t) &&
      !/不要优惠|不用优惠|不改价|不议价|只想还款/.test(t)) {
    if (executed || v?.hasErrorPopup ||
        /已付清|付过|已经付|已还|已结清|已扣|已收齐|没收钱|未付款|不确定|支付|流水不|已退费|退费中|失败|异常|医保|另一单|换单|挂账|筛选|选项|不是欠费|未欠费|没欠费|已收全款|已收完|已付全款|已付过|已付了|已收款|已收费|欠费0(?![.\d])/.test(t + (v?.state ?? '')))
      return stop('优惠欠费单需核对结算记录');
    return guide(discountDebtSteps,'debt','refund','retry','price');
  }
  // R06 沿用前一轮已核验的议价入口，仍需由调用方重新匹配正式资料。打开弹窗不等于收款。
  if (!v && task === 'price' && prev?.task === 'price' && (!payment || payment === 'unpaid') &&
      !session?.fromStaff && !executed && !medicine && (session?.lastReply === priceGuide || session?.lastReply === priceTotal) &&
      !['已收','收了','收过','实收','欠费','部分','退','没找到','不能','点不了','没有','失败'].some(term=>t.includes(term))) {
    if (t.includes('先点收费') || t.includes('先打开收费'))
      return guide('未收款的单，先点【收费】打开弹窗，点【整单议价】改总价。先别确认收款。','limit','price');
    if (session.lastReply === priceGuide && (t.includes('每项') || t.includes('逐项') || t.includes('单独的项目')))
      return guide(priceTotal,'limit','price');
  }
  if (
    /收款人|导出/.test(t) ||
    (prev && /收费看板/.test(t) && !/退费[^，,。；;！!]*?(?:信息|记录|明细|流水)|查.*退费商品/.test(t))
  )
    return;
  if (
    prev &&
    !/患者|顾客|门店|卖出|零售|费|发药|退款|退药|还款|退了|没发|发了|开了|仅退|执行|药房|议价|单据|原单|已收|待收|已退|药品|药已|没药|没有药|收完|下一步|怎么操作|怎么改|哪里|哪儿|怎么进|在哪|灰色|点不了|没反应|怎么弄|部分|优惠|以后收|不收|补交|设置|不行|没找到|找不到|没有|没有反应|还是|^(是|否|有|没)$/.test(
      t,
    ) &&
    !v
  )
    return;
  if (
    v &&
    /退费/.test(t) &&
    /点不了|灰色|不能点|不可点/.test(t) &&
    !executed &&
    (!payment || payment === 'paid')
  )
    return guide(
      '已发药的先在【药房】选原单退药，再回【收费】办理退费。未发药或已退药的不用再退药。已执行的诊疗项目请先保留。',
      'refund',
    );
  if (/先退药再退费/.test(t) && !executed && (!payment || payment === 'paid'))
    return guide(
      '分开办理时是这个顺序。确认药品实际退回后，先在【药房】核对退药结果，再回【收费】核对原单可退项目。若已同步退药，不要重复办理。',
      'refund',
    );
  if (
    task === 'price' &&
    !payment &&
    (medicine || /收完|收过|收了|已经收|改价|金额|实收|收错|退费|退药/.test(t))
  )
    return guide(
      '改实收只改本次收款额。还没收款时在【收费】用【整单议价】改总价。如果已经部分收费要改价，先在原单点【全部收费】只收余款，再退费退药，点【重新收费】回到待收后用【整单议价】。',
      'partialPrice',
      'price',
      'refund',
      'debt',
      'retry',
    );
  if (task === 'price' && !payment && /收费了|收了钱|收完|已收|收费后/.test(t))
    return guide(
      '这张单可能已有收款。请先在【收费】核对是已收还是部分收费，不要直接议价或再次收款。',
      'limit',
      'issue',
    );
  if (task === 'kind')
    return guide(
      '您说的是患者买的药、供应商的采购单，还是设备或耗材的售后订单？',
    );
  if (/^(?:没(?:有)?退费|没(?:有)?退药|退了没|退了|还没退|已经退了|退好了)[？?。！!]*$/.test(t) && !medicine)
    return guide(
      '请分开核对两处状态。【药房】这项药品已退回了吗？【收费】原单显示已收还是已退费？先不要重复提交。',
      'refund',
    );
  if (task === 'return' && /点不了|不能退|灰色|没反应|退不了/.test(t))
    return guide(
      '先别重复操作。请在【药房】核对原单该项是否已发、是否已经退回。若确实已发且未退，现在是【退药】按钮不可点，还是弹出了具体提示？',
      'refund',
    );
  if (task === 'records')
    return guide(
      '电脑工作台左下角点【收费看板】，选日期，在【收费/退费记录】把【全部类型】筛为退费。先定位这笔流水，再对照原收费单核对商品和数量。',
      'ledger',
    );
  if (task === 'debt' && /还款成功|已还款|已经还了|已结清|还过了/.test(t) && !/没|未|吗|是否|[？?]/.test(t))
    return guide(
      '先别再次还款。请核对【收费】的【欠费】列表和【收费看板】里这笔收款记录，若仍显示欠款，保留原单核实。',
      'debt',
      'ledger',
    );
  if (/一直|仍然|还是不行|试过了|反复|都核对过|已经核对过/.test(t)) return stop('同一收费步骤核对后仍受阻');
  if (payment === 'owed' && task === 'balance' && !/还款|还钱|补交/.test(t))
    return guide(
      '原单已标记欠费。若是以后补交，在【收费】左侧【欠费】里选原单，再点【还款】。若想减免差额，先不要收款，需核实原单能否调整。',
      'debt',
    );
  if (task === 'debt' && /还款/.test(t) && /找不到|没看到|没有|点不了|灰色/.test(t))
    return guide(
      '先回【收费】左侧切到【欠费】，选中对应患者再看右下角。若原单已结清或列表没有这笔单，先核对【收费看板】里的收款记录，别直接再收一次。',
      'debt',
      'ledger',
    );
  if (task === 'debt' && /还款/.test(t) && /未确认|不确定|不知道|扣了|没成功|失败|报错|不清楚|中断/.test(t))
    return stop('还款结果未核实，请核对原单流水');
  if (task === 'debt' || payment === 'owed') {
    if (task === 'debt' && /还款/.test(t) && payment && payment !== 'owed')
      return stop('原单不是明确欠费状态，需核实是否已结清');
    if (
      task === 'debt' &&
      /还款/.test(t) &&
      /还款成功|已还款|已经还了|还过了/.test(session?.lastQuestion ?? '')
    )
      return stop('此前已反馈还款完成，需核对原单记录');
    if (payment === 'owed' && ['refund', 'price', 'change', 'return'].includes(task))
      return stop('欠费单改价或退回，需核对结算和发药记录');
    if (/还款|补交|补缴|怎么还|还钱/.test(t) || (payment === 'owed' && !/发药|出库/.test(t)))
      return guide(repay, 'debt');
    if (/发药|出库/.test(t))
      return guide(
        '允许欠费的单也可以发药。若完成收费时勾选了【同时发药】，药品会正常出库。请先到【药房】查这笔发药记录，已发过就不要再发，还款时也不用再发。',
        'debt',
        'refund',
      );
    return guide(
      '有管理权限时在【管理】→【收费设置】核对是否允许欠费。确认本次要记欠费后，在待收原单点【收费】，选【欠费】，核对是否需要【同时发药】再点【完成收费】。以后从【欠费】列表选原单还款。',
      'debt',
    );
  }
  if (task === 'dispense') {
    if (payment === 'partial')
      return guide(
        '部分收费不代表这项药已发。先看【药房】里的【发药记录】，核实该项状态，别重复收款或出库。',
        'stock',
      );
    if (medicine === 'pending' && (payment === 'paid' || /收费后/.test(t)))
      return guide(
        '这单不需要再收款。先在【药房】找到原单，核对【发药记录】和实物交付情况。确认这项确实未发、未退且需要交付后，由有权限的人员在药房办理发药，再核对出库数量。',
        'manual',
        'stock',
      );
    if (medicine === 'returned' || payment === 'refunded') return stop('原单已退回，需核实是否仍待发药');
    if (medicine === 'issued')
      return guide(
        '这项已发过，请不要再次发药。先在【药房】核对原单发药记录，再到【库存】→【库存信息】打开对应药品，在【变动记录】核对出库数量。',
        'stock',
      );
    if (payment === 'paid' || /收费后/.test(t))
      return guide(
        '已经收费就不要重新收款。' + checkIssue + ' 分次发药时请按这项药品核对。',
        'refund',
        'stock',
      );
    return guide(
      '电脑端打开【收费】，选中待收原单，点右下角【收费】。确认库存足够、尚未发药且本次需要一起发药，再勾选【同时发药】，核对收款方式和金额后点【完成收费】。之后到【药房】核对发药记录，避免重复出库。',
      'issue',
      'stock',
    );
  }
  if (/退了[。！!]*$/.test(t) && !/(药|费|钱)退了/.test(t))
    return guide('您说退了，是药房已退药、收费单已退费，还是两项都完成了？先别重复提交。', 'refund');
  if (executed) {
    const confirmed = confirmedRefund({ text: t, state: session, image: v });
    if (confirmed && 'text' in confirmed)
      return { ...guide(confirmed.text, 'executed', 'refund'), confirmedRule: confirmed.text };
    return stop(
      '项目已执行，需核实实际执行情况及可退范围',
      '这项已执行，不能直接退费。请先保留原执行记录，不要自行撤销已实际完成的项目。我请同事核对该项目的可退范围。',
    );
  }
  if (payment === 'refunded') {
    if (/点不了|灰色|没有按钮|找不到|没反应/.test(t) || medicine === 'issued')
      return stop('原单已退费，但重收入口或退药状态仍需核实');
    if (['change', 'price', 'balance'].includes(task) || /重新收费|重收/.test(t))
      return guide(
        '确认原单需改的项目均已退费，药品未发或已退药后，在【收费】选中已退原单，点右下角【重新收费】。回到待收后再修改，核对实收和发药记录，避免重复收款或发药。',
        'retry',
        'refund',
      );
    return guide(
      '原单已退费就不要再退。涉及药品时请到【药房】单独核对是否已退药，退费记录不能代替退药记录。',
      'refund',
    );
  }
  if (payment === 'partial' && /优惠|不收|改价|以后收|补交/.test(t))
    return stop(
      '部分收费后需核对余款和实际收款',
      '先保留原单，不要重复收款。我请同事核对实收流水和剩余项目。',
    );
  if (payment === 'partial')
    return guide(
      '只收过部分费用时不能直接整单议价。请先在【收费看板】查看这笔原单的实收记录，避免重复收费。',
      'limit',
      'ledger',
    );
  if (task === 'balance' && !payment) {
    if (/哪里|哪儿|怎么进|在哪/.test(t))
      return guide(
        '电脑工作台左下角打开【收费看板】，按日期找这笔收款记录。再回顶部【收费】选中原单，看状态是部分收费、欠费还是已收。先别补收差额。',
        'ledger',
        'debt',
      );
    return guide(
      '应收和实收有差额，不能直接认定是欠费。先别补收或重复点完成收费。请看【收费】里的原单状态，显示部分收费、欠费还是已收？',
      'debt',
      'issue',
    );
  }
  if ((task === 'price' || task === 'balance') && (!payment || payment === 'unpaid')) {
    return guide(priceGuide,'limit','price');
  }
  if (payment === 'unpaid')
    return guide(
      '待收单先核对【收费看板】是否有实际收款记录，没有收款就不要退费。若款已扣但单据仍待收，请不要重复收款。',
      'ledger',
      'refund',
    );
  if (task === 'return' && /未退|还没退费|退费怎么|怎么退费/.test(t) && medicine === 'returned')
    return guide(
      '已退药就不用再退。回【收费】选原单，确认该项已收、未退费且没有已执行项目，再点右下角【退费】核对项目和金额。',
      'refund',
    );
  if (task === 'return')
    return medicine === 'returned'
      ? guide('药房已退药，不要再次退。需要退费时，请先在【收费】核对这笔原单是否已退费。', 'refund')
      : medicine === 'pending'
        ? guide('未发药的项目不用退药。请先在【收费】核对原单是否已收费。', 'refund')
        : guide(
            '电脑端进入【药房】，选中原单中已发的药品，点右下角【退药】。在“选择退药项目”里只勾选实际退回的药品，核对数量后再确定。退药后请单独核对收费状态，不要重复退。',
            'refund',
          );
  if (/退费不了|不能退费|点不了|灰色|没反应|无法退费|退不了/.test(t))
    return guide(
      '已发药的先到【药房】选原单点【退药】，勾选实际退回的项目。再回【收费】选已收原单点【退费】。未发药或已退药的直接到收费页面，已执行项目不要重复提交。',
      'refund',
    );
  const refundText = refundAction({medicine, simultaneous});
  if (refundText) return guide(refundText, 'refund');
  if (task === 'change' && !payment)
    return guide(
      '如果原单已收费，不能直接修改。先别退费或撤销执行。请先在【收费】核对原单状态。您要改的是处方内容还是收费金额？',
      'change',
      'refund',
    );
  if (task === 'price' || task === 'change' || task === 'balance') {
    if (prev?.payment === 'paid' && /怎么操作|哪里|在哪|怎么进/.test(t))
      return guide(
        '电脑端打开【收费】，选中已收原单，右下角是【退费】入口。先别提交。到【药房】看原单发药记录，已发药的需核对退药方式，诊疗项目要查看是否执行。',
        'refund',
        'stock',
      );
    if (prev?.payment === 'paid')
      return guide(
        '收完费后改价要从原单退费，不能再点一次收费。若药品未发、项目未执行，可在【收费】核对退费项目和金额。已发的药先确认退药方式，已执行的项目先保留执行记录。',
        'refund',
      );
    return guide(
      '已收费的原单不能直接改金额或处方。需先核对退药和项目执行情况，退费完成后用【重新收费】回到待收再修改。不要重复收款。' +
        checkIssue,
      'change',
      'retry',
      'refund',
    );
  }
  return guide(
    '在【收费】选原来的已收单，点右下角【退费】，勾选要退的项目，核对金额。已发药且退费点不了的，先在【药房】选原单退药，再回来退费。开启退费同时退药的不用另退。已执行的项目不能直接退。',
    'refund',
  );
}

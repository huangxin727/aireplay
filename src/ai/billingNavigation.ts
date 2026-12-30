import { heldAction, mentions } from '../domain/supportPolicy.js';
import { noRefundForStock, type BillingChapter } from './billingSupport.js';
import type { SessionDiagnosisState } from '../store/memoryStore.js';
import type { VisionAnalysis } from './vision.js';
import { traceTaskChanged } from '../domain/traceProgress.js';

const guide = (workflow: string, text: string, ...sources: BillingChapter[]) => ({ workflow, text, sources });
const reopened = '药品未发或已退药后，在【收费】选已退原单，点右下角【重新收费】恢复待收。';
const visit = '在【问诊】搜索患者，打开这次的接诊记录';
const already = '已发过的药不要再发。';
const unable = '先保留原单，不要重复提交。';

// 记录列表、灰色复选框都不证明某一种药已出库。只按该药的明细状态分支。
const lowStock = /库存不足|库存不够|无库存|没有库存|没库存|缺货|库存里没有这(?:个|种)药/;
const cannotSelect = /(?:不能|没法|无法|不可|不让)(?:勾选|打勾)|勾选不了|勾不上|勾不了|选不中|禁止符号|禁止标志|打不了勾|打不上勾|不能选|无法选中|(?:药品|这款药|这个药|这项药)选不了|(?:勾选框|复选框).{0,5}(?:禁用|灰)/;

function dispense(t: string, last: string, v: VisionAnalysis | undefined, previous: string) {
  const stockFollow = /^(?:发药勾选受限|发药退费判断|发药补库存|发药库存核对)$/.test(last);
  const follow = stockFollow || /^发药(?:明细核对|原单核对)$/.test(last);
  const state = v?.state ?? '';
  const controls = (v?.disabledOrMissingControls ?? []).filter(x => !/缺失|未显示|找不到|未见/.test(x));
  const error = v?.popupErrorText || v?.errorText || '';
  const info = [t, state, error].join(' ');
  const pharmacy = v?.page === '药房' || (v?.page === '未知' && v.module === '药房');
  const dispensing = follow || /发药/.test(t) || /重新发药|再次发药|再发一次药/.test(previous) ||
    (pharmacy && /待发|发药|勾选|复选框/.test([v.pageTitle, state, ...controls, t].join(' ')));
  const disabled = cannotSelect.test(t) || (pharmacy && cannotSelect.test(state)) ||
    (follow && /^(?:是|显示|变成)?(?:灰色|置灰)的?[了。！!]*$/.test(t)) ||
    controls.some(x => /勾选|复选框|选择药品/.test(x) && /禁用|灰|无法|不可|不能|禁止/.test(x));
  const blocked = dispensing && (disabled || (lowStock.test(info) && !/发药记录|分次发药|分批发药/.test(t)));
  const request = /重新发药|再发一次药|再次发药|重复发药|补发药/.test(t);
  if (!blocked && !request && !follow) return;
  if (/发错|多发|漏发|少发|撤销|撤回|不退了|已退费|已退药|发药人|欠费|部分收费|未收费|退药|退货|退费按钮|退费.*勾选|已出库|已交付|不想要|不要了|取消|不发了|作废/.test(info)) return;
  if (v && !/^(药房|收费单|未知)$/.test(v.page ?? '未知')) return;
  if ((blocked || stockFollow) && /已发药|发过了|已发过/.test(info)) {
    if (/未发药|待发药|部分已发药/.test(info)) return;
    return guide('发药原单核对', '已发药的项目不要再发。到【药房】打开【发药记录】，核对药名和数量。', 'stock', 'manual');
  }
  if ((stockFollow || blocked) && /需要退费|用退费|要退费|先退费|退费吗/.test(t))
    return guide('发药退费判断', noRefundForStock, 'replenish', 'manual', 'split');
  if (stockFollow && /^(?:我|现在|已经|已)*(?:补好了|补完了|入库了|补足了|补足库存了)[。！!]*$/.test(t))
    return guide('发药原单核对', '回【药房】打开原单，勾选这款待发的药品，核对数量后发药。已发过的不要再选。', 'manual', 'split');
  // R03 已有库存时先核对档案和可售量，勾选框置灰不代表需要再次入库。
  if ((stockFollow || blocked) && /明明有|(?<!没)有库存|库存里有|(?:可售(?:库存|数量)?|库存)(?:已经|也|是|都|很)*(?:充足|足够|够用|够了|够的|够(?!不够))|已经入库|已入库|入过库|(?:补好?|补完|入库|入过)了.*(?:还|仍)|库存已经补了/.test(info))
    return guide(
      '发药库存核对',
      '先别重复入库。到【库存】→【库存信息】搜药名，核对规格和生产厂家是否与处方一致，再看这行的可售库存够不够。',
      'stockMatch', 'stock',
    );
  if (stockFollow && (blocked || /怎么补|哪里补|在哪补|怎么入库|在哪.*入库|怎么加库存|哪里入库|怎么操作/.test(t)))
    return guide('发药补库存', '到【库存】→【采购入库】点【新增采购入库】，选这款药，按实际到货数量完成入库。已入库的不用再录。', 'replenish');
  if (blocked)
    return guide(
      '发药勾选受限',
      '待发的药勾选不了，通常是库存不足，或者库存里还没有这款药。先到【库存】→【采购入库】按实际到货补足库存，再回【药房】勾选这款药发药。',
      'replenish', 'manual', 'split',
    );
  if (!request && !(follow && (/退费|已发药|未发药|没发药|待发药|查不到|找不到记录/.test(t) || (!t && v)))) return;
  if (follow && /需要退费|用退费|要退费|先退费|要不要退费/.test(t))
    return guide(
      '发药退费判断',
      '不用为了勾选去退费。原单已收、该项待发且还没交付，才到【药房】按原单发药。已经发过的不要再发。',
      'stock',
      'manual',
      'refund',
    );
  if (follow && /查不到|找不到记录/.test(t))
    return guide(
      '发药原单核对',
      '先在【库存信息】打开这款药的【变动记录】，看对应时间有没有发药出库。药品已经交付或记录不符时，先别再发。',
      'stock',
    );
  if (/^(?:已收费[,，、])?(?:这项|该药|该项|药品状态[：:]?)?已发药[。！!]*$/.test(state || t))
    return guide(
      '发药原单核对',
      '该项已发药，先别再发。到【药房】打开【发药记录】，核对药名、数量和交付情况。',
      'stock',
      'manual',
    );
  if (/^(?:已收费[,，、])?(?:这项|该项)?(?:待发药|未发药|没发药)[。！!]*$/.test(state || t))
    return guide(
      '发药原单核对',
      '这项尚未发药。原单已收、药品还未交付时，到【药房】选原单，只发这次要交付的项目。',
      'manual',
      'split',
    );
  const list = v && /发药记录/.test([v.pageTitle, v.state, v.summary].join(' '));
  return guide(
    '发药明细核对',
    (list ? '图里是发药记录列表。点对应时间的记录，' : '先到【药房】打开原单的【发药记录】，') +
      '看里面有没有这款药。' +
      already +
      '同一张处方里还没发的成药，可以单独发。',
    'stock',
    'split',
    'manual',
  );
}

function held(t: string, last: string, v?: VisionAnalysis) {
  const follow = ['修改','加药','说明','继续收费','处方','零售','项目'].some(action => last.startsWith('挂单' + action));
  const heldOrder = t.includes('挂单') || mentions(v?.state ?? '', ['已挂单','挂单中']);
  if (!follow && !heldOrder) return;
  if (/部分收费|已收费|已经收款|退费|退药|还款失败|欠费改价|已执行|核销|处方作废|收费成功|改价|修改价格|改金额|修改金额|议价|实收/.test(t + (v?.state ?? ''))) return;
  if (!heldOrder && /欠费|还款/.test(t) && !/区别|一样/.test(t)) return;

  // 本轮明确说明优先。同一挂单的短答继承来源，裁剪图只有底部按钮时不能认定是零售。
  const retail = /零售|不开处方|没(?:有)?开处方/.test(t) && !/不是零售|非零售/.test(t);
  const prescription = mentions(t, ['处方','问诊','医生开']);
  const screen = [v?.pageTitle, v?.state].join(' ');
  const kind = retail ? '零售' : prescription ? '处方' :
    mentions(screen, ['处方','问诊收费']) ? '处方' :
    screen.includes('零售') || (v?.page === '零售收费' && !/局部|底部|截取|未显示完整/.test(v.summary)) ? '零售' :
    last.startsWith('挂单处方') ? '处方' : last.startsWith('挂单零售') ? '零售' : '';
  const id = '挂单' + kind;
  const source = kind || 'unknown';
  if (follow && /区别|一样|太麻烦|改进/.test(t))
    return guide(id + '说明',
      '挂单是暂时没收款，欠费单已经记了欠款。' +
        (kind === '零售' ? '零售挂单直接加药就行。' : kind === '处方' ? '加药只要回【问诊】改原处方，不用重写。' : heldAction('unknown', 'drug')),
      'hold', 'debt', 'prescription');
  const drug = /加(?:个|点|种|一[个种项])?药|添加药|增加药|补药|添药|重(?:新)?写|重开处方/.test(t) ||
    (follow && /^那?药品?呢[?？。]*$/.test(t));
  const project = /(?:加|添|增|补).{0,5}项目|项目.*(?:加|添)|^那?项目呢/.test(t);
  if (project && !drug) return guide(id + '项目', heldAction(source, 'project'), 'hold');
  if (follow && /改不了|不能改|没有修改|点不了|找不到/.test(t) && kind === '处方')
    return guide('挂单处方编辑受限', '挂单收费单只能加项目。要加药，在【问诊】搜索患者，打开这次接诊记录修改原处方。已执行的项目不能直接改。',
      'visit', 'prescription', 'executed');
  const edit = mentions(t, ['修改','改不','怎么改','能改','可以改','改处方','编辑','追加']);
  const clarified = follow && /^(?:是|就是|我这边是)?(?:医生开的?|开了?|问诊|零售|处方)(?:的|单|处方|开单|开的单|收费|挂单|处方单)*[。!！]*$/.test(t);
  if (drug || edit || clarified) {
    if (kind === '零售')
      return guide(id + '加药', last === '挂单零售加药'
        ? '点【收费】左侧的【挂单】，打开刚才的零售单，在这张单里添加药品。'
        : heldAction(source, 'drug'), 'hold');
    if (kind === '处方')
      return guide(id + '修改', follow && drug && !project
        ? '不用重写处方。加药请回【问诊】打开这次接诊记录，在原处方里加药并【保存】。'
        : heldAction(source, 'drug'), 'hold', 'prescription', 'visit');
    return guide('挂单修改', heldAction('unknown', 'drug'), 'hold', 'prescription', 'visit');
  }
  if (heldOrder && mentions(t, ['提取','取出','取回','调出','继续收费']))
    return guide(id + '继续收费', '在【收费】→【挂单】选原单，点右下角【收费】继续收款，不用找“提取挂单”。', 'hold');
}

function editOrder(t: string, last: string, v?: VisionAnalysis) {
  const follow = /^原单(?:重新收费|处方修改|问诊入口|已退明细|两张处方|恢复待收)$/.test(last);
  const state = v?.state ?? '';
  if (
    /挂单|欠费|部分收费|部分收款|部分退费|已重新收费|又收了|又扣|收过两次|实收|议价|还款|只退|退部分|已执行|分次退|未退药|没退药|撤回|不退了|退药失败|重收失败|退费失败|零售/.test(
      t + state,
    )
  )
    return;
  // R01 “修改不了”只在问诊当前处方明确显示已退费时接续，不把另一条处方当成待收。
  if (!follow && v?.page === '问诊' && /处方/.test(state + (v.pageTitle ?? '')) &&
      /已退费/.test(state) && !/未见|未显示|未标注|无.*已退费|退费中|退费失败|未退费|已作废|待收|未收费|已收费|另一张|其他处方/.test(state) &&
      /^(?:这个|这里|这张|这个处方)?(?:修改不了|改不了|不能修改|无法修改)[。！!？?]*(?:\[客户录屏抽帧[^\]]*\])?$/.test(t))
    return guide('原单退费后修改入口',
      '已退费的处方不用再退。先到【收费】看这笔原单是否已在【待收】。若已待收，回【问诊】修改对应处方并保存。若整单已退费、药品未发或已退回，且还没有待收单，才点原单的【重新收费】恢复待收。',
      'prescription','retry','reopen','refund');
  const edit = /修改处方|改处方|处方.{0,7}(?:修改|改不了|不能改)|退费退药后.*修改/.test(t);
  const retry = /退费.{0,12}(?:重新收|重收)|退费退药后.*修改/.test(t);
  if (!follow && !retry && !(edit && /退费|已收|收完|已发药|未收费/.test(t + state))) return;
  if (v && !/^(收费单|问诊|未知)$/.test(v.page ?? '未知')) return;
  // 入口异常保留原来的状态核对流程。仅凭“退费后”不能确定已经全部退完。
  if (!follow && !edit && !v && !/整单退费后|费用有误/.test(t)) return;
  if (
    follow &&
    /重新收费.{0,8}(?:灰色|置灰|禁用|点不了)|(?:灰色|置灰|禁用).{0,6}重新收费/.test(
      t + (v?.disabledOrMissingControls ?? []).join(' '),
    )
  )
    return {
      reason: '原单重新收费按钮不可用，需核实可重收状态',
      notice: '目前无法点【重新收费】，先别重复退费或另开单。我请同事核对原单的退费和退药记录。',
    };
  // state 有长度限制。摘要只用来补足处方编号，退费状态仍只采信当前图的状态栏。
  const fields = [state, v?.pageTitle, v?.formAnomaly, v?.summary].join(' ');
  const returned = /已退费/.test(state.replace(/(?:未见|未显示|无|未标注)[“「【]?已退费/g, '')) && !/未退费|未成功|没退费|未完成|退费中|无法退费|失败/.test(state);
  const pending =
    /^(?:原单|单据|状态|显示|已经|已|回到|变成|是|变为)*(?:待收|待收费|未收费)了?[。！!]*$/.test(state || t);
  if (
    follow &&
    /^(?:我)?(?:已经|已)?(?:点过|点了|试过|按了).{0,8}重新收费.*(?:还|仍).*(?:不能|不行|改不了|无法)/.test(t)
  )
    return {
      reason: '原单恢复待收后仍无法修改，需核查编辑权限和执行记录',
      notice: unable + '我请同事核对这张单的编辑权限和执行记录。',
    };
  if (pending && (follow || edit))
    return guide(
      '原单恢复待收',
      '这张单已是待收，不要再收一次。' + visit + '，由医生修改原处方并【保存】。',
      'visit',
      'prescription',
      'reopen',
    );
  if (v && returned && /处方[一1１]/.test(fields) && /处方[二2２]/.test(fields))
    return guide(
      '原单两张处方',
      '图里有两张处方。标了“已退费”的那张不用动。若另一张是这次恢复的待收处方，请医生直接在那张上改好并保存，不用重新开方。',
      'prescription',
      'reopen',
      'retry',
    );
  if (last === '原单处方修改' && /重新下|重新开|原来.*改|原处.*改|这里.*改/.test(t))
    return guide(
      '原单问诊入口',
      '不用重新开方。先看【收费】里的原单，恢复待收后，请医生回【问诊】打开这次接诊记录，改好原处方并保存。已退费的记录不用改。',
      'visit',
      'prescription',
      'reopen',
    );
  if (last === '原单两张处方' && /改不了|不能改|不可编辑|不能修改|点不动/.test(t))
    return guide(
      '原单编辑受限',
      '先到【收费】看这笔有没有进【待收】。已经在待收里，就请开方医生回【问诊】打开这次接诊记录，只改待收处方。已执行的项目不能直接改。',
      'issue',
      'reopen',
      'visit',
      'executed',
    );
  if (follow && /改不了|不能改|不可编辑|不能修改|点不动/.test(t))
    return guide(
      '原单编辑受限',
      '先别新开处方。原单已退完且还没恢复待收，才点【重新收费】。已经待收仍改不了，先看原项目是否已执行，已执行的不能直接改。',
      'reopen',
      'executed',
      'retry',
    );
  if (follow && /重新问诊|重新接诊|点.{0,3}接诊|再接诊/.test(t))
    return guide(
      '原单问诊入口',
      '不用点“＋接诊”。' + visit + '，在恢复为待收的原处方上修改、保存。',
      'visit',
      'reopen',
      'prescription',
    );
  // 截图可能只截了顶部导航栏，没有整页标题。仅在同一原单的后续指路中采用菜单证据。
  const visitMenu = v?.page === '问诊' || (
    v?.module === '问诊' && (!v.page || v.page === '未知') &&
    (v.pageTitle === '问诊' || /(?:导航|菜单|标记|红框).{0,18}问诊|问诊.{0,5}(?:菜单|入口)/.test(v.summary))
  );
  if (follow && visitMenu && /这里|这个|哪里|^$/.test(t))
    return guide(
      '原单问诊入口',
      '对，点【问诊】。原单已经恢复待收，就在这里搜索患者，打开这次的接诊记录。还显示“已退”的，先去【收费】选原单点【重新收费】。',
      'visit',
      'retry',
      'reopen',
    );
  if (follow && returned && /不能重新收|无法重新收|没有重新收|点不了/.test(t))
    return guide(
      '原单已退明细',
      '图里标了“已退费”的项目不用再退。先看【收费】左侧【待收】里有没有这笔，有就直接打开改金额。没有的话，先核对整单是否退完、已发的药是否已退回。',
      'retry',
      'refund',
      'reopen',
    );
  if (follow && returned && (!t || /这里|怎么|咋|下一步|重新收/.test(t)))
    return guide(
      '原单已退明细',
      '图里标了“已退费”的行不用再退。到【收费】先看左侧【待收】，已有这笔就直接打开核对项目和金额，别再点重新收费。',
      'retry',
      'refund',
      'reopen',
    );
  if (follow && /^(?:已|已经)?退了[。！!]*$/.test(t))
    return guide(
      '原单恢复待收',
      '整单退完、药品未发或已退回后，如果还在“已退”里，选原单点右下角【重新收费】。已经待收就直接改金额。',
      'issue',
      'retry',
      'refund',
    );
  if (
    follow &&
    /^(?:那|这|这个)?(?:怎么弄|咋弄|下一步|然后呢|要重新收|重收)(?:要重新收费?)?[？?。!！]*$/.test(t)
  )
    return guide(
      '原单恢复待收',
      '还没生成待收单的话，选左侧“已退”的原单。整单退完、药品未发或已退药后，点右下角【重新收费】。已有待收单就不用再点。',
      'retry',
      'issue',
    );
  if (edit) {
    if (/未收费|没收费/.test(t + state) && !/作废/.test(t))
      return guide(
        '原单处方修改',
        '未收费的处方先回【问诊】打开原接诊记录，未执行且可以编辑时直接修改、保存。已执行的项目不能直接改。',
        'prescription',
        'executed',
        'reopen',
        'retry',
      );
    const completed = /退费退药后|退费退药了|已退费且已退药/.test(t);
    const before = completed
      ? ''
      : returned || /已退费|退费后|退完费/.test(t)
        ? '已退费的项目不用再退。药品未发或已经退回后，再按下面操作。'
        : /未发药|已退药/.test(t + state)
          ? '这项不用再退药。已收未退的先在【收费】退费。'
          : '已发药且分开退的，药品实际退回后先到【药房】退药，再回【收费】退费。未发药的只退费。';
    const intro = /作废/.test(t) ? '退费不会作废处方。' : '';
    return guide(
      '原单处方修改',
      intro + before + '在【收费】选已退原单，点【重新收费】恢复待收，再回【问诊】修改原处方并【保存】。',
      'refund',
      'prescription',
      'retry',
      'reopen',
    );
  }
  if (retry && /未退费|没退费|无法退费|退不了|没退完|不能退费/.test(t + state)) return;
  if (retry)
    return guide(
      '原单重新收费',
      /整单退费后|已经退费|已退费|退完费|退费后/.test(t)
        ? reopened + '已有待收单就直接打开，不用再点。'
        : '已发药且分开退的，药品实际退回后先在【药房】退药，再回【收费】退费。未发药的直接退费。退完点【重新收费】，回到待收再改费用。',
      'refund',
      'retry',
      'reopen',
    );
}

function display(t: string, last: string, v?: VisionAnalysis) {
  if (/(?:平板|ipad|手机)/i.test(t) && /收费/.test(t) && /(?:没显示|不显示|看不到).*处方/.test(t))
    return guide(
      '收费页处方显示',
      '要看完整处方，可以先在电脑端【问诊】搜索患者，打开这次的就诊记录。收费明细只显示部分信息时，不用重新开方。',
      'visit',
      'usage',
    );
  if (
    last === '收费页处方显示' &&
    v &&
    /^(?:就是这种的?|这样|这里|这个)?[。！？?]*$/.test(t) &&
    /药品|药名|单价|明细/.test(v.summary)
  )
    return guide(
      '收费页药品明细',
      '图里是药品明细。要看这次处方上的用法用量，打开对应就诊记录，在处方的药品行查看。',
      'visit',
      'usage',
    );
  if (
    /^收费页(?:处方显示|药品明细)$/.test(last) &&
    /^(?:没显示|不显示|看不到|未显示)(?:怎么服用|服用方法|用法用量)[。！？?]*$/.test(t)
  )
    return guide(
      '处方用法查看',
      '这张收费明细没有显示服用方法。请查医生保存的原处方，原处方上也没写的，请开方医生核对，不要按收费数量推算。',
      'visit',
      'usage',
    );
  if (
    /收费/.test(t) &&
    /进价/.test(t) &&
    /不显示|售价|看不到|能.*显示|查看/.test(t) &&
    !/加成|修改|填错|改价|利润/.test(t)
  )
    return guide(
      '收费页进价',
      (v && /单价|售价/.test(v.summary) ? '图里这一列是收费单价。' : '') +
        '要查进价，请到【库存】→【库存信息】搜药名，看“最近一次进价”。看不到这一列时，请管理员核对进价查看权限。',
      'cost',
      'stock',
    );
  if (last === '收费页进价' && /这里|在这|直接|进价/.test(t))
    return guide(
      '收费页进价设置',
      '您想在收费明细里直接看进价。目前没有查到这个页面的进价显示开关。【管理】→【数据权限】里的库存进价设置只控制库存页的可见范围。',
      'cost',
    );
}

export function billingNavigation(text: string, session?: SessionDiagnosisState, v?: VisionAnalysis, previous = '') {
  const t = text.replace(/\s/g, '');
  const last = session?.workflowId ?? '';
  if (
    session?.trace ||
    session?.askedSlots?.some((s) => s === 'paymentResult' || s === 'paymentLedger') ||
    v?.conflict ||
    v?.stepTransition === 'unrelated' ||
    v?.issueType === 'system_bug' ||
    [v?.errorText, v?.popupErrorText].some(x => x && !lowStock.test(x)) ||
    traceTaskChanged(t) ||
    /退费中|退了一部分|部分已退|不能退费|无法退费|退费点不了|退款中|没有可退|无可退|重复收款|多收|已经付款|已付款|转账|已支付|中断|闪退|另一(?!行)|换单|别的患者|换个患者|换个问题|人工|投诉|权限|帮我改|代办|删除|撤销|重复扣|已扣|扣款|不一致|收了两次|支付|到账|退款|医保|报错|失败|追[溯朔]|补扫|漏扫|金额不对|处方模板|打印|怎么吃|吃几|剂量|禁忌/.test(
      t + (v?.state ?? ''),
    )
  )
    return;
  const stockError = lowStock.test([t, v?.state, v?.popupErrorText, v?.errorText].join(' '));
  if (stockError && /权限|失败|异常|扣款|医保/.test([v?.popupErrorText, v?.errorText].join(' '))) return;
  const visible = stockError ? undefined : display(t, last, v);
  if (visible) return visible;
  const issue = dispense(t, last, v, previous);
  // R01 发药记录列表只能证明有记录。手机、平板也先核对药品明细，其他入口仍按终端分流。
  if (issue?.workflow === '发药明细核对' && v && /发药记录/.test([v.pageTitle,v.state,v.summary].join(' '))) return issue;
  if (/手机|平板|移动端|ipad|app|小程序/i.test(t + (v?.terminal ?? ''))) return;
  if (issue || stockError) return issue;
  return (
    (v && /已收费|部分收费|已退费|欠费|已执行/.test(v.state ?? '') ? undefined : held(t, last, v)) ??
    editOrder(t, last, v)
  );
}

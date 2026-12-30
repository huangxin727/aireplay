import { mentions } from '../domain/supportPolicy.js';
import { deliveryRules, labTemplate, labTruncated, packCorrection } from '../domain/confirmedRules.js';
import type { StockChapter } from './stockEvidence.js';
import type { SessionDiagnosisState, VisualEvidence } from '../store/memoryStore.js';
import type { SupportStep } from './stockSupport.js';
import type { VisionAnalysis } from './vision.js';
import { traceTaskChanged } from '../domain/traceProgress.js';

// 仅返回候选。调用方必须用 workflowHit 命中正式章节，并逐项检查入口和按钮。
export function verifiedNavigation(
  text: string,
  previous: string,
  state?: SessionDiagnosisState,
): SupportStep | undefined {
  const t = text.trim().replace(/\s/g, '');
  if (
    state?.askedSlots?.includes('duplicateSale') &&
    /^(?:我这边|我们|系统|云诊)?(?:收费时|收费后)?(?:已经|已)?自动发(?:药|货)(?:了|出库了)?[。！]?$/.test(t)
  )
    return {
      id: '码上放心自动上传',
      chapter: '追溯上传记录',
      question: true,
      text: '自动发药只说明出库环节。先不要在平台再次做出库。请在码上放心的变动记录里核对同一笔“商品销售”，对应时间和药品有记录吗？',
    };
  if (
    /删除|修改|移除|改名|改价|收费|退款|退费|换绑|密码|离职|报错|失败|转让|手机号|医保|地区|权限不足|超出|满了/.test(
      t,
    )
  )
    return;
  if (state?.askedSlots?.includes('traceLookup') && /^(没有|没找到|看不到|单张|一张|某一笔)[。！]?$/.test(t))
    return {
      id: '收费后库存未变化',
      question: false,
      chapter: '追溯上传记录',
      related: '收费后库存未变化',
      text: '目前还不能确认是否支持按患者批量筛漏采。查单笔时，先在【药房】核对发药时间和药品，再在码上放心的变动记录里查对应的“商品销售”。查不到上传记录也不能断定漏采，先别重复发药或补扫。',
    };
  const memberContext = /新增|邀请|增加|添加/.test(previous) && /账号|成员|员工|用户/.test(previous);
  if (memberContext && /^(?:是的[,，]?)?(?:新增|添加|增加)(?:一个|个)?(?:账号|成员|用户)[。！]?$/u.test(t))
    return {
      id: '邀请成员管理',
      question: false,
      text: '新增独立账号请在【成员管理】点【+ 邀请成员】。可选【手动添加】或【微信邀请】，请管理员确认新成员的角色。',
    };
  if (
    /增加|新增|添加/.test(t) &&
    /用户|员工账号|成员账号/.test(t) &&
    /怎么|哪里|如何/.test(t) &&
    !/多|收费|客户|患者|会员/.test(t)
  ) {
    return {
      id: '邀请成员管理',
      question: false,
      text: '给同事新增账号，请用管理员账号在电脑端打开【管理】→【成员管理】，点【+ 邀请成员】。先确认是给新成员开账号，不要共用已有账号。',
    };
  }
  if ((memberContext || state?.workflowId === '邀请成员管理') && /^(?:在)?哪(?:里|儿)看[?？]?$/.test(t))
    return {
      id: '邀请成员管理',
      question: false,
      text: '在电脑端顶部点【管理】，左侧选【成员管理】。先看成员列表里有没有这位同事，已有成员不用重复邀请。',
    };
  if (state?.askedSlots?.includes('memberKind') && /有.{0,2}[五5].{0,2}成员/.test(t))
    return {
      id: '邀请成员管理',
      question: false,
      text: '请先在【管理】→【成员管理】核对当前成员。常规版最多 5 名成员，达到上限后先确认所用版本和可用名额，不要直接移除在用账号。',
    };
  if (
    /库存/.test(t) &&
    /处方/.test(t) &&
    /搜不到|找不到|搜索不到/.test(t) &&
    !/剂量|怎么吃|用法|能不能用|适应症/.test(t)
  )
    return {
      id: '开处方搜不到药',
      question: true,
      text: '请在【库存信息】核对药品档案里的药品类型，再对照当前处方类型。是所有处方都搜不到，还是只在其中一种处方里搜不到？',
    };
}

// 本模块只核对现场事实。查单、修改和提交等操作仍走资料匹配和独立复核。
type FollowUp = { guide: { id: string; text: string; chapters: StockChapter[] } } | { slot: string; question: string } | { reason: string; notice: string; sendHandoffReply?: boolean };
type Input = {
  text: string;
  previous: string;
  state?: SessionDiagnosisState;
  image?: VisionAnalysis;
  fallback?: boolean;
};

const useful = (s?: string) => !!s?.trim() && !/^(未知|无|不清楚|未识别|无法判断)$/.test(s.trim());

// R19/R20 先区分同一批货是否已入库和导入数量差异。列表上的筛选状态不能证明已过账。
function deliveryFollowUp(t: string, state?: SessionDiagnosisState, v?: VisionAnalysis): FollowUp | undefined {
  if (v && v.page !== '采购入库' && v.page !== '库存信息' && v.page !== '未知') return;
  const fields = [v?.pageTitle,v?.state,v?.popupErrorText,v?.errorText,v?.formAnomaly].join(' ');
  if (/未到货|没到货|货没到|未收到货|没收到货|取消发货|没发货|部分入库|只入了|权限|退货|单位|换算|追溯码|码数|应采|已采|详情为空|入库失败|入库报错|待发药|销售|退药|另一笔|换个问题/.test(t + fields)) return;
  const follow = state?.askedSlots?.includes('deliveryQuantity') &&
    state.lastReply?.includes('进货数量') && !v;
  const detail = t.replace(/^\[客户语音转文字\][:：]/,'');
  const physical = /实物|实际(?:到货|收到|数量)|清点|实际的|到货数量/.test(detail);
  const ordered = /进货|采购数量|订单数量/.test(detail);
  const short = follow && /实物|实际|到货|清点|进货|采购|订单/.test(detail) &&
    /^(?:是|和|跟|与|对不上|不符|不对|的|实物|实际|收到|到货|清点|进货|采购|订单|数量|[，,。！!？?])+$/.test(detail);
  const delivery = /发货单|随货同行单/.test(t + fields) ||
    (v?.page === '采购入库' && /发货单/.test(v.summary));
  const mismatch = /数量.{0,9}(?:不对|不一[样致]|不符|对不上|有误|错了)|(?:对不上|不符合).{0,6}数量/.test(t);
  const posted = /已经?(?:手动|全部|完成)?入库|入了库|(?<!待)入库了|入过库|拍单入过|入库完成/.test(t) &&
    !/未入库|没.{0,4}入库|未提交|没提交|是否|不知道|不确定|是不是|未完成/.test(t);
  if (!mismatch && !posted && v?.page==='采购入库' && /药师帮/.test(fields+v.summary) &&
      /待入库/.test(fields) && /(?:直接|可以|能不能).{0,6}点.{0,4}入库|点入库.{0,6}可以/.test(t) &&
      !v.errorText && !v.popupErrorText && !v.disabledOrMissingControls?.some(s=>s.includes('入库')))
    return {guide:{id:'订单入库防重',chapters:['订单空表','库存变动'],
      text:'先看这笔货有没有通过拍单或码上放心入库。已经入过的，只把【待入库】改为【已手动入库】。确认货已收到、还没入库，才点对应订单的【入库】，核对药品和数量。'}};
  if ((delivery && mismatch) || short) {
    if (!physical && !ordered && !short && !state?.askedSlots?.includes('deliveryQuantity'))
      return {slot:'deliveryQuantity',question:'发货单上的数量，是和实际收到的药品数量对不上，还是和进货数量对不上？'};
    if (!physical && !ordered && !short) return;
    const resume = !posted && !short && /去录入/.test(fields) && /未提交|未完成录入|暂未提交/.test(fields)
      && !v?.disabledOrMissingControls?.some(s=>s.includes('去录入'));
    return {guide:{id:'发货单数量核对',chapters:['数量调整'],
      text:deliveryRules.quantity+(resume ? deliveryRules.resume : '已经入库的不用重复入库。')+deliveryRules.adjust}};
  }
  if (!mismatch && /待入库/.test(t + fields) && !/未提交|草稿|没有入库|尚未入库|还没入库|未完成入库|未入库/.test(t + fields) &&
      (posted || /库存.{0,12}(?:看到|看得到|有数量|有了)/.test(t))) {
    const explicit = posted && /拍单|码上放心|手动入库|手工入库|其他方式|其它方式/.test(t) && /药师帮|发货单|订单导入/.test(t+fields);
    return {guide:{id:'待入库查重',chapters:['库存变动'],text:explicit ? deliveryRules.marked : deliveryRules.check}};
  }
}

// 识别到不同的页面、状态、按钮、弹窗或终端才视为新线索。自然语言摘要变化不算进展。
export function newScreenEvidence(v?: VisionAnalysis, old?: VisualEvidence) {
  if (!v || v.conflict || v.stepTransition === 'unrelated' || v.issueType === 'system_bug') return false;
  const facts = ['page', 'pageTitle', 'terminal', 'state', 'formAnomaly'] as const;
  const err = v.popupErrorText || v.errorText;
  if (useful(err) && err !== (old?.popupErrorText || old?.errorText)) return true;
  return (
    facts.some((k) => useful(v[k]) && v[k] !== old?.[k]) ||
    !!v.visibleActions?.some((a) => !old?.visibleActions?.includes(a)) ||
    !!v.disabledOrMissingControls?.some((a) => !old?.disabledOrMissingControls?.includes(a))
  );
}

// 局部图只能补充展示需求，不能复原订单或让未知页面继承上一张图的状态。
export function partialDisplayQuestion(v: VisionAnalysis, state?: SessionDiagnosisState) {
  if (
    !state?.askedSlots?.includes('displayTarget') ||
    state.askedSlots.includes('displayField') ||
    v.conflict ||
    v.issueType === 'system_bug' ||
    v.errorText ||
    v.popupErrorText ||
    (v.page && v.page !== '未知') ||
    !/^(收费与药房|未知)$/.test(v.module) ||
    !/收费/.test(state.lastQuestion ?? '') ||
    !/用法|备注/.test(state.lastQuestion ?? '')
  )
    return;
  const detail = [v.focus, v.state, v.summary].join(' ');
  if (
    !/用法|备注/.test(detail) ||
    !/局部|表格|列|字段|明细/.test(detail) ||
    /打印预览|付款码|支付|退款|退费|撤销|已发药|已收费|失败|登录/.test(detail)
  )
    return;
  return '这张局部图还看不到完整页面。您希望这项信息直接显示在收费列表，还是点开药品后能看到就可以？不用再发整张图。';
}

export function diagnosticFollowUp({
  text,
  previous,
  state,
  image: v,
  fallback,
}: Input): FollowUp | undefined {
  const t = text
    .trim()
    .replace(/\s+/g, '')
    .replace(/追[朔索]码/g, '追溯码');
  if (
    v?.page === '登录' &&
    !v.conflict &&
    v.stepTransition !== 'unrelated' &&
    v.issueType !== 'system_bug' &&
    /这个密码|密码.{0,4}(?:忘|不知道)/.test(t) &&
    !/他人|别人|同事|重置|修改|申请|远程|验证码|管理员/.test(t) &&
    /光谱医保/.test(v.pageTitle ?? '') &&
    !state?.askedSlots?.includes('loginProduct')
  )
    return {
      slot: 'loginProduct',
      question:
        '图上是光谱医保登录页。您要找回的是医保端的密码，还是光谱云诊的登录密码？请不要发送密码或验证码。',
    };
  if (
    v?.conflict ||
    v?.stepTransition === 'unrelated' ||
    v?.issueType === 'system_bug' ||
    traceTaskChanged(t) ||
    /远程|(?<!退货)退款|投诉|结算异常|扣款|撤销|作废|代扫|换绑|开票|监管|医保|验证码|密码|转人工|帮我改|另一个问题/.test(
      t,
    )
  )
    return;
  const prev = previous.replace(/\s+/g, '');
  if (!fallback && /poct/i.test(t) && t.includes('码上放心') && /对接|绑定/.test(t) && !/检验结果|入库|上传/.test(t))
    return {reason:'两项平台接入，分别核实授权和绑定进度',notice:'您需要同时对接码上放心和 POCT。我请售后分别核对接入情况，群里不用发密码或验证码。',sendHandoffReply:true};
  // 客户改问码的去向时，不能再次把“查码”当作退药操作。无确认入口时保留原单核查。
  if (!fallback && /退回|退药|退费/.test(t) && /追溯码/.test(t) && /哪里|在哪|怎么查/.test(t) &&
      /退药|退费/.test(prev) && /退药/.test(state?.lastReply ?? ''))
    return {reason:'退回追溯码的查询入口与回库状态待核实', notice:'您想查退回的追溯码。请先保留原单，不用重复退药，我请售后核对这笔码的去向。',sendHandoffReply:true};
  if (!fallback && /标识码/.test(t) && /序列号|系列号/.test(t) && /输入|扫不|输哪|输那|拼接/.test(t))
    return {reason:'包装上的标识码和序列号不能直接推断为完整追溯码',notice:'先别自行拼码。销售采码需要对应药盒的完整追溯码，我请售后核对这种包装的录入方式。',sendHandoffReply:true};
  if (!fallback) {
    const receipt = deliveryFollowUp(t,state,v);
    if (receipt) return receipt;
  }
  const seen = (slot: string) => state?.askedSlots?.includes(slot);
  const ask = (slot: string, question: string): FollowUp | undefined =>
    seen(slot) || state?.lastReply === question ? undefined : { slot, question };
  // R01 列表页不代表正在修改采购单。未说明是哪项填错时，只定位字段，不猜入库方式。
  if (!v && state?.visualTrail?.at(-1)?.page==='库存信息' && t.includes('入库信息') &&
      mentions(t,['错','修改','不对']) && !mentions(t,['价格','进价','单价','批号','批次','数量','单位','规格','效期','日期','供应商','追溯码','药名','厂家','金额','审核','报错']))
    return ask('receiptField','入库时填错的是哪一项？比如数量、单位、进价或有效期。');
  // 转写可能把产品名听错，不能仅凭“上传未完成”就带客户去重新上传或改开关。
  if (!v && !prev && t.startsWith('[客户语音转文字]')) {
    if (/进仓|退仓/.test(t) && /模板/.test(t) && !/处方|病历|打印|收费/.test(t))
      return ask('voiceDeviceTemplate','您说的“进仓”是指设备没有自动进样吗？请发一下设备型号或屏幕上的提示。');
    if (/和以前|跟以前|按照以前/.test(t) && /检测|检验|血细胞/.test(t) && /一样/.test(t))
      return ask('voiceDeviceTask','您想核对的是设备上的操作，还是在云诊里查看检验结果？');
  }
  if (!v && !prev && t.startsWith('[客户语音转文字]') && /上传未完成|未完成上传/.test(t) &&
      !/追溯|码上放心|进销存|销售|发药|入库|处方|病历|盘存|检验/.test(t))
    return ask('voiceUploadPage', '先别重复上传。请截一下显示“上传未完成”的位置，带上页面标题就行，患者信息可以遮住。');
  if (v?.page === '库存信息' && /库存总(?:数|量).*\[录屏语音[^\]]*转文字\].*库存预警/.test(t) &&
      !/可售|锁定|禁售|退药|退费/.test(t) && !/预警|总量/.test(v.focus ?? ''))
    return ask('stockCountOrAlert', '您想改的是药品的实际库存数量，还是库存低于多少时提醒您？');
  const stop = (reason: string, notice: string): FollowUp => ({ reason, notice });
  const page = v?.pageTitle || v?.page || '';
  const error = v?.popupErrorText || v?.errorText || '';
  if (!fallback && v?.page==='库存信息' && /药品(?:档案)?重复|重复建档|(?:商品|药品)已建档/.test(error) &&
      !/删除|合并|退货|追溯码|重复入库/.test(t+error))
    return {guide:{id:'重复建档核对',chapters:['重复建档'],
      text:'图里提示已有档案。先核对通用名、厂家、品牌和包装规格。确实是同一款药就用原档案。若成分含量不同，按药盒标注填写真实含量和单位，不要随意改规格来绕过提示。'}};
  if (!fallback && v?.page==='采购入库' && /码上放心.{0,6}单据详情为空/.test(error))
    return {guide:{id:'发货单详情为空',chapters:['发货单筛选'],
      text:'提示是“单据详情为空”。先别反复导入。在码上放心按供应商和日期查这张发货单，看有没有药品明细。若平台也缺明细，请供应商核对。若平台有明细，保留这条提示交售后核查。'}};
  if (!fallback && !error && v?.page==='采购入库' && /码上放心/.test(t) &&
      /暂无数据|明细.{0,6}空/.test(v.state ?? '') && /新增采购入库|新增入库/.test(page + v.summary) &&
      !/已入库|重复|删除|单位|退货|上传|权限|绑定/.test(t))
    return {guide:{id:'导入空表核对',chapters:['发货单筛选','库存变动'],
      text:'画面里新增入库单的明细是空的。先查这批货有没有入库记录，已入库的别再导。没有记录，再打开【发货单导入】，按日期和供应商找这张单。若能找到但没有明细，先核对码上放心里的原单。'}};
  if (!fallback && v?.page==='药房' && /角标|红色数字/.test([v.focus,v.state,v.summary].join(' ')) &&
      /标识|角标|数字|红点|提醒/.test(t) && /去掉|消掉|消失|取消|关闭|隐藏/.test(t))
    return {guide:{id:'药房角标核对',chapters:['库存变动','发药方式'],
      text:'药房上的红色数字不能说明哪笔药没发。先看【药房】的待发列表，再对照【发药记录】。已经发过的不要再发，也别为了消掉数字去发药。'}};
  const observations = [page, v?.state, error, v?.formAnomaly].filter(Boolean).join(' ');
  const onScreen = !!v && newScreenEvidence(v, state?.visualTrail?.at(-1));
  const delivery = /发货单|码上放心.*(?:导入|导的)/.test(prev) || seen('deliveryRows');
  const trace = /追溯码|追朔码|溯源码/.test(prev);
  const units = /在库|库存|盘点|批次|总量|盒|瓶|个追溯码/;
  const traceCount = trace && units.test(prev);
  const sale = /漏扫|没扫|忘.{0,6}扫|怎么再扫|补采|补扫/.test(prev);
  if(!v && /^(?:现在|突然)?(?:不能收费|收费不了|收不了费)了?[啊呀。！!]*$/.test(t))
    return ask('chargeBlocked','先别重复收款。如果已经扣款，保留原单。请只发收费页面的提示文字或遮住患者信息的提示截图。');
  if(!v && /电脑/.test(t) && /安装不了|装不上/.test(t) && /那个软件|这个软件/.test(t))
    return ask('installProduct','先不用反复安装。看一下安装窗口最上方的软件名称，告诉我名称和提示文字就行，不用发账号或收费数据。');
  if (!v && /^(?:我|已经|已|刚刚)*(?:登陆|登录)(?:了|成功了?)(?:下[一1]步|然后呢|接下来|怎么操作)(?:在不|在吗|[？?。])*$/u.test(t))
    return ask('loginGoal','登录后您要找哪个功能？告诉我名字就行，比如问诊、收费或库存。');
  if (!v && state?.workflowId === '工作台找入口' && /^(?:我|还是|一直|都)*(?:没找到|找不到|看不到|没看到)[啊呀。！!]*$/.test(t))
    return ask('loginView','可以只发当前页面顶部的截图，遮住姓名和手机号，我帮您指位置。');
  // R15 “是的”只接上一轮明确问过的打印内容，不推断设备或检验状态。
  const labFollow = seen('labContent') && /修改化验单.*内容/.test(state?.lastReply ?? '');
  const labFields = [v?.pageTitle, v?.formAnomaly, v?.state, error].join(' ');
  if (!fallback && (/化验单/.test(t + labFields) || labFollow || state?.workflowId === '化验单打印模板') &&
      !/换个问题|另一个|处方|收费单|票据|医保|密码/.test(t)) {
    if (/打印不全|打不全|印不完整|打印不完整|只打出一半|打印内容被截断|缺了半[页张]|^不全[。！!]*\s*$/.test(t + labFields) &&
        !/不是(?:打印|打)不全|没有打印不全/.test(t))
      return {reason:'化验单打印不全，需要售后远程核对', notice:labTruncated, sendHandoffReply:true};
    if (/模板|改.{0,8}(?:打印内容|格式|排版)|打印.{0,6}内容.{0,6}(?:改|变)|修改化验单内容|化验单.{0,6}(?:内容|格式).{0,6}(?:改|变)|化验单.{0,6}改.{0,4}内容/.test(t) ||
        (labFollow && /^(?:是的?|对的?|嗯|就是|没错)[。！!]*$/.test(t)))
      return { guide: {id:'化验单打印模板', text:labTemplate, chapters:['打印标签']} };
    if (!v && /^(?:不能打印化验单|化验单(?:不能打印|打印不出来|打印不了))[。！!？?]*$/.test(t))
      return ask('labContent','您是想修改化验单上打印的内容吗？如果纸上少了一部分，直接说“打印不全”就行。');
  }
  const paymentPending = /欠费|挂单|未结算|已挂账/;
  if (/不在盘点范围内/.test(error) && /盘点|导入/.test(t + prev))
    return ask('inventoryRange',
      '图里提示有库存不在本次盘点范围内。先别改数量、删行或重复导入。请按第一条报错行找到对应药品，对照建盘点单时选的范围。您建单时选了全库，还是部分分类？');
  if (seen('inventoryRange') && v && !t && !error && /表格|工作表|excel|包装数量/i.test(observations+' '+v.summary))
    return ask('inventorySheet',
      '收到表格了。先看报错行对应的药品，不用再发整张表。实际数量填对了也可能不在选定范围内，这个药所属的分类在盘点范围内吗？');
  // R11/R14 只拍到库存列表中的规格，不能证明旧档有拆零记录、需要重建。
  if (!fallback && seen('receiptField') && !t && !error && v?.page==='库存信息' &&
      mentions([v.focus,v.summary,v.formAnomaly].join(' '),['包装','规格','单位']) &&
      !mentions(observations,['退货','已审核','已出库','已销售','拆零记录'])) {
    return {guide:{id:'采购单位纠正',chapters:['拆零入库'],
      text:'图里是【库存信息】。如果是这笔采购的入库单位填错了，到【库存】→【采购入库】打开原单，点【修改】改入库单位。先别删药品档案。'}};
  }
  // R11 单位录错不是漏扫。只用当前单据标题和客户说明区分业务，不能从“已下单”猜销售。
  const unitsChanged = t.match(/([支片粒袋瓶盒箱包]).{0,7}?(?:下成|开成|选成|按成|录成|错成|填成|写成).{0,5}?([支片粒袋瓶盒箱包])/);
  const mismatch = unitsChanged && unitsChanged[1] !== unitsChanged[2] &&
    /追溯码|扫码|扫了|入库|发药|销售|收费|药房/.test([t, v?.page].join(' '));
  const packFollow = seen('packMismatch') && (!state?.lastReply || /录错的盒数/.test(state.lastReply)) &&
    ((!t && v) || /^(?:[12一二]|第[一二]个)[。！!]*$/.test(t) ||
      /改不了|已下|下单|提交|发出|出库|入库|销售|发药|收费|零售|采购|药房/.test(t) && !/退费|退药|漏扫|补采|上传|换个|另外|挂单|报错/.test(t));
  if (!fallback && (mismatch || packFollow) && !/已退|已作废|权限不足|删除|串码/.test(t + error)) {
    const numbered = packFollow && state?.lastReply?.includes('1 采购入库') && !v;
    const source = numbered && /^(?:1|一|第一个)[。！!]*$/.test(t) ? '采购入库' :
      numbered && /^(?:2|二|第二个)[。！!]*$/.test(t) ? '销售发药' : [t, v?.page, v?.pageTitle].join(' ');
    const purchase = /采购|入库/.test(source);
    const saleOrder = /销售|零售|药房|发药|收费/.test(source);
    if (purchase === saleOrder) {
      if (!packFollow)
        return ask('packMismatch', '先别按录错的盒数补扫。这笔在哪录的？回 1 采购入库，或回 2 收费发药。');
      // 客户无法说清单据来源时，直接给两个短分支，避免再问一次。
      return { guide: { id: '单位纠正分流', chapters: ['拆零入库','收费前采集'],
        text: '看原单标题就行。①【采购入库】打开原单点【修改】，改入库单位。实际一盒扫一次就够了。② 销售发药先改实际数量，再到【收费】核对已录的追溯码。' } };
    }
    return { guide: purchase
      ? { id: '采购单位纠正', chapters: ['拆零入库'], text: packCorrection.purchase }
      : { id: '销售数量纠正', chapters: ['收费前采集'], text: packCorrection.sale } };
  }
  if (/追溯码采集/.test(page) && /应采|待采/.test(observations) && /已(?:经)?收费/.test(prev))
    return ask(
      'traceDispense',
      '图里的“应采”是需要扫的数量。看同一行的“已采”，数量已够就不用再扫。已收费还没发药的，在【药房】发药时采集，别重复出库。',
    );
  if (/码上放心/.test(t) && /扫上去|扫码|扫了|采集/.test(t) && /会显示|能看到|会上传|能同步|会同步/.test(t))
    return ask(
      'traceSyncCheck',
      '扫码不等于平台已经收到。请先核对诊所是否已绑定、对应业务的自动上传是否已开启，再按时间和药品核对码上放心变动记录。入库看商品盘存，销售看商品销售。对应的记录能找到吗？',
    );
  if (/码上放心/.test(t) && /显示成功|显示上传成功/.test(t) && /没有|查不到|看不到/.test(t))
    return ask(
      'traceSyncCheck',
      '请先区分云诊的上传提示和平台的接收记录，不要重复上传。按同一时间、药品和业务类型对照码上放心变动记录。查不到的是入库还是销售？',
    );
  if (seen('traceSyncCheck') && /同步.*多久|多长时间|几分钟/.test(t))
    return ask(
      'syncWait',
      '目前没有可确认的同步时限。请先核对诊所绑定和对应业务的自动上传设置，再查同一单据的平台变动记录。平台上能核对到这笔的时间、药品和数量吗？',
    );
  if (seen('syncWait') && /就行了|这样可以|这样对吗/.test(t))
    return ask(
      'syncResult',
      '仅看设置还不能确认这笔已同步。平台有对应记录且药品和数量一致，就无需重复上传。若仍查不到，请保留原单和提示交售后核实。现在能查到这笔吗？',
    );
  if (/库存信息|药品信息/.test(page) && /每一?个.*扫|逐盒.*扫/.test(t) && /标识码/.test(prev + observations))
    return ask(
      'traceIdentifier',
      '药品档案的标识码和每盒追溯码用途不同，维护标识码不能代替实际出入库采集。不要为了跳过扫码把有码药品设成无码。您现在是维护档案，还是要采集本次销售的药盒码？',
    );
  if (state?.visualTrail?.length && /照片|截图|发过图|发了图/.test(t) && /实际包装数量|盘点|实盘数/.test(t))
    return ask(
      'inventoryPhoto',
      '前面的图片已收到，不用重发。实际数量和盘点范围是两项检查，先不要删行或重复导入。请对照报错行的药品分类和建单时选的盘点范围，有不在范围内的吗？',
    );
  if (/导入/.test(t) && /库存/.test(t) && /冲突|重复/.test(t))
    return ask(
      'importKind',
      '已有库存时先别整批导入，以免重复记账。请先对照一条已有记录的药品、规格、批号和入库单。准备导入的是药品档案、采购单，还是盘点表？',
    );
  if (seen('importKind') && /就诊记录|接诊记录|处方记录/.test(t))
    return ask(
      'duplicateInventory',
      '已有就诊记录先保留，不要删除。要判断是否重复，需先分清已有药品档案和已有入库流水。您担心的是同名药品建两份，还是库存数量被重复增加？',
    );
  if (/重复/.test(t) && /库存.{0,4}(?:0(?!\d)|零)|(?:0|零)库存/.test(t) && /消掉|删|清理|去掉/.test(t))
    return ask(
      'duplicateInventory',
      '库存为零也可能有历史流水，先别删档或做退货。请对照规格、厂家和批号。重复的是药品档案、库存批次，还是待导入的单据？',
    );
  if (seen('duplicateInventory') && /导入.*码上放/.test(t))
    return ask(
      'importKind',
      '导入前先核对同一张发货单有没有对应入库记录，避免重复入库。您现在看到重复项的是待导入列表，还是已入库记录？',
    );
  if (/未验证|部分验证/.test(t) && /追溯码|码上放心|出库|入库/.test(t))
    return ask(
      'verifyRecord',
      /出库/.test(t)
        ? '验证状态不能单独判断是否已出库。请对照同一药品、时间的发药记录和码上放心的商品销售记录，先别重复出库。哪一边有记录？'
        : '未验证不能证明已同步或上传失败。先核对云诊原入库单的上传状态，再对照码上放心的同一单据，不要重复导入。云诊这笔显示已上传、失败还是没记录？',
    );
  if (seen('duplicateInventory') && seen('importKind') && /^为什么[？?]?$/.test(t))
    return ask(
      'duplicateReason',
      '库存为零只表示当前余额，之前入库的药也可能已经发完。请先核对一张发货单的单号、药品和批号，已有相同入库流水就别再导入。系统里能找到这笔吗？',
    );
  if (seen('verifyRecord') && /不让勾选|勾选不了|不能勾选/.test(t))
    return ask(
      'verifySelection',
      '先别反复提交。请看不能勾选的那一行，是已上传的单据，还是待处理的单据？只需回复状态文字。',
    );

  if (
    /混在一起|混到一起|分不清|不知道哪/.test(t) &&
    /没入库|漏入库|未入库|没录入/.test(t) &&
    /盒|批次|药品/.test(t)
  )
    return ask(
      'unidentifiedStock',
      '还没确定哪几盒漏入，先不要按猜测改数量或标为已入库。请先核对同一批号的到货数、已入库数和实物数，三项里是哪两项不同？',
    );
  if (seen('unidentifiedStock') && /太麻烦|每盒|一盒盒|挨个|一个一个|逐盒/.test(t))
    return ask(
      'importSource',
      '先按批号汇总核对，不用发每盒的码。您当时是手动入库，还是从供应商发货单导入的？',
    );
  if (v && /周转天数/.test(prev) && !t && /库存/.test(observations) && !error)
    return ask(
      'turnoverRows',
      '您在看库存周转天数。请只核对这一列，是所有药品都没有数值，还是只有部分品种没有？',
    );
  if (
    !v &&
    /(?:多个|不同|几个)(?:成员)?账号/.test(t) &&
    /登[录陆]/.test(t) &&
    !/设备|手机|电脑|登录不上|报错|不行|添加成员/.test(t)
  )
    return ask('memberKind', '您想让不同员工各自用账号登录，还是同一个账号在多台设备登录？');
  if (
    !v &&
    /两个店|多家店|两家店|不同门店/.test(t) &&
    /区分|分开/.test(t) &&
    /营收|执行|统计/.test(t) &&
    !/两个诊所|同一诊所/.test(t)
  )
    return ask(
      'branchScope',
      '先确认两家店在云诊里是两个独立的诊所，还是都在同一诊所里记账？这会影响能按什么范围核对记录。',
    );
  if (seen('branchScope') && !seen('branchField') && /店/.test(t) && /执行|区分/.test(t))
    return ask(
      'branchField',
      '如果同一名员工会在两家店轮班，单凭员工或账号无法区分地点。请看两家店各自的执行记录，同一条记录里能看到所属诊所或门店吗？',
    );
  if (seen('branchField') && /店|执行/.test(t))
    return stop(
      '跨店执行统计需核实机构和记录字段',
      '不能按轮班人员直接推算执行地点。我请同事核对两家店的机构设置和执行记录中能用于区分门店的字段。',
    );
  if (seen('memberKind') && /^(?:怎么弄|如何操作|怎么操作|怎么加|在哪里添加)/.test(t))
    return ask('account', '如果要给同事新增独立账号，需要已有管理员来邀请。您现在用的是诊所管理员账号吗？');
  if (seen('account') && v && !t && /病历信息设置|病历模板/.test(page) && /权限/.test(prev))
    return ask(
      'permissionControl',
      '这是病历设置相关页面。您是某个选项不能勾选，还是填好后不能保存？按钮变灰本身不能证明是权限被改了。',
    );
  if (seen('permissionControl') && /填了|填完|写好|填好/.test(t) && /不行|不能|没用/.test(t))
    return ask(
      'saveFeedback',
      '已经填写的内容先保留，不用再重复录。点保存后有没有出现红字或提示？只发提示文字，隐去患者信息。',
    );
  if (/码上放心/.test(t) && /重码|重复出库|重复上传/.test(t) && /后台|先.*出库/.test(t))
    return ask(
      'duplicateSale',
      '先不要在两个地方重复做出库。请先确认，这盒药已经在码上放心后台做过出库，还是只在云诊里收费发药了？',
    );
  if (seen('duplicateSale') && /拦截|阻止|能否防止/.test(t))
    return stop(
      '需核实平台重复上传校验及回执',
      '目前无法确认平台会自动拦截重复上传。请先保留原销售单和平台回执，不要再提交一次。我请同事核实校验规则。',
    );
  if (!v && /^(?:这|那)(?:是|时|个)?怎么库存(?:呢|呀)?[？?]?$/.test(t))
    return ask('inventoryGoal', '您是要把到货的药录入库存、查现有数量，还是核对卖出后有没有扣库存？');
  if (
    v &&
    seen('inventoryGoal') &&
    /手动入库/.test(v.summary) &&
    /拍单入库|药师帮导入/.test(v.summary) &&
    !error
  )
    return ask(
      'receiptMethod',
      '图中是几种入库方式。先确认是要手动录入这批药，还是已经有发货单想直接导入？先别重复建单。',
    );
  if (seen('receiptMethod') && /这个状态|这个页面|就是这里/.test(t))
    return ask(
      'receiptInput',
      '这一步是在选入库方式。您手里有电子发货单、纸质单据，还是只有药盒？不用发药盒上的完整码。',
    );
  if (/退货/.test(t) && /码还在|码没退|剩.*码|码有剩/.test(t) && !/删|清空|投诉|到账|扣款/.test(t))
    return ask(
      'returnCodes',
      '先别删码或重复退。您是向供应商退货，还是给患者退药？剩下的码是在云诊库存里看到的，还是在码上放心看到的？',
    );
  if (seen('returnCodes') && /退货忘|忘.*退货/.test(t))
    return ask(
      'returnPosted',
      '先核对原单，区分整笔没做退货，还是退货时漏扫了部分码。现在系统里能看到这笔退货记录吗？',
    );
  if (seen('returnPosted') && /库存怎么|不知道|不清楚/.test(t))
    return stop(
      '退货数量和残留码的对应关系未核实',
      '原单退货状态还没确认，先别用盘点改数量，也不要删码或再退一遍。我请同事对照原单和这批码的流向核实。',
    );
  if (seen('displayField') && /改进|优化|建议/.test(t))
    return stop(
      '客户建议改进收费页显示',
      '您希望在收费时更清楚地看到用法或备注。我请同事跟进这项界面建议，不用再发整张截图。',
    );
  if (/收费/.test(t) && /备注/.test(t) && /显示不明显|显示不全|看不清|不清楚|不方便/.test(t))
    return ask(
      'displayField',
      '您说的是收费页面里的备注。是只能看到一部分文字，还是能看全但位置不醒目？不用发患者信息。',
    );
  if (seen('displayField') && /显示不全|看不清|显示不完整|被挡/.test(t))
    return stop(
      '收费界面字段显示不全，影响收费或发药核对',
      '备注显示不全时，请先核对原单完整内容，别凭截断的文字发药。我请同事跟进显示问题。',
    );
  if (!v && seen('staffField') && /手机|APP|移动端/i.test(t) && !/如何发药|怎么发药/.test(t))
    return stop(
      '需核实移动端发药人员字段及显示范围',
      '您刚才问的是发药人员这一栏。手机端能否查看或设置该字段还需核实，不需要重新收费或发药。我请同事接着确认。',
    );
  if (/查|找|筛选/.test(t) && /哪.*(?:病号|患者|病人)/.test(t) && /没.*追溯码/.test(t))
    return ask(
      'traceLookup',
      '您想按患者批量找漏采的单，还是核对某一张原单？不用发姓名或完整码。发药出库记录本身不能证明已采集或已上传。',
    );
  if (seen('traceLookup') && /^(?:批量|全部患者|就要批量)/.test(t))
    return stop(
      '需核实按患者筛选漏采记录的入口',
      '请先保留原单。云诊库存变动不能证明追溯码已上传，我请同事核实能否按患者筛选漏采记录。',
    );
  if (!v && /发药人(?:员)?/.test(t) && /在哪|在那|位置|哪里/.test(t) && !/权限|修改|收费后/.test(t))
    return ask('staffGoal', '您是想查看某笔单据是谁发的药，还是想设置处方上显示的发药人员？');
  if (!v && /收款|收费/.test(t) && /一半|中途|收款时/.test(t) && /退出|消失|闪退/.test(t))
    return ask(
      'paymentResult',
      '先不要再次收款。请先核对原单的收费状态和收款记录，能确认这笔款是否已收到吗？不用发金额或付款信息。',
    );
  if (
    (seen('paymentResult') || seen('paymentLedger')) &&
    /自动没了|不见了|不知道|不确定|没看到|查不到|不清楚|对不上|重复/.test(t)
  )
    return stop(
      '收款中断且支付结果未核实',
      '窗口消失不能证明收款失败。请保留原单，先不要重收。我请同事核对原单状态和收款流水，不用发送付款码或完整交易号。',
    );
  if (
    !v &&
    /条形码|商品条码/.test(t) &&
    /发药了|已发药/.test(t) &&
    !/追溯|漏扫|退药|没发药|未发药|没有发药/.test(t)
  )
    return ask('recordKind', '您是想查这笔发药记录，还是想核对药盒的追溯码有没有采集？这两项需要分开核对。');
  if (v && /清空|清零|全没了/.test(t) && /库存/.test(t) && !/删档|删除|帮我清/.test(t))
    return ask(
      'stockScope',
      '列表中的数量和药品档案是两件事。仅凭当前画面不能确认是否清空了全部库存，先不要重新入库。请核对是否选了筛选条件，以及其他批次是否也显示为零。',
    );
  if (seen('stockScope') && /删除|不见|怎么没|找不回/.test(t))
    return stop(
      '客户反馈库存可能被清空，原因和影响范围未核实',
      '先别重新入库或改数量。请保留原来的库存变动记录，我请同事核对发生变动的时间和范围。',
    );
  if (v && /执行.{0,6}\d+\s*\/\s*\d+/.test(observations) && /退费|修改.*收费/.test(prev) && !error)
    return ask(
      'executionTarget',
      '这张图能看到项目的执行进度，不能据此判断能否退费。您想核对项目执行情况，还是原收费单的退费入口？先不要撤销执行。',
    );
  if (seen('drugSearchScope') && /处方/.test(t) && /搜不到|查不到/.test(t))
    return stop(
      '同一药品在不同处方下检索结果不同，需要核实实际档案类型及适用范围',
      '您已确认另一种处方能搜到这款药。请保留现有档案，不要删档或改药品类型。我请同事核实不同处方的检索范围。',
    );
  if (
    seen('traceSettlement') &&
    paymentPending.test(t) &&
    !/不是|未欠费|没有欠费|取消欠费|没欠费|是否|如果|[？?]/.test(t)
  )
    return stop(
      '客户确认单据欠费或挂账，需核实发药状态与原单采集入口',
      '原单已标记欠费。若已正常发药，漏扫不影响库存扣减。不要为了补码先还款、退费或重复发药。请保留原单和实际售出药盒的原码，不用发送完整码。我请同事核对这笔欠费单的补采方式。',
    );

  if (
    v &&
    trace &&
    sale &&
    /追溯|扫码|扫|补采|^$/.test(t) &&
    /已发药|已出库/.test(v.state ?? '') &&
    !/未发药|未出库|待发药|已退药|退费|已作废/.test(observations) &&
    /应采|已采|漏扫|追溯/.test(observations) &&
    !error
  ) {
    if (
      paymentPending.test(v.state ?? '') &&
      !/筛选|标签|按钮|未欠费|没有欠费|已还款|是否|如果/.test(v.state ?? '')
    )
      return stop(
        '截图显示已发药并涉及欠费，需核实原单',
        '图上显示已发药并涉及欠费。漏扫不影响正常发药扣库存。请保留原单和原包装码，不要为补码先还款或重复发药。我请同事核对欠费和采集记录。',
      );
    if (!/已收费|已结算|已收款/.test(observations + t))
      return ask(
        'traceSettlement',
        '图上显示已发药。漏扫追溯码不影响正常出库扣库存，先不要再发药。原单是已经收款，还是标记了欠费？',
      );
  }

  if (v && /没有可退费的项目|无可退项目/.test(error) && /退费|退药/.test(t + prev)) {
    if (/已发药|已执行|已退药/.test(observations + t))
      return stop(
        '原单已有发药或执行状态且无可退项目',
        '先不要重复提交。请保留原单和“没有可退费的项目”提示，我请同事核对可退范围。',
      );
    return ask(
      'refundItem',
      '图里提示“没有可退费的项目”。先不要重复提交。请核对原单该项是否已收、已退费。药品看是否已发或已退药，诊疗项目看是否已执行。您要退的那一项现在显示什么状态？',
    );
  }

  if (
    delivery &&
    onScreen &&
    !error &&
    /发货|供应商|单号|导入|码上放心/.test(observations + ' ' + v?.summary) &&
    !/删除|退货|已入库|重新导入|未匹配/.test(t + observations) &&
    (!t || /就这|只有|只显示|少了|这张/.test(t))
  )
    return ask(
      'deliveryRows',
      '请保留截图中的遮挡。您说导入后少了药品，先对照同一张发货单，缺少的药在导入前的明细里能看到吗？不用发单号。',
    );

  // 盘点结果和采集数可能来自不同口径，不能用其中一个数直接覆盖另一个。
  if (
    seen('traceCountScope') &&
    /盘点.*(?:出去|弄回|改回|恢复)|(?:总量|库存).{0,8}\d+盒/.test(t) &&
    /盘点|不符|对不上/.test(t)
  )
    return stop(
      '盘点后库存与追溯数量有差异，需比对盘点前后流水和采集数量',
      '先不要再盘点或重复扫码。请保留这笔盘点记录和同一批次的数量，我请同事对照盘点前后的库存变动和采集明细。',
    );
  if (
    !/删除|清空|退货|退款|已售|补采|补扫|怎么录入|上传|报错|失败/.test(t) &&
    ((/追溯码/.test(t) && units.test(t) && /盘点|实际有|库存显示|数量对不上/.test(t)) ||
      (traceCount && onScreen && /批次|库存|追溯/.test(observations) && (!t || /采集|入库过/.test(t))))
  ) {
    if (!seen('traceCountScope'))
      return ask(
        'traceCountScope',
        '先别调整库存或重复扫码。您对比的是同一批次的在库数量和已采集码数，还是整个药品的库存总量？',
      );
    if (onScreen)
      return ask(
        'traceCountBreakdown',
        '这张图还不能说明少了哪些码。请只核对同一批次，在库和已销售的追溯码数量分别是多少？不用发完整码。',
      );
  }

  if (
    !v &&
    /(?:入库|进货).{0,15}效期|效期.{0,10}(?:原来|以前|旧的)/.test(t) &&
    /没(?:有)?显示|还是|原来|旧的/.test(t) &&
    !/修改|填错|已审核/.test(t)
  )
    return ask(
      'receiptLine',
      '先核对新到货这批的批号。旧效期是在库存列表里看到的，还是打开这次入库单，单上也显示旧效期？',
    );
  if (v && /退货/.test(t + prev) && /可退数量.{0,3}(?:0|零)/.test(observations))
    return ask(
      'receiptPosted',
      '画面显示可退数量为 0。先不要再提交退货。您要处理的那条药品明细是在草稿里删掉的，还是已经完成入库后才发现有误？',
    );
  if (
    /入库/.test(t) &&
    /误删|不小心.*删|删掉.*药/.test(t) &&
    /加回|添加|补回|恢复/.test(t) &&
    !/退货|已入库|确认入库|库存清空|档案/.test(t)
  )
    return ask(
      'receiptPosted',
      '先不要重复建单。请确认是正在编辑的入库单里少了一行药，还是其他药品已经提交入库了？',
    );
  if (seen('receiptPosted') && /备注.*(?:填|写)/.test(t) && /退货/.test(prev))
    return ask(
      'receiptLine',
      '先不要为通过校验随便填备注。请确认这笔业务确实要退给供应商，还是只想恢复误删的药品行？',
    );
  if (seen('receiptPosted') && v && !t && /库存信息/.test(observations))
    return ask(
      'receiptLine',
      '库存列表只能看到现有药品。请核对原入库单的明细里还有没有这款药，先别重复入库。',
    );

  if (seen('loginStep') && !v && /手机|登不|登录不了/.test(t) && !/验证码|密码|同时|错误/.test(t))
    return ask(
      'loadingScope',
      '请先确认同一账号在电脑端能否登录，这样能区分账号问题和手机端问题。不用提供账号或密码。',
    );
  if (
    v &&
    /登录|登陆|登不|进不去/.test(t + prev) &&
    /登录|加载|登不/.test(observations + t) &&
    !(/怎么登[录陆]|如何登[录陆]|在哪.*登[录陆]|从哪.*登[录陆]/.test(t) && !/登不|进不去|加载|失败|错误/.test(t + observations))
  ) {
    if (/未开通|没有权限|无权限|停用|冻结|锁定|过期/.test(observations)) return;
    if (/正在加载|加载中/.test(observations))
      return ask(
        'loadingScope',
        '图里停在加载界面。请先确认同一网络下其他页面能否打开，还是只有云诊一直加载？',
      );
    if (!/失败|错误|异常|超时/.test(error) && !/电脑和手机|同时登录|账号忘/.test(t))
      return ask(
        'loginStep',
        '您是在打开软件时一直加载，还是输入账号后才进不去？只需告诉我提示文字，请勿发密码或验证码。',
      );
  }
  if (
    v &&
    /打印|打印机|蓝牙/.test(t + prev) &&
    /找不到设备|没找到可用的打印机|未发现打印机|搜索不到打印机/.test(observations)
  ) {
    if (/蓝牙|已匹配|配对/.test(prev + observations))
      return ask(
        'deviceVisibility',
        '系统蓝牙配对和应用搜索设备是两步。请先看云诊的蓝牙或附近设备权限是否允许，暂时不用解除配对。',
      );
    return ask(
      'deviceVisibility',
      '图里提示没有找到可用的打印机。请先看电脑的打印机列表里能否看到这台设备，状态是就绪还是离线？',
    );
  }
  if (
    v &&
    /处方/.test(prev) &&
    /搜不到|搜索不到|选不到|查不到/.test(prev) &&
    /(?:成药|外治|中药)处方(?:能|可以)(?:找到|搜到|查到)/.test(t) &&
    !error
  )
    return ask(
      'drugSearchScope',
      '同一药品在另一种处方里能搜到，先不要删档或改类型。请核对档案里实际显示的药品类型是什么，不用发患者信息。',
    );
  if (v && /发药人|发药员/.test(prev) && /空白|没有|不显示|找不到/.test(t))
    return ask('staffField', '您刚才在找发药人员。现在是整张列表空白，还是有单据但看不到发药人这一栏？');
  if (v && /权限/.test(t + prev) && !error && !/开通|转让|移交|换绑/.test(t) && !state?.account)
    return ask('account', '先核对登录角色，您用的是管理员账号还是普通成员账号？暂时不用变更权限。');

  // 出库用途决定所需原单。不能先给报损或领用操作，再询问客户用途。
  if (
    /^(?:那|怎么)?出库(?:呢|吗|怎么弄|怎么操作)?[?？]?$/.test(t) &&
    /入库|库存|单据/.test(prev + (state?.goal ?? '') + (state?.visualTrail?.at(-1)?.page ?? '')) &&
    !error
  )
    return ask(
      'outboundKind',
      '您说的出库是销售发药、退给供应商，还是内部领用或报损？先确认用途，避免选错单据。',
    );

  if (v && seen('displayTarget') && !t && !error)
    return ask(
      'displayField',
      '您想让用法或备注直接出现在收费列表，还是点开药品后能看到就可以？不用再发整张图。',
    );

  if (
    !fallback ||
    /删|退药|退费|已收费|改价|金额|清空|盘亏|报损|实收|药品不符|权限|已执行|调价|已核对|都试过|仍然|还是不行/.test(
      t + error,
    )
  )
    return;

  if (
    /收费/.test(t) &&
    /备注|用法|项目明细/.test(t) &&
    /显示|看到|看清|看不到/.test(t) &&
    !/打印|小票|预览/.test(t)
  )
    return ask('displayTarget', '您希望收费人员在屏幕上直接看到这项信息，还是希望它打印在收费单上？');
  if (
    /打印/.test(t) &&
    /不出|没反应|打印不了/.test(t) &&
    !/发票|已经|都试|其他软件|预览/.test(t + prev) &&
    !state?.preview
  )
    return ask('preview', '请先看点打印后有没有出现打印预览。是没有预览，还是能预览但打印机没出纸？');
}

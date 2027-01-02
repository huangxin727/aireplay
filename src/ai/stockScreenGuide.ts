import { serviceRules as confirmed } from '../domain/confirmedRules.js';
import type { SupportStep } from './stockSupport.js';
import type { VisionAnalysis } from './vision.js';

// 只从刚发出的指引恢复当前分支。图上可见的字段不代表客户已完成相应操作。
type Guide = Extract<SupportStep, { text: string }>;
const quantity = { id: '账实不符盘点', chapter: '数量调整' } as const;
const match = { id: '入库档案匹配', chapter: '入库匹配' } as const;
const trace = { id: '入库追溯码', chapter: '档案标识' } as const;
const platform = { id: '码上放心自动上传', chapter: '码上放心同步设置' } as const;
export const mobileExampleQuestion =
  '您这张图是用来对比的示例，还是您自己手机的页面？如果是示例，请只截自己手机的常用功能区，我帮您核对入口。';
const orders = { id: '药师帮订单入库', chapter: '订单空表' } as const;
const app = { id: '码上放心自动上传', chapter: '手机平台' } as const;
const checkout = { id: '零售扫码', chapter: '收费识别' } as const;
const loss = { id: '报损出库', related: '入库追溯码' } as const;
const guides = {
  expiry: {
    ...loss,
    question: true,
    text: '先不要改原单或做报损。请在药品的批次明细里找预警对应的有效期，核对这一批的剩余数量和实际药盒。现在是只有总量，还是能看到这批还剩多少？',
  },
  totals: {
    ...loss,
    question: false,
    text: '库存总量包含多个批次，不能当作这批的报损数量。电脑端请在【库存信息】点药品，切换到【批次信息】，按有效期和批号逐批核对实物。若实物已用完但该批仍有余额，先保留记录。',
  },
  scope: {
    ...loss,
    question: false,
    text: '只核对实际需要处理的批次和实物数量，其他正常批次不要一起报损。近效期提醒本身不能确定损耗。如果实物已经用完而系统还有数量，先请同事查明出库记录，暂时不要提交报损。',
  },
  sheet: {
    id: '全量盘点',
    question: true,
    text: '请先备份盘点表，按弹窗列出的行号逐行对照原始模板的库存编码。编码为空、被改动，还是与原表完全一致？先不要猜填编码或提交盘点。',
  },
  template: {
    id: '全量盘点',
    question: false,
    text: '请在本次全量盘点的【下载模板】中选择与原来相同的方式，在副本里按药品或批次逐行核对。保留模板原有编码，只填实际包装和拆零数量。若原始编码也提示不存在，先暂停导入。',
  },
  sell: {
    id: '零售收费',
    chapter: '零售入口',
    question: false,
    text: '如果是电脑端不开处方的零售，请从顶部【收费】进入，点左上角【+ 收费】，在零售收费单搜索药品。先核对药品和数量，不要在采购入库页录入销售。',
  },
  highlight: {
    ...orders,
    question: true,
    text: '“请先修改高亮部分”还不能确定是哪一项。请点开标色的药品行，看看是药品未匹配，还是进价、入库数量等必填项未填？先不要重复提交。',
  },
  orderType: {
    ...orders,
    question: false,
    text: '药师帮订单导入和拍单识别是两个入口。请先核对名称、规格、厂家，已有同款档案就关联原档案。若当前只有进价和数量，先回到订单明细查看匹配提示，不要改价格来解决匹配问题。',
  },
  photo: {
    ...orders,
    question: false,
    text: '拍单识别结果为空，先确认拍摄的是单张清晰完整的单据。若是已绑定的药师帮订单，可在电脑端【采购入库】→【新增采购入库】→【药师帮订单导入】核对原订单。先确认原单未入库，避免重复录入。',
  },
  audit: {
    ...platform,
    question: true,
    text: '供应商维护了发货单，也不能据此确认这笔上传已验证。请先核对云诊原单的追溯码采集情况，再看平台对应记录的状态和提示。现在显示未验证，还是有具体的失败原因？',
  },
  checked: {
    ...platform,
    question: false,
    text: '如果平台状态已更新，核对一下对应的单据和码数即可。先不要重复入库或重复提交。',
  },
  upload: {
    ...platform,
    question: true,
    text: '采购入库列表为空，不能直接判断平台是否收到追溯码。请先区分是核对入库上传，还是销售出库时看到提示？',
  },
  uploadError: {
    ...platform,
    question: true,
    text: '先不要重新出库。请发出库时提示的原文，或只截提示框并遮住完整追溯码，我帮您区分是库存匹配问题还是上传问题。',
  },
  lookup: {
    ...trace,
    question: true,
    text: '“未匹配到相关库存”要先查药品档案和库存，不能据此确认上传失败。请按名称查找药品，核对厂家、规格和批次还有没有可用数量，先不要重复入库或出库。能找到对应的药品吗？',
  },
  enterStock: {
    ...quantity,
    related: '新到货入库',
    question: true,
    text: '您要录入的是新到货的数量，还是已经有采购记录、实物清点后发现数量不符？新货要走【采购入库】，先不要直接改库存总量。',
  },
  receipt: {
    id: '新到货入库',
    question: false,
    text: '新到货请在电脑端【库存】→【采购入库】→【新增采购入库】选择【手动入库】，选中对应药品，按实际到货单位和数量录入。确认这批货没有重复入库，再核对原单和库存数量。',
  },
  countScreen: {
    ...trace,
    question: true,
    text: '如果您看到的是账面数量、实际数量或批次选择框，先不用改数量。您是想核对库存里的追溯码记录，还是准备在收费前采集药盒上的码？',
  },
  empty: {
    ...orders,
    question: true,
    text: '列表为空时，先不用建档或重复提交。请看【采购入库】里选的导入方式，是药师帮订单还是码上放心发货单？是没有订单可选，还是打开订单后药品明细为空？',
  },
  retry: {
    ...orders,
    question: false,
    text: '如果是药师帮订单，先请管理员在【管理】→【诊所设置】核对药师帮账号绑定。确认没有待保存内容后，检查网络并重新打开同一张订单。若仍无明细，先不要新增药品或重复入库。',
  },
  cancelled: {
    ...orders,
    question: true,
    text: '如果货没到且订单已取消，请先不要点入库。导入列表仍能看到订单，不代表已经增加库存。请核对【采购入库】中是否已经生成并完成了这笔入库单？',
  },
  visibility: {
    ...orders,
    question: false,
    text: '仅凭待入库列表不能确认订单是否会自动消失。请先核对【采购入库】的实际单据状态。若未入库，先保留原记录，不要为了清掉列表而提交入库。',
  },
  mobile: {
    ...app,
    question: false,
    text: '手机端不用单独开通码上放心。先在电脑端核对诊所是否完成平台绑定。通用版不支持相关追溯码功能，其他支持的版本如果电脑端已能用，就把手机 App 更新到最新版。',
  },
  appCheck: {
    ...app,
    question: false,
    text: '如果已更新到最新版本，先保存好当前工作，退出光谱云诊 App 再重新登录。若电脑端已能用，重新登录后手机仍没有入口，请售后核对账号和绑定状态，不用重复绑定。',
  },
  separate: {
    ...app,
    question: false,
    text: '码上放心是第三方平台，使用云诊的手机端功能无需单独在手机上开通。先请管理员核对电脑端是否已绑定。若已绑定，检查云诊 App 版本并重新登录，再看入口是否出现。',
  },
  search: {
    ...checkout,
    question: true,
    text: '如果您扫的是药盒上的码，请先用药品名称搜索，不要提交收费。能找到名称、规格和厂家都一致的药品吗？这一步只核对药品能否识别。',
  },
  barcode: {
    ...checkout,
    question: true,
    text: '按名称能找到药品，接下来核对药盒条形码和档案里的追溯码标识码（药盒追溯码前 7 位）。请只告诉我标识码是空的、一致还是不一致，不用发完整码。',
    related: '入库追溯码',
  },
  barcodeHelp: {
    ...trace,
    question: false,
    text: '请让有权限的同事在电脑端【库存信息】点对应药品，打开【库存详情】。核对厂家和规格，确认标识码为空后再填写药盒追溯码前 7 位并保存。若已有不同标识码，先别覆盖。回到收费页重新搜索核对，别重复收费。',
  },
  importedCodes: {
    ...platform,
    related: '入库追溯码',
    question: false,
    text: '码上放心导入后如果已经带出追溯码，请先核对药品、批次和已带出的码数，避免重复采集。销售发药时仍需核对实际交付的药盒。',
  },
  scanRequired: {
    id: '入库追溯码',
    chapter: '收费前采集',
    question: true,
    text: '先分清采集环节。即使入库已带出追溯码，也要核对实际发出的药盒。您现在是采购入库时想直接带出码，还是在收费发药前采集？当地是否要求上传，需要按实际业务要求确认。',
  },
  choose: {
    id: '入库追溯码',
    chapter: '收费前采集',
    question: false,
    text: '如果入库时已经带出码，先核对本批已采集记录，避免重复扫。出库时请按实际发出的药盒扫码或输入完整追溯码，不要随意选择其他盒的码。',
  },
  unrecorded: {
    id: '入库追溯码',
    chapter: '收费前采集',
    question: true,
    text: '“未录入”只说明当前页面还没录入这项，不能据此判断入库时是否采集过。您现在准备收费出库，还是在采购入库时录入？',
  },
  outbound: {
    id: '零售扫码',
    chapter: '收费前采集',
    question: false,
    text: '还没收费发药时，在当前采集窗口找到“扫码或输入追溯码”，扫描实际要交付的药盒，逐项核对应采和已采数量。数量不符先不要提交，已收费发药的单据也先别重做。',
  },
  inputCode: {
    id: '零售扫码',
    chapter: '收费前采集',
    question: true,
    text: '请先点采集窗口的输入框，用扫码枪扫实际发出那盒药的追溯码，也可以手动输入。再看对应行的已采数量有没有变化。是找不到输入框，还是扫了数量仍没变？',
  },

  localRecords: {
    ...trace,
    related: '入库追溯码',
    question: false,
    text: '追溯码列表为空不能说明药品没有入库。请到【库存信息】查这款药，打开【批次信息】核对这一批，再点击【追溯码】列的数字看已采集数量。先不要重新入库。',
  },
  verifyIdentity: {
    ...trace,
    question: false,
    text: '请先核对药品名称、厂家、规格。确认是同一药品且确实为空后，在【库存详情】的追溯码标识码栏填写药盒追溯码前 7 位，保存后再试。已有不同标识码时先不要覆盖。',
  },
  safeEdit: {
    ...quantity,
    id: '采购入库纠错',
    related: '采购入库纠错',
    question: false,
    text: '请在【采购入库】打开对应原单，确认批次后用【修改】核对录错的数量，保存后重新打开同一张单检查。若按钮不可用或保存后仍未更新，先不要再次修改。',
  },
  heading: {
    ...quantity,
    question: true,
    text: '请问您是在报表里看到“采购入库修改”这一列，还是想修改一张已录入的采购单？如果是报表，告诉我表名和列名就行，不用发整份明细。',
  },
  report: {
    ...quantity,
    question: true,
    text: '要区分采购入库和修改产生的变动，需要核对具体报表的统计口径。请告诉我导出时选的报表名称，先不改采购单，也不要把两列直接相加。',
  },
  version: {
    ...quantity,
    question: false,
    text: '目前不能从这列状态判断是否由版本更新引起。请以同一笔采购入库单的实际状态为准。如果原单已完成但列表仍显示待入库，请保留两处状态截图，遮住单号和个人信息后再核对。',
  },
  matched: {
    ...match,
    question: false,
    text: '已有档案也可能需要手动关联。现在请核对编码列是否已变成数字、其他行是否还有“未匹配”。不用为同一款药再建档。',
  },
  scanWhere: {
    ...trace,
    question: true,
    text: '入库和扫码识别要分开核对。请问是在收费时扫不出药品，还是已经打开【批次信息】却看不到采集记录？不用发送完整追溯码。',
  },
  missing: {
    ...trace,
    related: '入库追溯码',
    question: true,
    text: '先核对这批药原来有没有采集记录。打开【库存信息】→药品→【批次信息】，点对应批次【追溯码】列的数字。能看到已采集的码吗？先别重复扫。',
  },
  archived: {
    ...trace,
    related: '入库追溯码',
    question: false,
    text: '已入库不用再建入库单。在【库存详情】先核对追溯码标识码与药盒前 7 位，再切到【批次信息】点对应批次的【追溯码】数字，看是否已有采集记录。若标识码不符，先不要覆盖。',
  },

  quantity: {
    ...quantity,
    question: true,
    text: '先不用改药品档案。请看【库存】左侧，原单填错数量要查【采购入库】，已有入库记录但实物对不上要查【盘点】。您是原单填错了，还是清点时发现差异？',
  },
  locate: {
    ...quantity,
    question: true,
    text: '请先回到【库存】左侧菜单。原单填错请点【采购入库】找原单，核对实物差异请点【盘点】。您现在能看到这两个入口吗？',
  },
  correct: {
    ...quantity,
    id: '采购入库纠错',
    question: true,
    text: '请在【库存】→【采购入库】打开填错数量的原单，先不要用报损抵消。原单有修改入口吗？这批药有没有发生销售或出库？',
  },
  verify: {
    ...quantity,
    id: '采购入库纠错',
    question: true,
    text: '先别再次改数量。请重新打开同一张采购入库单，对照同一批药，看看是保存时有提示，还是保存后重新打开原单数量仍没变？',
  },
  count: {
    ...quantity,
    question: false,
    text: '少量药品已有采购入库记录、清点后确有差异时，在【库存】→【盘点】→【新增盘点】→【临时盘点】搜索药品。按单位填写【实际数量】，核对实物和批次后再完成盘点。',
  },
  pending: {
    ...quantity,
    question: true,
    text: '先不要重复入库。请在【库存】→【采购入库】查同一笔原单，核对药品和数量。原单也显示待入库，还是原单已经完成、只有另一张列表显示待入库？',
  },
  required: {
    ...match,
    question: true,
    text: '请先检查入库单上标红的必填项，再看各药品行的编码列。有没有显示“未匹配”的行？先不用重新导入订单。',
  },
  match: {
    ...match,
    question: true,
    text: '请点编码未匹配这一行的【药品名称】，在下拉列表里找已有档案。名称、规格和厂家都一致才能关联，先不要重复建档。能找到对应档案吗？',
  },
  select: {
    ...match,
    question: false,
    text: '请在【药品名称】下拉列表选中核对一致的档案。再看左侧编码是否从“未匹配”变成数字，并检查其余行和标红的必填项。编码还没变时先别提交。',
  },
  create: {
    ...match,
    question: false,
    text: '确认库存中确实没有该药档案且有建档权限后，点击未匹配行的【药品名称】，在下拉列表底部点【+ 新增】。按药盒核对名称、规格和厂家，建档关联后看编码列是否变成数字。有同款档案就直接选已有档案。',
  },
  checkoutIdentity: {
    ...trace,
    question: true,
    text: confirmed.R87.verify,
  },
  identify: {
    ...trace,
    question: true,
    text: '请在【库存信息】打开对应药品的【库存详情】，核对条形码和追溯码标识码。标识码只看药盒追溯码前 7 位。这里是空的、和药盒一致，还是不一致？无需发完整码。',
  },
  each: {
    ...trace,
    question: false,
    text: '维护档案时，同一药品的标识码只核对前 7 位，无需逐盒填进档案。在【批次信息】可核对每盒采集记录。仍在库的漏采码只能修改原采购入库单补采，已经采集的不要重复扫。',
  },
  locateCode: {
    ...trace,
    question: true,
    text: '您是要查已入库药品每盒的追溯码，还是要在采购入库时录入？已入库可先在【库存信息】点药品，再看【批次信息】。',
  },
  detail: {
    ...trace,
    question: false,
    text: '【库存详情】里的标识码只用于识别药品。要看每盒的记录，请切换到【批次信息】，找到对应批次，点【追溯码】列的数字，核对已采集数量。',
    related: '入库追溯码',
  },
  collectedCodes: {
    ...trace,
    question: false,
    text: '在【库存信息】点药品名称，打开【批次信息】，点对应批次【追溯码】列的数字，可核对采集记录。仅凭采集数量不能判断哪些没卖出，先别重复补扫。',
  },
  collect: {
    id: '入库追溯码',
    question: false,
    text: '正在【采购入库】时，点药品行右侧的追溯码图标。'+confirmed.R82.amend,
  },
  records: {
    ...platform,
    related: '入库追溯码',
    question: true,
    text: '要查云诊已入库的药品，请到【库存信息】点药品，打开【批次信息】核对批次和追溯码。码上放心的上传列表只反映上传情况。您要看本地库存，还是核对平台上传记录？',
  },
  uploads: {
    ...platform,
    question: false,
    text: '在码上放心模块先核对日期范围、业务类型和上传状态筛选，再查这笔采购入库。若仍查不到，请核实云诊原单有没有采集追溯码，并请管理员核对【诊所设置】里对应入库方式的自动上传选项。先不要重复入库。',
  },
  source: {
    ...platform,
    question: false,
    text: '用【码上放心入库】要先完成绑定，还需要供应商在码上放心维护了这批发货单。可在电脑端点【发货单导入】，按日期和供应商查单。找到后先核对药品和数量，不要重复导入。',
  },
  sync: {
    ...platform,
    question: true,
    text: '云诊向码上放心上传需要完成绑定、开启对应的自动上传选项，并实际采集追溯码。您这边已经在云诊完成绑定了吗？',
  },
  bound: {
    ...platform,
    question: false,
    text: '请管理员在电脑端【管理】→【诊所设置】→码上放心设置里核对原单来源对应的采购入库自动上传选项。再看这笔入库单是否采集了追溯码，最后到平台核对记录。仅凭绑定成功还不能确定这笔已上传。',
  },
} satisfies Record<string, Guide>;
const sent = new Map(Object.entries(guides).map(([key, g]) => [g.text, key]));
export const isScreenGuide = (reply: string) => sent.has(reply);

// 只有客户明确描述异常才拦截，防止把截图上的示例文字当成已发生的业务。
export function stockIntegrityRisk(
  text: string,
  previous = '',
): { reason: string; notice: string } | undefined {
  const t = text.replace(/\s/g, '');
  if (
    /入库/.test(t) &&
    /票据|发货单|实物|药盒/.test(t) &&
    /药品不一致|药品不一样|品名不符|药名不对|入库.{0,5}变(?:成|为)|入库就变|不是同一种药/.test(t)
  )
    return {
      reason: '入库药品和票据或实物可能不一致，需要核实原单、匹配档案和历史流水',
      notice:
        '请先暂停这笔入库，不要修改药品档案或重复提交。请保留原单和对应药盒，我请同事核对票据、药品匹配关系和已有记录。',
    };
  if (
    (/追[溯朔索]码/.test(t + previous) || /药少码多|码多药少/.test(t)) &&
    /删.*(?:更多|变多|越来越多)|药少码多|码多药少|保存.*越.*多/.test(t)
  )
    return {
      reason: '追溯码与实物数量不符或保存后异常增加，请核对同批次采集与销售出库记录',
      notice:
        '请先暂停改码，保留当前批次记录，不要继续删码、补扫或额外做出库。我请同事核对这批药的采集和出库明细。',
    };
}
function importPrerequisites(t: string, last?: string) {
  if (
    /手机|权限|错绑|删除|换绑|药品不符|重复|医保|失败|未匹配|没同步|未同步|不同步|不上传|没上传|未上传/.test(t)
  )
    return;
  if (/码上放心入库/.test(t) && /别的|其他|其它|不是在药师帮/.test(t) && !/同步|上传|失败|找不到/.test(t))
    return guides.source;
  if (last === 'source' && /同步|上传/.test(t)) return guides.sync;
  if (last === 'sync' && /^(?:已(?:经)?)?绑(?:定)?好了?$|^(?:已(?:经)?)?绑定了$/.test(t)) return guides.bound;
}
// 这些检查同时适用于桌面和手机，只对明确的状态或上一条指引作出反应。
export function stockVisualCheck(t: string, prior = '', v?: VisionAnalysis): SupportStep | undefined {
  const last = sent.get(prior);
  if (
    v?.conflict ||
    v?.stepTransition === 'unrelated' ||
    v?.issueType === 'system_bug' ||
    /撤销|作废|退款|投诉|权限|另外|医保|删除|退费|退药|退货|已售|已出库|已发药|已收费|帮我改/.test(t)
  )
    return;
  const note = [v?.popupErrorText, v?.errorText, v?.formAnomaly, v?.state].join(' ');
  if (/近效期|最近有效期|快过期/.test(t) && /库存|批次|总量|用完|数量/.test(t) && v?.page === '库存信息')
    return guides.expiry;
  if (last === 'expiry' && /总量|总数量|库存总/.test(t)) return guides.totals;
  if ((last === 'expiry' || last === 'totals') && /报损/.test(t)) return guides.scope;
  if (/盘点/.test(t) && /库存编码不存在|库存编码无效/.test(note)) return guides.sheet;
  if ((last === 'sheet' || last === 'template') && /编码.*一致|还是.*不存在|仍.*失败/.test(t))
    return { reason: '模板编码与原表相同仍无法导入，需核实库存档案及本次盘点范围' };
  if (
    last === 'sheet' &&
    ((v && !t && /表格|库存编码|盘点|模板|Excel/i.test(v.summary + ' ' + v.pageTitle)) ||
      /怎么改|怎么修改|空的|改了/.test(t))
  )
    return guides.template;
  if (last === 'template' && /怎么改|怎么修改/.test(t))
    return {
      id: '全量盘点',
      question: false,
      text: '在新模板按相同药品和批次找到对应行，仅把已核对的实物数量填入实际包装数量、实际拆零数量。不要按旧行号整行覆盖。找不到对应药品时先停止导入。',
    };
  if (v && v.terminal !== '手机' && v.page === '采购入库' && /在哪里卖药|哪里卖药|怎么零售|零售入口/.test(t))
    return guides.sell;
  if (/先修改高亮/.test(note) && /入库|拍单/.test(t)) return guides.highlight;
  if (last === 'highlight' && /药师帮/.test(t) && /匹配/.test(t)) return guides.orderType;
  if ((last === 'orderType' || last === 'highlight') && /拍单/.test(t) && /空白|没数据|识别不/.test(t))
    return guides.photo;
  if (v && /码上放心/.test(t) && /未验证|没有验证/.test(t) && /入库|货单/.test(t)) return guides.audit;
  if (last === 'audit' && /好了|有延迟|更新了/.test(t) && !/没好|没更新/.test(t)) return guides.checked;
  if (
    last === 'checked' &&
    !v &&
    /入库/.test(t) &&
    /没采集|漏扫/.test(t) &&
    /追溯码/.test(t) &&
    !/销售|出库|发药|收费|卖/.test(t)
  )
    return guides.collect;
  if (v?.page === '采购入库' && /追溯码/.test(t) && /上传/.test(t) && /暂无数据|空白/.test(note))
    return guides.upload;
  if (last === 'upload' && /出库/.test(t)) return guides.uploadError;
  if (/未匹配到相关库存/.test(note) && (last === 'uploadError' || /扫码|出库|追溯码/.test(t)))
    return guides.lookup;
}
export function mobileStockGuide(text: string, prior = '', v?: VisionAnalysis): SupportStep | undefined {
  const t = text.trim();
  const last = sent.get(prior);
  if (
    (v && (v.conflict || v.stepTransition === 'unrelated' || v.issueType === 'system_bug')) ||
    /支付码|付款码|退款|撤销|已收费|已发药|退药|另外(?!一个)|删除|医保|权限|投诉|不一致|错绑/.test(t)
  )
    return;
  if (
    v?.terminal === '手机' &&
    v.page === '收费单' &&
    /扫码|扫不/.test(t) &&
    /不出来|扫不|无反应|没反应/.test(t) &&
    /码上放心|追溯码|条形码/.test(t)
  )
    return guides.search;
  if (
    v?.terminal === '手机' &&
    (/(?:没有|找不到|不显示|看不到)码上放心|码上放心.*(?:没有|不显示|找不到)/.test(t) ||
      (prior === mobileExampleQuestion &&
        /手机|我的|自己/.test(t) &&
        /码上放心/.test(v.summary) &&
        /未找到|没有|缺少|找不到|未显示|未见|看不到/.test(v.summary)))
  )
    return guides.mobile;
  if (
    last === 'locateCode' &&
    v?.terminal === '手机' &&
    /不显示|看不到|找不到/.test(t) &&
    /数量|盘点|批次/.test(v.summary)
  )
    return guides.countScreen;
  if (v?.terminal === '手机' && v.page === '采购入库' && /码上放心入库/.test(t))
    return importPrerequisites(t, last);
  if (!v && (last === 'source' || last === 'sync'))
    return importPrerequisites(t.replace(/[。？！?!\s]/g, ''), last);
  if (last === 'mobile' && /另一个|另外一个|单独|app|软件/i.test(t)) return guides.separate;
  if (last === 'mobile' && /^(?:可以|是的|能用|已绑定|正常|能|还是没有|仍然没有|还是找不到)[。！!]*$/.test(t)) return guides.appCheck;
  if ((last === 'appCheck' || last === 'separate') && /还是没有|仍然没有|还是找不到|还是不行/.test(t))
    return { reason: '请核对手机端版本、绑定关系及当前账号功能开放情况' };
  if (last === 'search' && /能找到|可以搜|名字可以|名称可以|搜得到|^可以$/.test(t) && !/不能|不可以|没/.test(t))
    return guides.barcode;
  if (last === 'barcode' && /怎么绑定|如何绑定|在哪里|空的/.test(t)) return guides.barcodeHelp;
  return;
}

export function stockScreenGuide(text: string, prior = '', v?: VisionAnalysis): SupportStep | undefined {
  const t = text.replace(/[，。？！,?!\s]/g, '').replace(/追[朔索]码/g, '追溯码');
  const last = sent.get(prior);
  if (
    (!t && !v) ||
    t.length > 120 ||
    /医保|监管|社保|退药|退费|撤|删除|作废|换绑|错绑|绑错|串码|权限|远程|投诉|打印|手机|平板|移动端|另外|顺便|冲销|拆零|重复扣|已收费|已卖|已售|已发药|已销售|已出库/.test(
      t,
    )
  )
    return;
  if (
    v &&
    (v.issueType === 'system_bug' ||
      v.conflict ||
      v.stepTransition === 'unrelated' ||
      v.terminal === '手机' ||
      v.page === '医保对码')
  )
    return;
  if (
    v &&
    v.page &&
    !['未知', '采购入库', '库存信息', '零售收费', '收费单', '药房', '码上放心'].includes(v.page)
  )
    return;
  const note = [v?.popupErrorText, v?.errorText, v?.formAnomaly, v?.state].join(' ');
  if (/权限|锁定|重复入库|已销售|已出库|错绑|已关联其他|重复采集|已使用/.test(note)) return;
  // R01 只读核对采集记录。未确认可否筛选未售出码，不能从数量为零推断应补录。
  if (v?.page === '库存信息' && !v.hasErrorPopup && !v.errorText && !v.popupErrorText &&
      t.includes('追溯码') && /未售出|没有售出|没卖出|未销售/.test(t) &&
      /看|查|找/.test(t) && !/采集|补扫|上传|筛选|入库|录入/.test(t))
    return guides.collectedCodes;
  if (
    v?.page === '采购入库' &&
    /取消发货|没发货|没有发过来|货没到/.test(t) &&
    /待入库/.test(note) &&
    /入库|订单/.test(t) &&
    !/已入库|已经入库|已完成/.test(t)
  )
    return guides.cancelled;
  if (last === 'cancelled' && /消失|不见|一直显示/.test(t)) return guides.visibility;
  if (/取消|退货/.test(t)) return;
  if (
    v?.page === '采购入库' &&
    /暂无数据|明细为空|列表为空|没有数据/.test(note + ' ' + v.summary) &&
    /导入|订单/.test(t)
  )
    return guides.empty;
  if (last === 'empty' && /没有|为空|没.*数据|药师帮/.test(t) && !/码上放心/.test(t)) return guides.retry;
  if (last === 'retry' && /还是|仍|不行/.test(t))
    return { reason: '订单明细仍为空，请核实绑定和订单同步，避免重复录入' };
  if (v && /追溯码/.test(t) && /未录入|未采集/.test(note)) {
    if (/必须|一定要|都要扫/.test(t)) return guides.scanRequired;
    if (/没.*录入|没有采集/.test(t)) return guides.unrecorded;
  }
  if (last === 'choose' && /码上放心/.test(t) && /出现|带出/.test(t) && !/没有|不显示|不对/.test(t))
    return guides.importedCodes;
  if (last === 'scanRequired' && /直接选|选择|自动带出/.test(t)) return guides.choose;
  if (
    (last === 'unrecorded' || last === 'scanRequired') &&
    /出库|发药前|待收/.test(t) &&
    !/已|完|了|漏|忘/.test(t)
  )
    return guides.outbound;
  if (last === 'outbound' && /怎么操作|怎么扫|如何扫/.test(t)) return guides.inputCode;
  if (!v && /^(?:老师|您好|请问)*(?:采购)?入库修改是(?:指)?什么(?:意思)?$/.test(t)) return guides.heading;
  if (last === 'heading' && ((v && !t && /表格|报表|采购入库修改/.test(v.summary)) || /报表|导出|表格/.test(t)))
    return guides.report;
  if (last === 'report' && /采购入库/.test(t))
    return { reason: '客户核对报表中的采购入库与采购入库修改两列，请确认具体统计口径' };
  if (/追溯码/.test(t) && /^(?:怎么|如何)(?:兑|核对)追溯码$/.test(t)) return guides.locateCode;
  if (last === 'pending' && /更新|版本/.test(t)) return guides.version;
  if (last === 'select' && /能行|成功|可以了|匹配上/.test(t) && !/没|不行|失败/.test(t)) return guides.matched;
  if (/入库后/.test(t) && /扫追溯码/.test(t) && /不显示|扫不到|没显示/.test(t)) return guides.scanWhere;
  if (last === 'scanWhere' && v && /未录入|未采集/.test(note)) return guides.missing;
  if ((last === 'scanWhere' || last === 'missing') && v?.page === '库存信息' && /已.*入库|怎么操作/.test(t))
    return guides.archived;
  if (
    (last === 'uploads' || last === 'records') &&
    v &&
    !t &&
    (v.page === '库存信息' || (/追溯码/.test(v.pageTitle ?? '') && /在库|已出库/.test(note)))
  )
    return guides.localRecords;
  const inventory = !v || v.page === '库存信息' || v.page === '采购入库' || v.module === '库存管理';
  if (
    v?.page === '库存信息' &&
    /库存(?:总量|数量)?在*哪.{0,4}(?:输入|录入|填写)/.test(t) &&
    !/预警|价格|批号|批次|追溯码|单位/.test(t)
  )
    return guides.enterStock;
  if (last === 'enterStock') {
    if (/^(?:是)?新(?:录入|入库|进|到|到货)(?:的)?$/.test(t)) return guides.receipt;
    if (/实物|清点|账实不符/.test(t)) return guides.count;
  }
  const inbound = /入库/.test(t) || last === 'required' || last === 'match' || v?.page === '采购入库';
  if (
    /报损/.test(t) &&
    !(
      /入库.{0,6}数量.{0,3}错/.test(t) &&
      /报损(?:处理不了|不行|不了)/.test(t) &&
      !/报损.{0,5}错|已报损/.test(t)
    )
  )
    return;
  if (
    inventory &&
    /入库.{0,6}数量.{0,3}(?:搞错|填错|录错)/.test(t) &&
    v &&
    !/出库|销售|卖了|已审核/.test(t + note)
  )
    return guides.correct;
  if (inventory && /入库/.test(t) && /待入库/.test(t + note) && /操作过|已入库|入库了|已经入库/.test(t))
    return guides.pending;
  if (
    inventory &&
    /库存/.test(t) &&
    /修改|怎样改|怎么改|哪里改|调整/.test(t) &&
    !/库存不足|价格|单位|有效期|批次|预警|进价|库存信息|库存设置|规格|入库单|追溯码|禁售|仓库|成本|可售|出售|销售|出库|负库存|不足|批号|预警/.test(
      t,
    ) &&
    v
  )
    return guides.quantity;
  if (last === 'quantity' || last === 'locate') {
    if (inventory && /^(?:在|要在)?(?:哪里|哪儿|怎么|在哪)(?:改动?|调|点)(?:呢|啊)?$|画.*圈|标一下/.test(t))
      return last === 'locate'
        ? { reason: '已说明库存菜单位置，客户仍需要界面标注，请结合实际页面协助定位' }
        : guides.locate;
    if (/填错|录错|写错|乱填|原单错/.test(t)) return guides.correct;
    if (/账实|清点|实物|少量|盘点/.test(t)) return guides.count;
  }
  if (last === 'correct' || last === 'verify') {
    if (
      /^(?:有修改(?:入口|按钮)?|可以修改)(?:还)?(?:没有|没|未)(?:销售|出库)(?:也?(?:没有|没|未)(?:销售|出库))?$/.test(
        t,
      ) &&
      /(?:没|未|没有)销售/.test(t) &&
      /(?:没|未|没有)出库/.test(t) &&
      !v
    )
      return guides.safeEdit;
    if (/已审核|灰色|没.*修改|保存后.*没变|返回.*原来|已经卖|卖了|出库了/.test(t))
      return { reason: '原单不可编辑、存在后续业务或保存后数量未更新，请核对原单和变动记录' };
    if (/改不过来|改了|改不动|修改过|没生效|没变/.test(t)) return guides.verify;
  }
  if (last === 'pending' && /已经完成|已完成|原单.*已入库/.test(t))
    return { reason: '原单与列表状态可能不一致，请核对入库记录，避免重复入库' };
  const emptyRows = Boolean(v && /暂无数据|列表为空|明细为空/.test(note));
  if (inbound && /完善入库单信息/.test(note) && !/未匹配/.test(note)) return guides.required;
  if (
    inbound && !emptyRows &&
    !/对码|医保|收费|销售/.test(note + t) &&
    (/未匹配|编码不匹配|不匹配编码/.test(note + t) || (last === 'required' && /^有的?$/.test(t)))
  )
    return guides.match;
  if (!emptyRows && (last === 'match' || last === 'select')) {
    if (/分店/.test(t+note) && /新增|怎么建档|如何建档|没有档案|找不到档案/.test(t)) return {...match,question:false,text:confirmed.R86.branch};
    if (/怎么建档|如何建档|没有档案|^没有$|找不到档案/.test(t)) return guides.create;
    if (/^(有的?|有档案|已建档|找到了|能找到)$/.test(t)) return guides.select;
    if (/不一样|不一致|匹配不了|还是不行/.test(t))
      return { reason: '药品档案无法准确匹配，需核对名称、规格和厂家' };
  }
  if (/(?:追溯码|条形码).{0,8}未绑定(?:商品|药品)档案/.test(note)) {
    if (v?.terminal==='电脑' && /收费|零售/.test((v.page ?? '')+note) && !/器械|医保/.test(t+note)) return guides.checkoutIdentity;
    return guides.identify;
  }
  if (last==='checkoutIdentity') {
    if (/条形码.{0,4}(?:空|没有)/.test(t)) return {...trace,question:false,text:'先核对同名、同规格、同厂家，确认档案已启用且允许销售，条形码确实为空才补商品条形码，不要填追溯码前 7 位。'};
    if (/^(?:是)?空的?$/.test(t)) return {...guides.checkoutIdentity,text:'先核对是条形码还是追溯码标识码为空。条形码对照商品条码，药品追溯码标识码看前 7 位。您扫的是哪种码？'};
    if (/一致|一样|报错|还是不行|对不上/.test(t)) return {reason:'核对药品档案与原提示，不能覆盖编码或重复入库'};
  }
  if (last === 'identify' || last==='checkoutIdentity') {
    if (/不一致|不一样|不是同|不相符|对不上/.test(t))
      return { reason: '药品档案与药盒不符，不能覆盖标识码，请核对对应档案' };
    if (/每.*盒|逐盒/.test(t)) return guides.each;
    if (/^(?:标识码)?(?:是)?空的?$/.test(t)) return guides.verifyIdentity;
    if (/^(?:完全)?一致(?:的)?$|一样的|还是不行/.test(t))
      return { reason: '已核对标识码仍无法扫码，请核对当前档案和采集入口' };
  }
  if (/找不到追溯码.*在哪|追溯码在哪.{0,4}(?:看|找|操作)/.test(t) && !/销售|收费|出库/.test(t))
    return guides.locateCode;
  if (last === 'locateCode' && v?.page === '库存信息' && /只显示|一盒|标识码/.test(t + note))
    return guides.detail;
  if (
    (last === 'detail' || last === 'locateCode') &&
    /^(?:入库)?追溯码(?:怎么|如何)(?:导入|录入|采集)$/.test(t)
  )
    return guides.collect;
  if (/码上放心/.test(t) && /怎么.*看|哪里.*看|如何.*看/.test(t) && /已.*入库/.test(t)) return guides.records;
  if (last === 'records' && /平台|码上放心|上传/.test(t)) return guides.uploads;
  return importPrerequisites(t, last);
}

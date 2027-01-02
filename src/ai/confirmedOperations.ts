import { serviceRules } from '../domain/confirmedRules.js';
import { billingFacts, separateRefundRows } from '../domain/billingProgress.js';
import { refundView, splitBillText } from '../domain/billEvidence.js';
import { mentions } from '../domain/supportPolicy.js';
import type { Advice, Turn } from './confirmedGuidance.js';

const { R05, R38, R39, R40, R41, R42, R43 } = serviceRules;
const answer = (id: keyof typeof serviceRules, text: string): Advice => ({ id, text });

// 医保进销存的失败回执是转接条件。不要对同一张图走普通退药、重传或码上放心流程。
export function insuranceReturn({ text, image, state, previous }: Turn): Advice | undefined {
  const current = [text, image?.pageTitle, image?.state, image?.summary, image?.errorText, image?.popupErrorText].join(
    ' ',
  );
  if (!current.includes('进销存') || !mentions(current, ['上传失败', '上传不成功', '上传异常', '上传不了'])) return;
  const refund =
    mentions(current, ['退费', '销售退货', '销售冲销']) ||
    (state?.billing?.task === 'refund' && previous?.includes('退费'));
  if (
    refund &&
    (current.includes('医保') || image?.module === '医保与追溯码') &&
    (!current.includes('码上放心') || image?.pageTitle?.includes('进销存'))
  )
    return { id: 'R40', ...R40 };
}

export function confirmedRefund({ text: t, state, image, previous }: Turn): Advice | undefined {
  if (
    state?.trace ||
    state?.askedSlots?.includes('refundItem') ||
    (state?.billing?.payment && state.billing.payment !== 'paid')
  )
    return;
  const facts = t + ' ' + (image?.state ?? '');
  if (
    /退费中|退款中|失败|异常|医保|到账|支付|退钱|撤销退|重收|重新收费|退差价|部分收费|欠费|未收款|未收费|整单已退|全单已退|已全部退|多收|少收|扣费|退多少|应退多少|没有可退|无可退|撤销不了|不能撤销|不退了|不退费|重新发药|重复|权限|另一个|其他患者/.test(
      facts,
    )
  )
    return;
  const follow = state?.workflowId === 'R05' || state?.billing?.task === 'refund';
  const view = image?.bill && refundView(image.bill);
  const raw = image?.state ?? '';
  const lookingForRefund = (follow || previous?.includes('退费')) &&
    (!t || mentions(t,['没有','找不到','没看到','在哪','哪里','没找到','点哪']));
  const billPage = image && (image.page === '收费单' || image.page === '零售收费' || image.pageTitle === '收费');
  if (billPage && (lookingForRefund || t.includes('退费')) &&
      (view === 'openPaidList' || (!image.bill && raw.includes('草稿') && mentions(raw,['空白','为空']) &&
        raw.includes('已收') && raw.includes('左侧')))) return answer('R05',R05.openPaidList);
  if (billPage && lookingForRefund && !view && image.bill?.payment==='草稿' && image.bill.empty)
    return answer('R05','当前打开的是空白草稿。请在【收费】切到【已收】，点开原来收过费的那笔单，再看右下角【退费】。');
  if (
    mentions(t, ['退费同时退药', '退费时同时退药', '退费自动退药', '退费时自动退药', '退费同步退药']) &&
    mentions(t, ['默认', '设置', '开启', '哪里开', '怎么开', '在哪开']) &&
    !mentions(t, ['已开启', '已经开启', '关闭后', '已经设置', '设置了', '取消'])
  )
    return answer('R05', R05.setting);
  const retail = follow && mentions(t, ['直接在收费', '收费栏', '零售开的', '零售单']);
  // 客户澄清原单来源时，看错页面不等于换了目标。这里只指回原单，不沿用旧图的收款与退药状态。
  if (retail && state?.workflowId==='R05' && image?.module==='问诊' && !image.bill &&
      !mentions(t,['处方','改价','开新单','挂单','添加','打印']))
    return answer('R05','您这笔是零售单。请回【收费】→【已收】，点开这笔原单，核对剩余药品的可退数量和金额，已退项目不用再退。');
  const refundGoal =
    mentions(t, ['退费', '退药', '修改处方', '改处方']) ||
    (follow && (!t || mentions(t, ['输液', '执行', '灰色', '点不了', '怎么办'])));
  if (!refundGoal && !retail) return;
  const progress = billingFacts(state?.billing, t, image?.state);
  if (progress?.conflict || view === 'conflict') return;
  if (image?.bill && view === 'hold') {
    if (billPage && ['已收','未知'].includes(image.bill.payment)) return answer('R05',R05.rowCheck);
    return;
  }
  if (
    refundGoal &&
    mentions(facts, ['输液', '已执行', '已经执行', '执行过了']) &&
    !mentions(facts, [
      '执行失败',
      '撤销失败',
      '未见已执行',
      '没有已执行',
      '无法撤销',
      '打印',
      '退费记录',
      '退药记录',
    ]) &&
    !/未执行|没有执行|没执行|已撤销|已退费|零元|0元项目|执行.{0,6}\d+\s*\/\s*\d+/.test(facts) &&
    !/历史|筛选|是否|别的患者|另一张|修改金额|改价|输液器|输液瓶/.test(facts)
  )
    return answer('R05', R05.infusion);
  if (!t.includes('退费') && !retail && !(follow && (!t || mentions(t, ['退药', '灰色', '点不了', '怎么办'])))) return;
  if (image && !billPage) return;
  // 只读本次选中单据的项目行、药品行，不从金额、灰色按钮或上一张图推算退费状态。
  if (/已执行|待收/.test(facts)) return;
  const { items } = splitBillText(raw);
  if (!view && !separateRefundRows(facts)) {
    if (items.some(item=>item.includes('已退费')) && items.some(item=>item.includes('未见退费标记')))
      return answer('R05',R05.rowCheck);
    return;
  }
  if (image?.bill && !['已收','未知'].includes(image.bill.payment)) return;
  if (mentions(facts, ['未见已退药', '未见已发药', '未见待发药'])) return;
  if (
    view === 'noReturn' || (!view && mentions(facts, ['已退药', '未发药', '待发药'])) ||
    progress?.state.simultaneous ||
    state?.billing?.medicine === 'returned' ||
    state?.billing?.medicine === 'pending'
  )
    return answer(
      'R05',
      '已退项目不要再退。这项药不用另办退药，在【收费】原单只核对未退的药品和可退金额。若仍无法退费，请保留原单交售后核查。',
    );
  if (retail) return answer('R05', R05.retail);
  if (state?.lastReply === R05.remaining) return answer('R05', R05.setting + '只处理实际退回、尚未退费的药品。');
  return answer('R05', R05.remaining);
}

function stockExpiry({ text: t, state, image }: Turn): Advice | undefined {
  if (mentions(t, ['预警', '提醒', '如何入库', '软件', '会员', '追溯码', '价格', '更换', '账号', '批量'])) return;
  if (image && ['库存信息','未知'].includes(image.page ?? '未知') &&
      /有效期|效期/.test(t) && /补录|补上|填上|加上|补填/.test(t) &&
      /有效期.{0,8}(?:空|没填|缺失)|(?:库存列表|库存信息).{0,15}有效期/.test([image.state,image.summary].join(' ')) &&
      !/批号不匹配|供应商|药师帮|入库单|删除|停用|报错|保存不了/.test(t))
    return answer('R38',R38.change);
  const follow = state?.workflowId === 'R38';
  if (follow && mentions(t, ['最小包装', '停用后', '停用了', '出库记录'])) return answer('R38', R38.disabled);
  const stalled = mentions(t, ['改不了', '不能改', '无法修改', '保存不了', '不让改', '不能修改']);
  if (follow && stalled && !mentions(t, ['处方', '收费', '患者', '打印', '项目', '权限', '医保', '姓名', '手机号'])) {
    if (state.lastReply === R38.blocked)
      return { id: 'R38', reason: '原采购入库单效期仍无法修改', notice: '请先保留原单，我帮您转人工核对修改限制。' };
    return answer('R38', state.lastReply === R38.stuck || t.includes('入库单') ? R38.blocked : R38.stuck);
  }
  if (
    (mentions(t, ['最近有效期', '最近效期', '最近的有效期', '最早有效期']) ||
      (!image && /库存/.test(t) && !/入库|采购/.test(t) && /有效期|效期/.test(t) && /错误|填错|录错|输错/.test(t) && !/改不了|不能改|失败|报错|不能修改|药师帮|手机|退货/.test(t))) &&
    mentions(t, ['改', '怎么', '哪里', '什么', '哪一批', '哪个批'])
  )
    return answer('R38', R38.change);
}

export function matching({ text: t, state, image }: Turn): Advice | undefined {
  const screen = [image?.pageTitle, image?.state, image?.summary, image?.popupErrorText, image?.errorText].join(' ');
  const follow = state?.workflowId === 'R41';
  if (
    mentions(t, [
      '上传',
      '扣除库存',
      '未绑定',
      '对码失败',
      '换绑',
      '规格不符',
      '前7位',
      '标识码',
      '医保目录',
      '扣款',
      '结算',
    ])
  )
    return;
  if (mentions(screen, ['上传失败', '错误', '异常', '对码失败', '进销存'])) return;
  const context = t + screen;
  const popup = mentions(context, ['追溯码采集', '采集追溯码', '采码弹窗', '采码页面', '采码时']);
  const current =
    t.includes('未对码') ||
    (screen.includes('未对码') &&
      (!t || mentions(t, ['怎么回事', '这个', '啥意思', '怎么办', '怎么处理', '刷医保', '开通医保'])));
  // 只看到“未录入”不能断言存在医保未对码。客户问的是之前进货时有没有录入。
  if (!current && image?.pageTitle==='收费' && image.focus?.includes('未录入') &&
      mentions(t,['进货','入库']) && t.includes('追溯码') && mentions(t,['是不是','之前','原因','当时']))
    return answer('R41','您圈的“未录入”只表示这次收费还没录入追溯码，不能据此判断进货时有没有采集。'+serviceRules.R49.check);
  if ((follow || (popup && current) || (current && image?.pageTitle === '收费')) && mentions(t, ['进货', '入库']) && t.includes('追溯码')) {
    const focused = image?.focus?.includes('未录入') || (image?.focus?.includes('追溯码') && screen.includes('未录入'));
    return answer('R41', (focused ? '您圈的这行显示本次收费还没录入追溯码。' : '') + R41.source);
  }
  if (
    !(popup && current) &&
    !(follow && mentions(t, ['刷医保', '开通医保', '开通了医保', '没开通', '已开通', '哪里对码', '怎么对码']))
  )
    return;
  if (
    mentions(t, [
      '没开通',
      '没有开通',
      '未开通',
      '没有用云诊刷医保',
      '没用云诊刷医保',
      '不在云诊刷医保',
      '没在云诊刷医保',
      '不用云诊刷医保',
      '不刷医保',
      '没刷医保',
    ])
  )
    return answer('R41', R41.ignore);
  if (mentions(t, ['开通了医保', '已开通', '开通医保了', '在云诊刷医保', '用云诊刷医保', '怎么对码', '哪里对码']))
    return answer('R41', R41.match);
  return answer('R41', R41.both);
}

function purchasePrice({ text: t, image, state }: Turn, screen: string): Advice | undefined {
  const follow = state?.workflowId === 'R42';
  const price = mentions(t, ['进价', '来货价', '进货价', '采购价']);
  if (
    image?.terminal === '手机' ||
    state?.terminal === '手机' ||
    mentions(t, [
      '手机',
      '移动端',
      '平板',
      '修改进价',
      '进价加成',
      '改进价',
      '隐藏',
      '不让',
      '不显示给',
      '批量',
      '改权限',
    ])
  )
    return;
  if (follow && price && t.includes('药店版')) return answer('R42', R42.retail);
  if (
    follow &&
    (price || t.length <= 8) &&
    !mentions(t, ['库存', '订单', '患者', '小票', '退费', '追溯码']) &&
    mentions(t, ['看不到', '看不见', '没显示', '没有显示', '没权限', '不显示', '没出来'])
  )
    return answer('R42', R42.access);
  if (
    !price ||
    !mentions(t, ['看', '查', '显示', '找', '在哪', '哪里']) ||
    !mentions(t + screen, ['问诊', '零售', '收费', '开方'])
  )
    return;
  return answer('R42', R42.hover);
}

function printer({ text: t, previous = '', state }: Turn): Advice | undefined {
  const follow = state?.workflowId === 'R43' || state?.workflowId === '平板打印';
  if (
    mentions(t, [
      '不通电',
      '开不了机',
      '报错',
      '打印不全',
      '小票尺寸',
      '挂号',
      '卡纸',
      '没反应',
      '离线',
      '找不到打印机',
    ])
  )
    return;
  if (follow && t.includes('平板') && mentions(t, ['只能用电脑', '必须用电脑', '不用电脑']))
    return answer('R43', R43.direct);
  if (
    t.includes('热敏打印机') &&
    t.includes('收费小票') &&
    mentions(t, ['怎么配', '怎么连', '如何连接']) &&
    !mentions(t, ['手机', '平板', 'ipad', '鸿蒙', '共用', '多台', '多个电脑'])
  )
    return answer('R43', R43.thermal);
  const tablet = mentions(t, ['平板', 'ipad', '鸿蒙']);
  if (tablet && t.includes('打印') && mentions(t,['能否','可以','支持','能不能']) &&
      !mentions(t,['设置','失败','尺寸','模板','打印不了','打印不出','报错','入库','导出','推荐','型号']))
    return answer('R43', R43.tablet);
  if (
    t.includes('打印机') &&
    !tablet &&
    mentions(t, ['多个电脑', '多台电脑', '几台电脑', '多台机器', '共用', '共享', '两台电脑'])
  )
    return answer('R43', R43.share);
  if (state?.lastReply === R43.share && mentions(t, ['没买', '要求', '型号', '选哪', '推荐']))
    return answer('R43', R43.buy);
  if (
    t.includes('打印机') &&
    (follow || tablet || previous.includes('平板') || mentions(t, ['热敏', '小票', '电脑'])) &&
    mentions(t, ['推荐', '选哪', '买哪', '有什么要求', '哪个型号'])
  )
    return answer(
      'R43',
      tablet || state?.workflowId === '平板打印' || mentions(previous, ['平板', 'ipad', 'iPad', '鸿蒙'])
        ? R43.tablet
        : R43.system,
    );
}

export function confirmedOperations(turn: Turn): Advice | undefined {
  const { text: t, image: v, state } = turn;
  const screen = [v?.page, v?.pageTitle, v?.state, v?.summary].join(' ');
  const billingContext = t + ' ' + screen + (v?.terminal ?? state?.terminal ?? '');
  if (!v?.hasErrorPopup && !v?.errorText && !v?.popupErrorText &&
      !/手机|平板|app|退款|退费|医保|报错|失败|异常|已(?:经)?(?:扣|支付|付款|付过|收费|结清|收款)|扣了|扣款|扣钱|到账|不确定|不清楚|不明|不知道|处理中|超时|未返回|没反应|权限/.test(billingContext)) {
    const split = /两种|二种|2种|组合支付|混合支付|分两次/.test(t) && /付款|支付|收款|收费/.test(t);
    if (split && !/欠费|议价|优惠|打折|改价|退药|还款|预收|挂单|会员卡|余额不足|不一致/.test(billingContext) &&
        (!state?.billing?.payment || state.billing.payment==='unpaid') && (!v?.bill || ['待收','部分收费','未知'].includes(v.bill.payment)))
      return answer('R77', v?.bill?.payment==='部分收费' || /部分收费|第一笔已|已经收了|收过一笔/.test(billingContext)
        ? serviceRules.R77.rest : serviceRules.R77.first+serviceRules.R77.rest);
    if (!split && /收费方式|付款方式|支付方式|收款方式/.test(t) && /新增|增加|添加|自定义|加个|加一个/.test(t) &&
        !/对接|收款码|商户|开通|自动到账|手续费/.test(t))
      return answer('R76',serviceRules.R76.custom);
  }
  if (state?.workflowId === 'R70' && state.lastReply?.includes(serviceRules.R70.verifyFirst) &&
      !v && !/医保|异常|失败|报错|部分收费|欠费|扣款不一致/.test(t)) {
    if (/^(?:这张|这单|这个|原单|现在|还是)?(?:还)?(?:未|没|没有)(?:收费|收款|付款|结账)|^(?:是|显示)?待收(?:费|款|单)?(?:呢|的|状态)?[。！!]*$/.test(t))
      return answer('R70', serviceRules.R70.unpaidAdjust);
    if (/^(?:这张|这单|这个|原单|现在|已经)?(?:已|已经)(?:收费|收款|收钱|结账|付了|收过了)(?:了|呢|的)?[。！!]*$/.test(t))
      return answer('R70', serviceRules.R70.paidRefund);
  }
  const processAndDecoct =
    !v?.hasErrorPopup && !v?.conflict &&
    (!v?.page || ['未知','问诊','收费单'].includes(v.page)) &&
    /加工/.test(t + ' ' + screen) && /代煎|煎药/.test(t + ' ' + screen) &&
    /多.{0,6}(?:收|出|了|一)|重复|两(?:项|栏|笔|个|次)|并列|同时|又出现|怎么调|怎么改|怎么去掉|取消|删掉|为什么|怎么回事/.test(t + ' ' + screen) &&
    !/医保|欠费|部分收费|挂单|退费失败|报错|异常|打印|小票|模板|怎么设置规则|怎么配置|怎么开启|历史数据/.test(t);
  if (processAndDecoct) {
    const explicitUnpaid =
      v?.bill?.payment === '待收' ||
      /(?:还)?(?:未|没|没有)(?:收费|收款|收钱|结账)|待收(?:单|状态)/.test(t + ' ' + (v?.state ?? ''));
    const explicitPaid =
      v?.bill?.payment === '已收' ||
      /整单已收|(?:已|已经)(?:完成收费|收费完成|结完账|结算完成)/.test(t + ' ' + (v?.state ?? ''));
    if (explicitUnpaid && !explicitPaid)
      return answer('R70', serviceRules.R70.source + serviceRules.R70.unpaidAdjust);
    if (explicitPaid && !explicitUnpaid)
      return answer('R70', serviceRules.R70.source + serviceRules.R70.paidRefund);
    return { id: 'R70', slot: 'billRows', text: serviceRules.R70.source + serviceRules.R70.verifyFirst };
  }
  // 进入收费界面不等于已收款。只确认软件单据状态，不替客户改变处方付数。
  if (v && ['未知','收费单','问诊'].includes(v.page ?? '未知') && /收费|收银/.test(t) &&
      /[付副剂]药|[付副剂]数/.test(t) && /误|错|改成|调整|变成/.test(t) &&
      !/已收|收过|收了|收完|未收|没收|待收|结清|收费完成|完成收费了|部分收费|欠费|退费|退药|扣款|支付|已发药|已执行|挂单|医保|剂量|怎么吃|用法/.test(t+(v.state ?? '')) &&
      !state?.billing?.payment && (!v.bill || v.bill.payment==='未知'))
    return {id:'R01',slot:'billRows',text:'图里能看到药品明细，还看不出是否已收款。先别退费或重复收费。请看原单状态，显示待收、部分收费还是已收？'};
  if (!v && /药房|抓药|发药/.test(t) && /价格|金额|单价/.test(t) && /去掉|隐藏|不显示|不让看/.test(t) &&
      !/成本|进价|权限|打印|小票|处方笺|发药单上|屏幕|界面|退费/.test(t))
    return {id:'R01',slot:'displayTarget',text:'您想隐藏的是【药房】发药页面上的价格，还是打印出来的发药单或处方笺上的价格？'};
  // 同一位客户补充未收费时，沿用客户要改处方的目标，不继承上一条坐席的退款建议。
  const prior = turn.previous?.replace(/\s+/g,'') ?? '';
  if (!v && /^(?:这张|这单|这个|患者|病人)?还?(?:未|没|没有)(?:收费|收钱|收款)(?:呢|啊|的)?[。！!]*$/.test(t) &&
      /处方/.test(prior) && /修改|删除|去掉|改处方|不输液|不要了/.test(prior) &&
      !/已收|已付|已发药|已退|部分收费|欠费|挂单|医保|扣款|支付|退号|换单|撤销不了|无权限|失败|作废|代办|处方模板|打印|签名|历史/.test(prior) &&
      (!state?.billing?.payment || state.billing.payment==='unpaid') &&
      state?.billing?.medicine!=='issued' && !state?.askedSlots?.includes('paymentResult'))
    return answer('R05',R05.unpaidEdit);
  if (!v && !/手机|平板|移动端|权限|历史|代签|补签|冒签|电子签|签章|证书|删除|失败|报错|密码|已发药|已收费|退款|退费|转诊|更换医生|修改接诊|发票|发货|采购|医保|检验|报告|离职/.test(t) &&
      (/处方/.test(t) && /审核.{0,3}调配/.test(t) && /怎么加|怎么设|在哪设/.test(t) ||
       /签字人|签名人|谁签字|谁签名/.test(t) && /开方|处方|医师|调配|审核|发药/.test(t) ||
       /审核人|调配人|药房审核|审核和调配/.test(t) && /其他患者|换个患者|每个患者|所有患者|每次都|一直生效/.test(t) ||
       state?.workflowId==='R61' && /下一个患者|别的患者|换人|每次都|一直生效|永久/.test(t)))
    return answer('R61',serviceRules.R61.doctor+serviceRules.R61.pharmacy);
  // R01 已在收费弹窗，只回答入口。选中支付方式不代表结算成功。
  if (v && ['收费单','零售收费'].includes(v.page ?? '') && v.terminal==='电脑' &&
      /医保.{0,3}统筹/.test(t) && /收费|选/.test(t) && !/个账|区别|哪个好|报销多少|比例|适用|能否报销/.test(t) &&
      /医保[（(]?统筹/.test([v.state,...(v.visibleActions ?? [])].join(' ')) &&
      !/异常|失败|重复|退费|已收费|已收款|已结算|处理中|欠费|部分收费|已支付|已完成|无法|禁用|灰色|报错|不成功|没反应|不能|不对|收过|扣|支付|付过|已付|付了|收了|多收|流水|交易|点过|点了|不确定|不同|差额|到账|金额|怎么退|点不了|撤销|撤回|不一致|结算了|收款了/.test(t) &&
      !/异常|失败|已收费|已收款|已支付|已结算|已扣|扣款|交易|处理中|部分收费|退费|已欠费|欠费金额|医保[（(]?统筹[）)]?(?:按钮|选项)?(?:灰色|禁用|置灰|不可用)/.test(v.state ?? '') &&
      !state?.askedSlots?.some(s=>s==='paymentResult'||s==='paymentLedger') &&
      (!state?.billing?.payment || state.billing.payment==='unpaid') &&
      !v.disabledOrMissingControls?.some(s=>/医保|统筹|完成收费/.test(s)) && !v.hasErrorPopup)
    return {id:'R01',text:'是的，当前收费弹窗里的【医保（统筹）】就是统筹结算入口。本次走统筹的话，请先核对页面实际选中的方式，再按读卡或扫码提示核对金额。已收过款或结果不清时先别重复提交。'};
  const project =
    state?.workflowId === 'R39' ||
    (turn.previous?.includes('项目') && mentions(turn.previous, ['收费', '添加', '新增', '加上']));
  const mobile =
    v?.terminal === '手机' ||
    mentions(t, ['手机', 'app', '移动端']) ||
    (project && (state?.terminal === '手机' || state?.lastReply?.includes('手机')));
  if (
    !mentions(t, ['挂单', '退费', '退药', '删除', '医保', '检验', '修改价格', '药品', '执行', '欠费']) &&
    ((mentions(t, ['诊疗项目', '收费项目', '项目收费', '针灸项目', '新增项目', '新建项目']) &&
      mentions(t, ['加上', '添加', '新增', '建档', '新建', '怎么收', '哪里选', '怎么选'])) ||
      (project && mentions(t, ['点哪', '点那', '帮我添加', '怎么加', '能加吗', '没有这个项目', '搜不到', '怎么新增'])))
  ) {
    if (t.includes('帮我')) return answer('R39', R39.assist);
    if (mobile && mentions(t, ['新增', '建档', '新建', '没有这个项目', '搜不到'])) return answer('R39', R39.mobile);
    if (mobile) return answer('R39', R39.select + (mentions(t, ['已经建', '已有']) ? '' : R39.mobile));
    if (t.includes('项目收费') || t.includes('针灸项目'))
      return answer('R39', '已有项目可在【收费】搜索项目名称。要新建项目，请在电脑【管理】→【诊疗项目】里新增。');
  }
  return confirmedRefund(turn) ?? stockExpiry(turn) ?? matching(turn) ?? purchasePrice(turn, screen) ?? printer(turn);
}

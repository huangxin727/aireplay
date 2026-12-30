import { serviceRules } from '../domain/confirmedRules.js';
import { billingFacts, separateRefundRows } from '../domain/billingProgress.js';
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

export function confirmedRefund({ text: t, state, image }: Turn): Advice | undefined {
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
  if (
    mentions(t, ['退费同时退药', '退费时同时退药', '退费自动退药', '退费时自动退药', '退费同步退药']) &&
    mentions(t, ['默认', '设置', '开启', '哪里开', '怎么开', '在哪开']) &&
    !mentions(t, ['已开启', '已经开启', '关闭后', '已经设置', '设置了', '取消'])
  )
    return answer('R05', R05.setting);
  const retail = follow && mentions(t, ['直接在收费', '收费栏', '零售开的', '零售单']);
  const refundGoal =
    mentions(t, ['退费', '退药', '修改处方', '改处方']) ||
    (follow && (!t || mentions(t, ['输液', '执行', '灰色', '点不了', '怎么办'])));
  if (!refundGoal && !retail) return;
  const progress = billingFacts(state?.billing, t, image?.state);
  if (progress?.conflict) return;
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
  if (image && image.page !== '零售收费' && image.page !== '收费单') return;
  // 只读本次选中单据的项目行、药品行，不从金额、灰色按钮或上一张图推算退费状态。
  if (!separateRefundRows(facts) || /已执行|待收/.test(facts)) return;
  if (mentions(facts, ['未见已退药', '未见已发药', '未见待发药'])) return;
  if (
    mentions(facts, ['已退药', '未发药', '待发药']) ||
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

function stockExpiry({ text: t, state }: Turn): Advice | undefined {
  if (mentions(t, ['预警', '提醒', '如何入库', '软件', '会员', '追溯码', '价格', '更换', '账号', '批量'])) return;
  const follow = state?.workflowId === 'R38';
  if (follow && mentions(t, ['最小包装', '停用后', '停用了', '出库记录'])) return answer('R38', R38.disabled);
  const stalled = mentions(t, ['改不了', '不能改', '无法修改', '保存不了', '不让改', '不能修改']);
  if (follow && stalled && !mentions(t, ['处方', '收费', '患者', '打印', '项目', '权限', '医保', '姓名', '手机号'])) {
    if (state.lastReply === R38.blocked)
      return { id: 'R38', reason: '原采购入库单效期仍无法修改', notice: '请先保留原单，我帮您转人工核对修改限制。' };
    return answer('R38', state.lastReply === R38.stuck || t.includes('入库单') ? R38.blocked : R38.stuck);
  }
  if (
    mentions(t, ['最近有效期', '最近效期', '最近的有效期', '最早有效期']) &&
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
  if ((follow || (popup && current)) && mentions(t, ['进货', '入库']) && t.includes('追溯码'))
    return answer('R41', R41.source);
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

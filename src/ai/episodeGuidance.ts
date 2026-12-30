import { serviceRules } from '../domain/confirmedRules.js';
import { mentions } from '../domain/supportPolicy.js';
import { comparesBillQuantity } from './clinicIntent.js';
import type { Advice, Turn } from './confirmedGuidance.js';

const { R35, R36, R37 } = serviceRules;

function lab({ text: t, state, image }: Turn, screen: string): Advice | undefined {
  const follow = state?.workflowId === 'R35';
  const answer = (text: string): Advice => ({ id: 'R35', text });
  // 同一段对话中，云诊关联结果与设备出报告可能交替出现。明确的本轮操作优先于截图背景。
  const poct = t.toLowerCase().includes('poct');
  const labSubject = mentions((t+screen).toLowerCase(),['poct','检验','化验','血常规','血球仪','试剂卡','c反应蛋白']);
  if (mentions(t,['码上放心','追溯码','采购','发货单']) ||
      (!labSubject && (!follow || mentions(t,['药房','收费','退药','发票','库存','处方','小票'])))) return;
  if (mentions(t,['模板','打印不全','打印不完整','修改内容','参考值','指标正常','解读','治疗','诊断','吃药'])) return;
  const clinic = mentions(t,['云诊','问诊','诊所设置','关联','绑定','同步','导入','对接','检验单']);
  const device = mentions(t+screen,['试剂卡','血球仪','检测仪','仪器','黄灯','吐卡','检测页','查看检测']);
  if (follow && !clinic && mentions(t,['结果出来了','已有结果','出结果了']) && mentions(t,['打不出','打印不']))
    return answer('仪器已有结果，但报告打不出来，请联系 POCT 售后核对这次检测的报告和打印状态。');
  if (!clinic && device && /黄灯|出不来|不出结果|检测中|待检测|等待中|打不出|打印|吐卡|吐出来/.test(t + screen)) {
    if (follow && state.lastReply?.includes(R35.device))
      return answer('请向 POCT 售后说明是哪项检测、仪器上是否已有结果，以及小程序显示的状态，方便核对。');
    const prefix = /血常规[^，。；]{0,12}等待中/.test(image?.state ?? '') ? '图里血常规还在等待中。' : '';
    return answer(prefix + R35.device);
  }
  if (follow && state.lastReply?.includes(R35.device) && !clinic && /前面|上一位|没打印|结果出来|检测中|监测中|一直显示/.test(t))
    return answer('请向 POCT 售后说明是哪次检测、仪器是否已有结果和报告打印情况，方便他们核对。');
  if (poct && mentions(t,['下单','开单','开检测'])) return answer(R35.order);
  if ((clinic || follow || poct) && /没有.{0,6}订单|找不到.{0,6}订单|列表为空|没找到|订单不显示|没有对应的/.test(t))
    return answer(R35.account);
  if (clinic && /结果|化验|检验/i.test(t)) {
    if (/开了|已开|导入|检验页面/.test(t)) return answer(R35.import);
    if (/看不到|没有|找不到|没显示|在哪|哪里|关联|对接|同步|怎么查/.test(t))
      return answer(R35.link);
  }
  if (follow && state.lastReply === R35.link && /化验的|甲流|支原体|已开|开了|怎么导入/.test(t))
    return answer(R35.import);
  if (follow && state.lastReply === R35.import && /^(对|是的|是|没有|找不到|没有呢)[。！!]*$/.test(t))
    return answer(R35.account);
  if (labSubject && !clinic && !device && /结果出不来|结果不出来|没出结果|打不出报告/.test(t))
    return { id: 'R35', slot: 'labLocation', text: '是检测仪上还没出结果，还是仪器有结果、云诊里看不到？' };
}

function bill({ text: t, state, image }: Turn, screen: string): Advice | undefined {
  const follow = state?.workflowId === 'R36';
  const current = comparesBillQuantity(t);
  const evidence = image ?? (follow ? state?.visualTrail?.at(-1) : undefined);
  const fields = image ? screen : [evidence?.pageTitle, evidence?.state, evidence?.formAnomaly].join(' ');
  const facts = t + ' ' + fields;
  const twoRows = /两行|2行|多出一行|多了一行|重复行|两条|2条/.test(facts);
  const pair = twoRows && /同款|同一种|同名|同一药|重复|相同/.test(fields) && /处方/.test(fields) && /收费|待收/.test(fields);
  const retry = follow && /长按|删不|无法删除|还是不行|没有删除|删不了|点不了/.test(t);
  if (!current && !retry && !(pair && /^(你好|老师|您好|在吗|[，。！!])*$/u.test(t)) &&
      !(follow && (pair || /待收|已收|两行|多了一行/.test(t)))) return;
  if (/退费|退药|库存|追溯码|档案|采购|病历|模板|剂量|吃|服用|给患者|怎么用药/.test(t)) return;
  const transfer = (reason: string, notice: string): Advice => ({ id: 'R36', reason, notice });
  if (/已收|已付|已结算|部分收|收完费|收费了|收费完成|收过费|收了钱/.test(facts))
    return transfer('已收款的处方与收费数量不一致，需核对原单', R36.paid);
  if (/删不|无法删除|删除失败|不能删|没有删除/.test(t) || (retry && /还是不行|点不了/.test(t)))
    return transfer('处方与收费数量不一致且无法删除，需核对药品行', R36.transfer);
  const mobile = evidence?.terminal === '手机' || /手机|app/.test(t);
  const pending = /待收|未收费|还没收费|未收款/.test(facts);
  const blocked = /均灰|都灰|全灰|不可删除|已发药|已出库/.test(facts) ||
    evidence?.disabledOrMissingControls?.some(control => control.includes('删除'));
  const editable = /可编辑|可修改|可以编辑|可以修改/.test(facts) && !/不可编辑|不能编辑|无法编辑|不可修改/.test(facts);
  const singleRx = pair && /处方[^，。；]{0,20}(?:1行|一行|一条|1条)/.test(fields);
  if (mobile && pending && twoRows && !blocked && (editable || singleRx)) {
    const diff = singleRx ? '处方上只有一行，待收单里同款药有两行。' : '待收单里同款药有两行。';
    return { id: 'R36', text: diff + R36.remove };
  }
  if (follow && state.lastReply?.includes(R36.remove)) return;
  if (follow && state.lastReply?.includes('多了一行')) return transfer('无法确定多出的收费行', R36.paid);
  return { id: 'R36', slot: 'billRows', text: !pending
    ? '先别重复收费。这张收费单是待收还是已经收费了？'
    : twoRows ? '先别收费。多出的那一行在手机上能编辑吗？' : '先别收费。收费单上是同款药多了一行，还是只有一行、数量变大了？' };
}

function outbound({ text: t, state, image }: Turn): Advice | undefined {
  if (t.includes('退货')) return;
  const follow = state?.workflowId === 'R37';
  const gun = t.includes('扫码枪');
  const retail = /零售|卖药|买药/.test(t);
  const rx = /处方|药房/.test(t);
  const internal = /内部领用|领用出库|怎么领用|领用怎么|如何领用/.test(t);
  if (!gun && !internal && !/只能入库不能出库|怎么出库|如何出库|可以出库|能出库吗|出库怎么/.test(t) &&
      !(follow && (retail || rx || /搜索|搜药|领用|不用扫/.test(t)))) return;
  if (/报错|权限|不够|不足|异常|灰色|不动|没反应|无法|失败|不了|不行|扫不|漏扫|漏采|采码|库存不|不减|扣|退药|退费|报损|过期|盘点|批次|上传|回填|连接|设置|型号|安装|推荐|价格|多少钱|绑定|自验证|已发药|重新发药|重复|删除/.test(t) ||
      /采购|入库/.test(t.replace('只能入库不能出库','')) || image?.disabledOrMissingControls?.length) return;
  const answer = (text: string): Advice => ({id:'R37', text});
  if (gun && !retail && !rx && !/出库|怎么用|如何用|情形|时候|用途|干什么|必须|一定|需要|能用|派上用场/.test(t)) return;
  if (internal || (follow && t.includes('领用'))) return answer(R37.internal);
  if (retail && rx) return answer(R37.retail + R37.dispense);
  if (rx) return answer(R37.dispense);
  if (retail) return answer((gun ? '扫码枪可选。' : '') + R37.retail);
  if (gun || (follow && /搜索|搜药|不用扫/.test(t))) return answer(R37.scanner);
  return answer('可以出库。零售卖药在【收费】点【收费】选药，处方一般收费后自动发药，内部用药品或物资走【库存】→【领用】。');
}

export function episodeGuidance(turn: Turn): Advice | undefined {
  const v = turn.image;
  const screen = v ? [v.pageTitle, v.state, v.difference, v.formAnomaly, v.summary].join(' ') : '';
  return lab(turn, screen) ?? bill(turn, screen) ?? outbound(turn);
}

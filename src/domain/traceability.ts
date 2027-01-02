import { traceUploadIssue } from './traceUpload.js';
import { serviceRules, canCollectAtPharmacy, pharmacyCollection, uploadSetting } from './confirmedRules.js';

// 同一套条件用于正式资料检索、生成约束及答复复核。
export const soldTraceChapter = [
  'Playbook(医保追溯码)',
  '药品发货后如何补录追溯码',
  /退药处理[\s\S]*【退费】[\s\S]*【重新收费】[\s\S]*【追溯码】[\s\S]*发药操作/,
] as const;

export const platformRecordChapter = [
  '七鱼官方常用语知识库.xlsx[七鱼官方常用语]',
  '[追溯码] 变动记录查看',
  /商品盘存.*入库.*商品销售.*销售/,
] as const;

export function tracePlatformQuery(text: string) {
  return (
    traceCode.test(text) &&
    /码上放心|马上放心|平台/.test(text) &&
    !traceUploadIssue(text) &&
    /数据|上传|同步|记录|未验证/.test(text) &&
    !/删除|医保|监管|补传|更正|换绑/.test(text)
  );
}

export const traceCode = /追[溯朔索]码|溯源码/;
export const missedCode =
  /补录|补扫|补采|补上|漏扫|漏采|忘.{0,5}(?:扫|录|采)|没(?:有)?(?:扫|采集|录入)|未采集|未扫/;

// “忘了扫码出库”也可能根本没有做销售单，不能据此推断是已售补采。
export function ambiguousOutboundScan(text: string) {
  const t = text.replace(/\s/g, '');
  return !traceCode.test(t) && !/医保|监管|入库单|退货|调拨|删|拆零/.test(t) &&
    /(?:忘.{0,4}扫|漏扫|没(?:有)?扫|未扫)(?:描)?(?:条形码|条码|码|商品码)?(?:做)?出库|出库.{0,5}(?:忘.{0,3}扫|漏扫|没扫)码/.test(t);
}

export function soldMedicine(text: string) {
  const positive = text.replace(/(?:没(?:有)?|未|尚未)(?:售出|卖出去|卖出|销售|发药|出库|卖掉|卖)了?/g, '');
  return /卖完了|直接出库|已经卖|已卖|卖出去|药拿走了|已发出|发药完成|已完成出库|发药了|销售了|出库了|卖了|卖掉|卖出|售出|已(?:经)?(?:销售|发药|出库)|销售后|出库后|发药后/.test(
    positive,
  );
}

export function soldTraceQuery(text: string) {
  return (
    traceCode.test(text) &&
    missedCode.test(text) &&
    soldMedicine(text) &&
    !/未发药|没(?:有)?发药|没(?:有)?出库|未出库|未收费|还没收费|未售|没卖|部分|删|错码|换绑|拆零|监管|医保|报损|盘点/.test(
      text,
    )
  );
}

export function traceInstructions(current: string, history: readonly { role: string; content: string }[]) {
  const issue=traceUploadIssue(current);
  if (issue==='pending') return serviceRules.R79.check;
  if (issue) return serviceRules.R78[issue]+serviceRules.R78.caution;
  if (ambiguousOutboundScan(current))
    return '客户尚未说明是否在系统发药出库，也没有说漏的是追溯码。先核对原单发药状态，区分漏做整笔出库和漏采追溯码。不能直接建议退药、退费、再次发药、盘点或报损。';
  const recent = history
    .slice(-6)
    .filter((m) => m.role === 'user')
    .map((m) => m.content)
    .join(' ');
  if (
    !traceCode.test(current) &&
    !(
      traceCode.test(recent) &&
      /补|扫|码|药|收费|退费|出库|入库|库存|批次|拿走|平台|放心|录入|截图|不会|啥意思|怎么弄/.test(current)
    )
  )
    return '';
  // 只针对当前客户明确给出的条件收窄答案，不能把历史建议当成操作结果。
  const focus = canCollectAtPharmacy(current) ? pharmacyCollection : tracePlatformQuery(current)
    ? '本轮只核对第三方记录。漏扫并不能证明平台没有任何数据，禁止回答“是的”“不会有数据”。请核对码上放心的变动记录，商品盘存对应入库，商品销售对应销售。'
    : soldTraceQuery(current) && /库存|药房库/.test(current) && !/补|怎么办|如何处理/.test(current)
      ? '本轮只解释完成发药出库后的库存变化，用客户给出的数量。不要主动要求退费或补采，不要声称已查到实际扣减。'
      : soldTraceQuery(current)
        ? '已明确销售出库，只讲原单补采。不得再介绍未销售时的库存批次路径。先核实原包装码，再解释操作顺序。'
        : /已收费|收费了|收完费|点击收费/.test(current)
          ? '已收费且未发药时在药房发药环节采集。仅在发药状态不明且影响下一步时询问。'
          : '';
  return [
    '商品条形码可识别商品，不能代替逐盒采集追溯码。先区分扫码选药和追溯采集。标识码和药盒完整追溯码不能混用。不要凭设置推断实际上传成功或有无重复拦截。',
    '若明确要求删除已售追溯记录，直接输出 [NEED_HANDOFF]。截图只有绑定设置时，不能承诺上传通道通畅，指引查看原单发药记录。入库忘扫后问不退货能否补，应先回答仍在库且未销售可以直接补，不用退货。',
    '追溯码排障只回答客户当前这一步。沿用客户已确认的事实，不能把建议当作已操作。客户问能否操作或复述顺序时先直接回答，不重复追问设备。不会操作时一次带一步，不代操作。',
    '正常发药出库按实际数量扣库存，漏扫不影响正常出入库。只问库存时直接按客户数量回答，不建议补做出库。收费不等于已发药，截图里的平台设置、库存变动都不能证明某笔上传成功或失败。',
    uploadSetting + '已收费并已采集时按销售发药开关判断，结果在码上放心查上传记录。',
    '入库漏采且药仍在库只能修改原采购入库单补采，不可在批次信息补录。待收费未发药在收费前采集。已收费且未发药时在药房发药时直接采码，不退药、不重收。',
    '已售出库漏采严禁引导到库存批次补录或新开单。只按已售补采手册指导，须先确认能取得原包装的准确追溯码，若正式资料未给出已售流程，不自行推断。须原单退药与退费都完成后才能重新收费、采集原码、完成收费发药。不得假定退费自动退药、只是账面操作或对患者无影响。',
    '药已拿走或拿不到原码时先暂停操作，询问能否核实原包装码或照片，禁止用同批余药代替，不索取完整码。不得建议删除记录。只凭已绑定或已采集不能断言平台有无数据。',
    focus,
  ].join('\n');
}

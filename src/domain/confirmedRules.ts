// 业务负责人确认的分支，编号与 docs/光谱云诊客服业务规则.md 对应。
// 只在已识别的业务范围内使用，不用规则代替本单状态。
export const heldOrderRules = {
  retail: '零售挂单可以直接加药品和项目。在【收费】→【挂单】打开原单，直接添加就行。',
  prescription: '处方单加药要回【问诊】打开这次接诊记录，修改原处方后点【保存】。挂单的收费单里只能加项目，不能加药。',
  project: '可以直接加项目。在【收费】→【挂单】打开原单，添加需要的项目。',
  unknown: '零售单在【挂单】里直接加药品或项目。处方单只能在挂单里加项目，加药请回【问诊】改原处方并【保存】。',
} as const;

export const pharmacyCollection =
  '已收费还没发药，直接到【药房】打开这张待发单，发药时扫描实际发出药盒的追溯码，核对数量后发药。不用退费或重新收费。';
export const uploadSetting = '绑定码上放心后，系统默认开启销售发药自动上传。关闭后就不会自动上传。';
export const saleUpload = '绑定后默认开启“销售发药”。开关开启时，已收费且已采码的销售单会自动上传。';
export const zeroItemRefund = '已收费的零元项目可以正常退费，退完后原单仍会保留这条记录。';
export const resumeDispensing = '已退药但还没退费，可以回【药房】打开原单，只勾选刚退回、现在要发的药品，核对数量后重新发药。不用再收费。';

// R11–R13 已确认的单位纠正、平台对接和档案维护。
export const packCorrection = {
  purchase: '到【库存】→【采购入库】打开原单，点【修改】，把入库单位改成实际单位。通常一盒一个追溯码，实际只有一盒、已扫过就不用再扫。',
  sale: '销售单先把数量改成实际卖出的数量，再到【收费】核对这笔已录入的追溯码，别按错误的盒数补扫。',
} as const;
export const regulatorSetting = '码上放心可以对接当地药监局。在码上放心平台打开当地药监局的对接设置即可。';
export const identifierRule = '同一药品的前7位标识码只需维护一次，有新增的再添加。实际销售采码时，仍要扫对应药盒的完整追溯码。';

// R14 只在明确有拆零历史、要改变包装层级时使用，不是普通库存调整建议。
export const rebuildPack = '有过拆零记录，原档案不能改包装。确实要改时，先记下这款药各批次的实物数量和单位。原档案还有库存，就在【库存】→【盘点】只把这款药的旧档库存调为0。确认旧档库存为0后，删除旧档案，按正确包装重新建档，再按实际数量做一次【采购入库】。';
export const labTemplate = '化验单的打印模板是固定的，目前不能修改打印内容。';
export const labTruncated = '打印不全需要人工核对，我帮您转接售后。请在售后确认身份后，通过授权的私密渠道提供远程码，不要发到群里。';

const paid = /已(?:经)?(?:收费|收款|结算|收完费)|收费了|收完费|结算了|收费完成/;
export const notIssued = /待发药|未发药|没(?:有)?发药|药还?没(?:有)?发|未出库|没(?:有)?出库|^还?没发[。！!\s]*$/;
export const stockOnly = (text: string) =>
  /库存.{0,7}(?:少|扣|减|变|影响)|影响.{0,4}库存|扣.{0,2}库存/.test(text) &&
  !/怎么补|如何补|补采|补录|补扫|在哪扫|怎么扫/.test(text);
export const pendingStock = '漏扫追溯码不影响扣库存。还没发药时，这笔还没出库，完成发药出库后才按实际数量扣库存。';

export function canCollectAtPharmacy(facts: string, paidKnown = false) {
  // “已采 0”仍是漏采。明确采过的单据不能让客户再扫。
  const withoutZero = facts.replace(/已采(?:集)?(?:数量|量)?[：:]?\s*0(?!\d)/g, '');
  if (/已(?:经)?采|已(?:经)?扫|扫过了|采集过了|已上传|已完成采集/.test(withoutZero)) return false;
  return (paidKnown || paid.test(facts)) && notIssued.test(facts) &&
    !/未收费|没(?:有)?收费|没(?:有)?收完|未收款|待收|部分|已发药|已经发药|已出库|退药|已退费|退费中|欠费|筛选|列表|不同单|入库|权限|报错|错误|失败|删除|医保|重复扣|没药盒|拿走|丢了|没有原码|代扫|拆零|无法扫码|扫不了|扫不出|上传失败/.test(facts);
}

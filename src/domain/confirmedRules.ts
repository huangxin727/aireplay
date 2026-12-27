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

const paid = /已(?:经)?(?:收费|收款|结算|收完费)|收费了|收完费|结算了|收费完成/;
export const notIssued = /待发药|未发药|没(?:有)?发药|未出库|没(?:有)?出库/;

export function canCollectAtPharmacy(facts: string, paidKnown = false) {
  // “已采 0”仍是漏采。明确采过的单据不能让客户再扫。
  const withoutZero = facts.replace(/已采(?:集)?(?:数量|量)?[：:]?\s*0(?!\d)/g, '');
  if (/已(?:经)?采|已扫|扫过了|已上传|已完成采集/.test(withoutZero)) return false;
  return (paidKnown || paid.test(facts)) && notIssued.test(facts) &&
    !/未收费|没(?:有)?收费|没(?:有)?收完|未收款|待收|部分|已发药|已经发药|已出库|退药|已退费|退费中|欠费|筛选|列表|不同单|入库|权限|报错|错误|失败|删除|医保|重复扣|没药盒|拿走|丢了|没有原码|代扫|拆零|无法扫码|扫不了|扫不出|上传失败/.test(facts);
}

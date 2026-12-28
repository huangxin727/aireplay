import type { VisionAnalysis } from './vision.js';

// 局部图只能用于只读排查。不能据此恢复原单状态、确认交易或自动切换页面。
export function hasPriceWarning(v: VisionAnalysis) {
  if (v.page !== '零售收费' && v.page !== '收费单' &&
      !((!v.page || v.page === '未知') && v.module === '收费与药房')) return false;
  const fields = [v.state, v.formAnomaly].join(' ');
  return /单价[^\d.]{0,8}(?:0(?:\.0+)?(?![.\d])|零)/.test(fields) &&
    /感叹号|叹号/.test(fields) && !/无感叹号|未见感叹号|没有感叹号|已退费|已收费|已结算/.test(fields);
}

// 只引用同一行明确可读的整包装规格和可售数，不跨行配对、不换算剂量。
export function salePackShortage(state: string) {
  if (/多种|多行|多项|筛选|不确定|未显示|估计|无法辨认|未见|约|以上|以下/.test(state)) return;
  const s = state.replace(/\s/g, '');
  const specs = [...s.matchAll(/(?<![\d.\-])([1-9]\d{0,4})(袋|片|粒|支|瓶|包|板)[/／](盒|包|箱|瓶)/g)];
  if (specs.length !== 1 || s.match(/可售/g)?.length !== 1) return;
  const item = specs[0]!;
  const stock = s.slice(item.index! + item[0].length).match(/^[）)。，,、]*(?:当前)?可售(?:库存量?|数量)?[为仅剩有：:]*(\d{1,6})(袋|片|粒|支|瓶|包|板)(?![/／])/);
  if (!stock || item[2] !== stock[2] || item[2] === item[3] || Number(stock[1]) >= Number(item[1])) return;
  return '图里每' + item[3] + item[1] + item[2] + '，可售只有' + stock[1] + item[2] +
    '，不够一' + item[3] + '。先别继续收费。回收费单看这款药选的是“' + item[3] +
    '”还是“' + item[2] + '”，按实际要发的单位和数量核对。';
}

export function uploadCounts(v: VisionAnalysis) {
  const fields = [v.pageTitle, v.state, v.summary].join(' ');
  return !v.conflict && !v.popupErrorText && !v.errorText && v.issueType !== 'system_bug' &&
    (v.page === '码上放心' || ((!v.page || v.page === '未知') && /追溯码|码上放心/.test(v.module))) &&
    /上传(?:追溯码)?数[量]?/.test(fields) && /(?:已|未|部分)?验证(?:追溯码)?数/.test(fields);
}

export function identifierField(v: VisionAnalysis) {
  return (v.page === '库存信息' || ((!v.page || v.page === '未知') && v.module === '库存管理')) &&
    /追溯码标识码?|标识码.{0,4}前[七7]位/.test([v.state,v.formAnomaly,v.pageTitle,v.focus].join(' '));
}

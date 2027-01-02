// 只接受当前画面明确可见的枚举。单据状态与采码、平台回执分别记录。
const fields = {
  view: ['发货单导入','绑定设置','上传记录','追溯码采集','单码详情','库存首页'],
  business: ['采购入库','销售发药','盘点','报损'],
  binding: ['已绑定','未绑定'],
  receipt: ['待入库','已入库'],
  upload: ['上传成功','上传失败','处理中','未获最终结果'],
  list: ['列表为空','有记录'],
  collection: ['应采已采一致','应采已采不一致','未录入'],
  editable: ['可编辑','不可编辑'],
} as const;
export type TraceEvidence = { -readonly [K in keyof typeof fields]?: typeof fields[K][number] };
const keys=Object.keys(fields) as (keyof TraceEvidence)[];
export const traceSchema=keys.map(k=>k+' '+fields[k].join('/')).join('，');
export function parseTraceEvidence(raw:unknown):TraceEvidence|undefined {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return;
  const data=raw as Record<string,unknown>;
  const valid=keys.filter(k=>fields[k].some(v=>data[k]===v));
  if (!valid.length) return;
  return Object.fromEntries(valid.map(k=>[k,data[k]]));
}
function compatiblePendingUpload(x?: TraceEvidence['upload'], y?: TraceEvidence['upload']) {
  return (x === '处理中' || x === '未获最终结果') && (y === '处理中' || y === '未获最终结果');
}
export function mergeTraceEvidence(a?:TraceEvidence,b?:TraceEvidence) {
  if (!a || !b) return {trace:b??a,conflict:false};
  // 两次读图不能把不同页面或不同业务的回执套到当前单；“处理中”与“未获最终结果”同属 R79 待定回执，不判冲突。
  const conflict=keys.some(k=>a[k] && b[k] && a[k]!==b[k] && !(k==='upload' && compatiblePendingUpload(a.upload,b.upload)));
  if (conflict) return {trace:undefined,conflict:true};
  const merged: TraceEvidence = {...a,...b};
  if (compatiblePendingUpload(a.upload,b.upload)) {
    merged.upload = a.upload === '未获最终结果' || b.upload === '未获最终结果' ? '未获最终结果' : '处理中';
  }
  return {trace:merged,conflict:false};
}

import { matchesConfirmedTopic } from './confirmedTopics.js';
import type { KnowledgeHit } from './retriever.js';
import { normalizeClinicTypos } from './synonyms.js';

const specifics = [
  '追溯码','码上放心','标识码','条形码','发货单','采集','补录','入库','出库','发药','退药','退费','同时','部分','重新收费',
  '打印机','打印','病历','处方','收费单','签名','医嘱','纸张','模板','药品类型','有效期','批次','变动记录','采购','进价',
  '盘点','盘点表','报损','权限','医保编码','医保对码','验收记录','挂号','排班','药房','收费','问诊','登录','密码','会员','积分',
  '接诊','删除','诊疗项目','输注','药师帮','采购入库',
];
const devices = ['手机','电脑','网页','mac'];
const clean = (s:string) => normalizeClinicTypos(s).toLowerCase()
  .replace(/移动端|手机端|安卓|iphone|app端/g,'手机').replace(/pc端|电脑端/g,'电脑')
  .replace(/收费小票/g,'收费单').replace(/如何|怎么|请问|老师|您好|你好|麻烦/g,'')
  .replace(/[^\u4e00-\u9fa5a-z0-9]/g,'');
const question = (h:KnowledgeHit) => (h.item.question??'').replace(/^\s*\[[^\]]+\]\s*/,'');
export function exactQuestion(text:string, hit:KnowledgeHit) {
  // 保留否定、终端和业务限定词，近似问法必须经过生成校验。
  const key=(s:string)=>s.trim().toLowerCase().replace(/[，。？！,.!?\s]/g,'');
  return Boolean(key(text)) && key(text)===key(question(hit));
}

function conflicts(q:string,requested:string[],full:string,title:string) {
    const device=requested.length===1?requested[0]:undefined;
    const terminalConflict=device && !full.includes(device) && devices.some(t=>full.includes(t));
    const printTask = /打印病历|病历打印/.test(q) && !/格式|设置|调整|字体|模板|不显示|历史|调试|纸张/.test(q);
    const wrongCode = /医保编码|医保代码/.test(q) && /药品|药物|药材|诊疗项目/.test(q)
      && /医生医保代码|医师医保代码/.test(full) && !/药品|药物|药材|诊疗项目/.test(full);
    return wrongCode || terminalConflict || (printTask && /资料设置|格式|历史/.test(title));
}

// 查证工具已经按语义选过资料，只做终端、业务冲突过滤，不再用关键词打分重排。
export function compatibleEvidence(text:string, hit:KnowledgeHit) {
  const q=clean(text), title=clean(question(hit));
  return !conflicts(q,devices.filter(t=>q.includes(t)),title+clean(hit.item.answer || hit.item.content),title);
}

export function rankCandidates(text:string, hits:KnowledgeHit[], limit:number): KnowledgeHit[] {
  const q=clean(text);
  const terms=specifics.filter(t=>q.includes(t));
  const requested=devices.filter(t=>q.includes(t));
  const pairs=[...new Set(Array.from(q.slice(1),(_,i)=>q.slice(i,i+2)))];
  const coverage=(s:string)=>pairs.filter(t=>s.includes(t)).length/Math.max(1,pairs.length);
  const ranked=hits.map((hit, index)=>{
    const title=clean(question(hit));
    const body=clean(hit.item.answer || hit.item.content);
    const full=title+body;
    const device=requested.length===1?requested[0]:undefined;
    const conflict = conflicts(q,requested,full,title);
    const overlap=terms.reduce((sum,t)=>sum+(title.includes(t)?1:body.includes(t)?0.65:0),0)/Math.max(terms.length,1);
    const action = ['同时','退药','退费','发药','采集','导入','修改','设置','补录'].find(t=>q.includes(t));
    const mismatch = action && !full.includes(action) ? 0.16 : 0;
    const focus = /退药/.test(q) && /退药/.test(title) ? 0.23 : 0;
    const narrow = ['部分','历史','批量','找不到','不显示','无法'].some(t=>title.includes(t)&&!q.includes(t)) ? 0.09 : 0;
    const rank=hit.score*0.40 + coverage(title)*0.20 + coverage(body)*0.08 + overlap*0.32 - mismatch + focus - narrow
      + (matchesConfirmedTopic(hit.item.id,text)?0.20:0)
      + (device && full.includes(device)?0.16:0) + (exactQuestion(text,hit)?1:0);
    return {hit,index,rank,conflict,key:(hit.item.answer || hit.item.content).replace(/\s+/g,'')};
  });
  const seen=new Set<string>();
  return ranked.filter(r=>!r.conflict).sort((a,b)=>b.rank-a.rank || a.index-b.index)
    .filter(({key})=>{if(seen.has(key))return false;seen.add(key);return true;})
    .slice(0,limit).map(r=>r.hit);
}

import type {KnowledgeItem} from './loader.js';

export const manualFile='光谱云诊系统操作手册.docx';
export interface ManualStep {text:string;images:string[]}
export interface ManualSection {id:number;module:string;title:string;steps:ManualStep[]}

// 使用标题关联，文档重排时不能用旧章节号指向另一项操作。
const links:Record<string,string>={
  '新到货入库':'手动入库','药师帮订单入库':'药师帮订单一键入库','拍单入库教程':'拍单入库',
  '码上放心一键入库':'码上放心一键入库','临时盘点':'临时盘点','账实不符盘点':'临时盘点',
  '全量盘点':'全量盘点','报损出库':'近效期商品报损出库','邀请成员管理':'如何邀请成员并进行管理',
  '收费打印纸张':'如何打印收费单等资料','处方签名打印':'打印处方笺病历等资料',
  '处方医嘱打印':'处方笺、病历等打印资料设置','收费与药房':'如何退费退药/重新收费',
  '重新收费':'如何退费退药/重新收费','处方模板设置':'如何设置处方模板',
  '业绩与收费统计差异':'医生业绩查看和统计规则','Mac登录':'苹果系统如何使用',
  'Windows客户端安装':'Windows系统如何下载、安装客户端','进价权限':'数据权限'
};

export function matchedManual(sections:ManualSection[],rules:string[],sourceId?:string){
  if(rules.length>1)return;
  if(rules.length===1){
    const name=links[rules[0]];
    if(!name)return;
    return sections.find(s=>s.title.split('（')[0]===name);
  }
  return sections.find(s=>sourceId===manualFile+'#sec-'+s.id);
}

// 只排序原文中的图文组，不给单张图推断文档未说明的按钮。
export function stepIndex(section:ManualSection,query:string){
  const q=query.replace(/\s/g,'').toLowerCase();
  const pairs=new Set([...q].slice(1).map((_,i)=>q.slice(i,i+2)).filter(p=>/^[a-z0-9\u4e00-\u9fa5]{2}$/.test(p)));
  let best:number|undefined,max=0;
  section.steps.forEach((step,i)=>{
    const line=step.text.toLowerCase();
    const score=[...pairs].filter(pair=>line.includes(pair)).length;
    if(score>max){max=score;best=i}else if(score===max)best=undefined;
  });
  return best;
}

export function publicSection(s:ManualSection){
  return {id:s.id,module:s.module,title:s.title,steps:s.steps.map((step,i)=>({
    text:step.text,images:step.images.map((_,j)=>'/quality/manual/'+s.id+'/'+i+'/'+j)
  }))};
}

export function manualChapters(items:KnowledgeItem[]){
  return items.flatMap(item=>item.manual?[item.manual]:[]);
}

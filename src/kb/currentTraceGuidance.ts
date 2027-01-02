import { serviceRules } from '../domain/confirmedRules.js';
import type { KnowledgeItem } from './loader.js';

// R82 保留原始文档。只替换过期的在库补采指引，不改变原单查询、删除错码和已销售漏扫处理。
export function currentTraceGuidance(item: KnowledgeItem): KnowledgeItem {
  const title=item.question ?? '';
  if (!item.correction && !item.reviewedCase) {
    const shipment=/POCT客服对接流程培训|七鱼官方常用语|标准常见回复库|光谱云诊系统操作手册/.test(item.source) && /码上放心一键入库/.test(title);
    const quantity=/会话高频补充问题/.test(item.source) && /追溯码的实际可用数量如何确定/.test(title);
    if (shipment || quantity) {
      const text=shipment ? serviceRules.R93.guidance+serviceRules.R94.guidance :
        '先核对包装层级和实际可用量，每盒有独立码时按实物分别采集，不能拿一盒代扫其他盒。'+serviceRules.R91.guidance;
      return {id:item.id,source:item.source,isFaq:item.isFaq && !/教学视频/.test(title),question:title,content:title+'\n'+text,answer:text};
    }
  }
  // 旧问答把任何重复都当作两张已完成单，移除未经核实的快捷退货步骤和配图。
  if (!item.correction && !item.reviewedCase && /七鱼官方常用语|标准常见回复库|疑难问题/.test(item.source) &&
      /采购入库.*同一个药品重复入库/.test(title)) {
    const text=serviceRules.R75.duplicate;
    return {id:item.id,source:item.source,isFaq:false,question:title,content:title+'\n'+text,answer:text};
  }
  if (!/批次信息/.test(item.content) || !/追溯码/.test(title) || item.correction || item.reviewedCase) return item;
  const amend=serviceRules.R82.amend;
  const incoming='采购入库时在对应药品行采集完整追溯码。'+amend;
  const identifier='药品档案的追溯码标识码为前7位，用来识别商品，不能代替每盒药品唯一的完整追溯码。';
  if (item.id.startsWith('playbook:')) {
    const correct=(s:string)=>s.split('\n').map(l=>/批次信息/.test(l) && /补充|补录|进行扫码采集/.test(l)
      ? incoming : l).join('\n');
    return {...item,content:correct(item.content),answer:item.answer && correct(item.answer)};
  }
  if (!/七鱼官方常用语|标准常见回复库|疑难问题/.test(item.source)) return item;
  if (/药品追溯码标识码是什么/.test(title)) {
    const correct=(s:string)=>s.split('\n').map(l=>/批次信息/.test(l) && /补充采集|完整的追溯码采集/.test(l)
      ? (l.startsWith('【界面注意】') ? '【界面注意】'+identifier : identifier+incoming) : l).join('\n');
    return {...item,content:correct(item.content),answer:item.answer && correct(item.answer)};
  }
  let text:string;
  if (/批次信息补录追溯码/.test(title)) text=amend;
  else if (/如何采集.*追溯码/.test(title)) text=incoming+identifier;
  else if (/如何在零售收费页面扫追溯码出库/.test(title)) text=identifier+'在零售收费页面扫码入口扫描追溯码。'+serviceRules.R37.retail+'核对本次销售的实际药盒和已采明细，完成采集后再收费。'+amend;
  else return item;
  // 旧版教学图和视频里仍有旧入口，不随新答复发送。
  return {id:item.id,source:item.source,isFaq:false,question:title,content:title+'\n'+text,answer:text};
}

import { classifyBusiness } from '../domain/business.js';
import { getAllWorkflows, workflowHit } from '../domain/workflows.js';
import type { KnowledgeBaseRetriever } from '../kb/retriever.js';
import { unsafe, type Candidate } from './cases.js';
import { conflicts } from './conflicts.js';

const domains:Record<string,string> = {
  库存采购:'库存管理', 收费:'收费退费', 退费退药:'收费退费', 问诊:'问诊处方',
  追溯码:'医保追溯码', 医保:'医保追溯码', 打印:'打印设备',
};

// 仅使用脱敏候选。标签用于分拣和推荐核对章节，不能用来证明人工步骤正确。
export function learningSuggestion(c:Candidate, issue:string, kb:KnowledgeBaseRetriever) {
  if(c.unconfirmed || !c.result || unsafe([c.conversation,c.issue,c.solution,issue,c.result].join('\n')))return;
  const original=classifyBusiness(c.issue);
  const node=classifyBusiness(issue);
  const domain=node?.domain??original?.domain??domains[c.module];
  if(!domain)return;
  if((original && node && original.id!==node.id) || conflicts(c.issue,c.solution).length ||
      conflicts(issue,c.solution).length)return {domain,stage:'核对冲突'};
  const rule=node && getAllWorkflows().find(w=>w.id===node.id);
  const hit=rule && workflowHit(kb,rule,0.5);
  return {
    domain, id:node?.id, distinguish:node?.distinguish,
    stage:c.images?'核对原图':hit?'核对章节':'补充场景',
    title:hit?.item.question, source:hit?.item.source,
  };
}

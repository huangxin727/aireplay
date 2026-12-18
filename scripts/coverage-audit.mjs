// 只保存案例标识、版本摘要和分类。不保存会话、链接、草稿或本机审核令牌。
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
const port=Number(process.env.CASE_DESK_PORT||3015);
const response=await fetch('http://127.0.0.1:'+port+'/quality/cases',{redirect:'error'});
if(!response.ok)throw Error('审核台不可用');
const html=await response.text();
const start='const data=';
const cases=JSON.parse(html.slice(html.indexOf(start)+start.length,html.indexOf(', el=id=>'))).cases;
const rows=cases.map(c=>{
 const issue=c.saved?.issue||c.hint?.issue||c.study?.issue||c.issue;
 const status=c.selection?.rows!=null?'单条人工选择':c.related.scope?'同类规则':
  !c.related.manual.length&&!c.related.videos.length?'暂无匹配':c.related.topic?'仅同主题':'自动候选';
 return {id:c.id,revision:c.revision,hash:createHash('sha256').update(issue).digest('hex'),status,category:c.triage?.category};
});
const file='drafts/coverage-baseline.json';
if(process.argv.includes('--baseline')){
 await fs.writeFile(file,JSON.stringify(rows,null,2),{flag:'wx'});
 console.log('已记录基线',rows.length);
}else{
 const previous=JSON.parse(await fs.readFile(file,'utf8'));
 const diff=previous.map(old=>{
  const row=rows.find(r=>r.id===old.id&&r.revision===old.revision&&r.hash===old.hash);
  return {id:old.id,before:old.status,after:row?.status??'问题变化或已移除',category:row?.category};
 });
 const gaps=diff.filter(r=>r.before==='暂无匹配');
 const totals={};
 for(const r of gaps){const key=r.category??r.after;totals[key]=(totals[key]??0)+1}
 const lost=diff.filter(r=>r.before!=='暂无匹配'&&r.after==='暂无匹配').length;
 const report={baseline:previous.length,current:rows.length,gaps:gaps.length,totals,lost};
 console.log(report);
 await fs.writeFile('drafts/coverage-audit.json',JSON.stringify({...report,diff},null,2));
}

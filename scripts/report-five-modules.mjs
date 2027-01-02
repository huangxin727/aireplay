// Local report only. Do not publish historical questions or model outputs.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const third=process.argv.includes('--third');
const fresh=third||process.argv.includes('--fresh');
const home=third?'drafts/five-third/':fresh?'drafts/five-next/':'drafts/five120/';
const read=f=>fs.readFileSync(home+f,'utf8');
const data=read('cases.json'),cases=JSON.parse(data);
const hash=x=>createHash('sha256').update(x).digest('hex');
const names={S:'库存',P:'采购入库',T:'追溯码',B:'收费',D:'发药及药房出库'};
const tail=process.argv.includes('--tail15');
const retest=tail||process.argv.includes('--retest');
if(fresh&&retest)throw Error('Select one cohort');
const left=retest?'phase0':'before',right=retest?'revised':'after';
const before=JSON.parse(read(left+'.meta.json')),after=JSON.parse(read(right+'.meta.json'));
for(const key of ['model','router','verify','vision','sample']) assert.equal(before[key],after[key]);
if(!third)assert.equal(before.kb,after.kb);
else console.log('Knowledge before and after',before.kb,after.kb);
assert.equal(hash(data),before.sample);
for(const c of cases) if(c.img)assert.equal(hash(fs.readFileSync(home+'approved/'+c.img+'.jpg')),c.digest);
assert.equal(cases.length,120);
for(const field of ['id','sid','group','q'])assert.equal(new Set(cases.map(c=>c[field])).size,120);
function results(f){
 const list=read(f+'.jsonl').trim().split('\n').map(JSON.parse);
 const rows=new Map(list.map(r=>[r.id,r]));
 assert.equal(list.length,cases.length,f);
 assert.equal(rows.size,cases.length,f);
 for(const c of cases)assert.ok(rows.has(c.id),c.id);
 return rows;
}
const [a,b,u,v,p]=[left,right,left+'.review',right+'.review',retest?'revised.vs-phase0.paired':'after.paired'].map(results);
const focus=new Set();
if(retest){
 const prior=results('after.paired');
 for(const c of cases)if(c.split==='hold'&&prior.get(c.id).result==='原版更好')focus.add(c.id);
 assert.equal(focus.size,9);
}
const fixes=new Map();
if(retest&&fs.existsSync(home+'finalnine.jsonl')){
 const meta=JSON.parse(read('finalnine.meta.json'));
 for(const key of ['model','router','verify','vision','kb','sample']) assert.equal(meta[key],before[key]);
 for(const r of read('finalnine.jsonl').trim().split('\n').map(JSON.parse)){
  assert.ok(focus.has(r.id)&&!fixes.has(r.id)&&!r.errors.length);
  fixes.set(r.id,r);
 }
 assert.equal(fixes.size,focus.size);
}
if(!fresh&&!retest&&fs.existsSync(home+'fix.jsonl')){
 const meta=JSON.parse(read('fix.meta.json'));
 assert.equal(meta.sample,before.sample);
 assert.equal(meta.kb,before.kb);
 for(const r of read('fix.jsonl').trim().split('\n').map(JSON.parse)){
  assert.ok(a.has(r.id)&&!fixes.has(r.id)&&!r.errors.length);
  fixes.set(r.id,r);
 }
 assert.equal(fixes.size,11);
}
for(const label of third?['focused']:fresh?['postcheck','confirmed68final']:[]){
 if(!fs.existsSync(home+label+'.jsonl'))continue;
 const meta=JSON.parse(read(label+'.meta.json'));
 for(const key of ['model','router','verify','vision','sample'])assert.equal(meta[key],after[key]);
 if(!third)assert.equal(meta.kb,after.kb);
 else console.log('Targeted knowledge',meta.kb);
 for(const r of read(label+'.jsonl').trim().split('\n').map(JSON.parse)){
  assert.ok(a.has(r.id)&&!fixes.has(r.id)&&!r.errors.length);
  fixes.set(r.id,r);
 }
}
const votes=new Map(),finalChecks=new Map();
if(third && fixes.size){
 const chosen=new Set([...rowsWith('原版更好',p,'result'),...rowsWith('错误',v,'grade'),
  ...'P05 T17 D13 S22 T01 T21 B12 S05 P04 B18'.split(' ')]);
 function rowsWith(value,map,key){return [...map.values()].filter(r=>r[key]===value).map(r=>r.id)}
 assert.deepEqual(new Set(fixes.keys()),chosen);
 for(const vote of read('focused.vs-after.paired.jsonl').trim().split('\n').map(JSON.parse)){
  assert.ok(fixes.has(vote.id)&&!votes.has(vote.id));
  votes.set(vote.id,vote);
 }
 assert.equal(votes.size,fixes.size);
 if(fs.existsSync(home+'finalcheck.jsonl')){
  const last=JSON.parse(read('finalcheck.meta.json')),prev=JSON.parse(read('focused.meta.json'));
  for(const key of ['model','router','verify','vision','sample','kb'])assert.equal(last[key],prev[key]);
  for(const r of read('finalcheck.jsonl').trim().split('\n').map(JSON.parse)){
   assert.ok(votes.has(r.id)&&!finalChecks.has(r.id)&&!r.errors.length);
   finalChecks.set(r.id,r);
  }
  assert.deepEqual(new Set(finalChecks.keys()),new Set(['D13','D20','T17','B24']));
 }
}
let screenCheck;
if(third && fs.existsSync(home+'screencheck.jsonl')){
 const meta=JSON.parse(read('screencheck.meta.json'));
 assert.equal(meta.sample,after.sample);
 assert.equal(meta.reusedVision,'finalcheck');
 screenCheck=JSON.parse(read('screencheck.jsonl'));
 assert.equal(screenCheck.id,'D20');
 assert.deepEqual(screenCheck.visual,finalChecks.get('D20').visual);
 assert.equal(screenCheck.errors.length,0);
}
const detail=new Map();
if(tail){
 const subset=cases.filter(c=>p.get(c.id).result==='原版更好');
 assert.equal(subset.length,15);
 const meta=JSON.parse(read('tail15.meta.json'));
 for(const key of ['model','router','verify','vision','kb','sample'])assert.equal(meta[key],before[key]);
 for(const file of ['tail15','tail15.vs-revised.paired','tail15.vs-phase0.paired']){
  const list=read(file+'.jsonl').trim().split('\n').map(JSON.parse);
  assert.equal(list.length,subset.length);
  const records=new Map(list.map(r=>[r.id,r]));
  for(const c of subset){
   const r=records.get(c.id);
   assert.ok(r&&!r.errors?.length);
   detail.set(c.id,{...detail.get(c.id),[file]:r});
  }
 }
}
const rows=cases.map(c=>({...c,old:a.get(c.id),now:b.get(c.id),first:u.get(c.id),last:v.get(c.id),pair:p.get(c.id)}));
for(const side of ['old','now']){
 const output=rows.map(c=>c[side]);
 console.log(side,'model',output.filter(o=>o.stages.length||o.vis).length,'vision',output.filter(o=>o.vis).length,'handoff',output.filter(o=>o.action==='handoff').length,'errors',output.filter(o=>o.errors.length).length);
}
const count=(list,field,values)=>values.map(val=>list.filter(c=>field(c)===val).length);
const grades=['通过','可改进','错误','待核实'],resultsOrder=['新版更好','持平','原版更好','不确定'];
for(const key of ['all',...(fresh?[]:['dev','hold']),...Object.keys(names),...(retest?['focus']:[])]){
 const g=rows.filter(c=>key==='all'||c.cat===key||c.split===key||key==='focus'&&focus.has(c.id));
 const metrics=[count(g,c=>c.first.grade,grades),count(g,c=>c.last.grade,grades),count(g,c=>c.pair.result,resultsOrder)];
 for(const m of metrics)assert.equal(m.reduce((s,n)=>s+n,0),g.length);
 console.log(key,metrics.map(m=>m.join('/')).join(' | '));
}
if(tail)console.log('Above metrics refer to the historical 120 cases. Rendering the 15 regressions only.');
console.log('identical',rows.filter(c=>c.pair.identical).length,'grade drift',rows.filter(c=>c.pair.identical&&c.first.grade!==c.last.grade).length);
const esc=s=>String(s||'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const select=(id,label,values)=>'<select aria-label="'+label+'" id="'+id+'"><option value="">'+label+'</option>'+values.map(x=>'<option>'+x+'</option>').join('')+'</select>';
const reply=(r,grade)=>'<section><b>'+(r.action==='handoff'?'转人工':r.slot?'追问':'回复')+' · '+esc(grade.grade)+'</b><p>'+esc(r.reply)+'</p><small>'+esc(grade.why)+'</small></section>';
const voteSummary=count([...votes.values()],v=>v.result,resultsOrder);
if(votes.size)console.log('focused',voteSummary,'final checks',finalChecks.size);
const followupInfo=votes.size?'<p>定向版与右侧相比，定向版更好 '+voteSummary[0]+' 段，持平 '+voteSummary[1]+' 段，右侧更好 '+voteSummary[2]+' 段。定向版新增 R83 至 R85，评审仍用 R01 至 R79。另有 '+finalChecks.size+' 段末次回放，未重新评分。</p>':'';
const overview=fresh?'<p><strong>修复版更好 '+rows.filter(c=>c.pair.result==='新版更好').length+' 段　持平 '+rows.filter(c=>c.pair.result==='持平').length+' 段　修复前更好 '+rows.filter(c=>c.pair.result==='原版更好').length+' 段</strong>　另有 '+fixes.size+' 段定向复查，未改动原始成绩。</p>':'';
const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>光谱云诊 · '+(tail?'15 段定向回放':'120 段盲测对照')+'</title><style>body{margin:2rem auto;padding:0 1rem;max-width:1100px;background:#f3f6f9;color:#142943;font:16px/1.6 system-ui}article{margin:16px 0;padding:20px;border-radius:12px;background:white}header{position:sticky;top:0;padding:10px;background:#e0edf2}select,input{padding:7px;margin:4px;max-width:100%}div{display:grid;grid-template-columns:1fr 1fr;gap:20px}section{padding:14px;background:#f5f6fa}section+section{background:#edfaf6}small{color:#52657a}p{white-space:pre-wrap;overflow-wrap:anywhere}strong{color:#00644f}@media(max-width:720px){div{grid-template-columns:1fr}header{position:static}}</style><h1>'+(tail?'15 段定向回放':'五模块历史会话盲测')+(third?' · 第三批':fresh?' · 第二批':'')+'</h1><p>内部脱敏回放 · '+(tail?'上排左为最初基线，右为上轮优化。下排为本次修复结果。筛选项按上排评级。旧版评审未纳入 R62 至 R65。':third?'左侧为独立盲测，右侧为同题修复回归。两版按冻结的 R01 至 R79 盲评，右侧含更新后的知识和 R80 至 R82，质检意见可能与新规则不符。':fresh?'左为修复前，右为修复后。120 段独立样本，两版按同一份 R01 至 R65 评审。编号仅在本批内有效。':'左为初测，右为复测。称呼和链接可能被自动遮盖。单版评级沿用初测规则，双版比较采用补充确认后的规则。')+'模型意见仅供复核，请勿直接用作操作依据或对外转发。</p>'+overview+followupInfo+'<header>'+
 (retest&&!tail?'<strong>左侧 7dddc06 · 右侧本轮优化版</strong> '+select('focus','全部范围',['原退化 9 段','其他']):'')+
 select('domain','全部模块',Object.values(names))+(fresh?select('followup','全部回放',['有定向复查','仅盲测']):'')+select('split','全部样本',fresh?['独立盲测']:['开发','留出'])+select('grade',fresh?'修复后评级':'复测评级',grades)+select('result','双版比较',resultsOrder)+'<input id="keyword" placeholder="编号或关键词"><span id="total">'+(tail?15:120)+' 段</span></header>'+
 rows.filter(c=>!tail||detail.has(c.id)).map(c=>{
 const item=detail.get(c.id);
 const group=fresh?'独立盲测':c.split==='dev'?'开发':'留出';
 const tag=focus.has(c.id)?'原退化 9 段':'其他';
 const scope=fresh?' data-followup="'+(fixes.has(c.id)?'有定向复查':'仅盲测')+'"':retest&&!tail?' data-focus="'+tag+'"':'';
 return '<article'+scope+' data-domain="'+names[c.cat]+'" data-split="'+group+'" data-grade="'+c.last.grade+'" data-result="'+c.pair.result+'"><small>'+c.id+' · '+names[c.cat]+' · '+group+(c.img?' · 附图':'')+(focus.has(c.id)?' · '+tag:'')+'</small>'+
 (c.history.length?'<details><summary>上一轮对话</summary><p>'+esc(c.history.join('\n'))+'</p></details>':'')+
 '<h3>'+esc(c.q)+'</h3>'+(c.img?'<details><summary>两次截图识别摘要</summary><p>'+esc([c.old,c.now].map(r=>r.visual?.summary||'无摘要').join('\n'))+'</p></details>':'')+
 '<div>'+reply(c.old,c.first)+reply(c.now,c.last)+'</div><p><strong>'+c.pair.result+'</strong>　'+esc(c.pair.why)+'</p>'+
 (tail?'<section><b>本次修复</b><p>'+esc(item.tail15.reply)+'</p>'+['revised','phase0'].map((label,i)=>{
   const vote=item['tail15.vs-'+label+'.paired'];
   return '<p>与'+(i?'最初基线':'上轮优化')+'相比 · '+esc(vote.result)+'　'+esc(vote.why)+'</p>';
 }).join('')+'</section>':fixes.has(c.id)?'<section><b>后续定向回放 · '+(fixes.get(c.id).action==='handoff'?'转人工':'回复')+' · 不计入双版统计</b><p>'+esc(fixes.get(c.id).reply)+'</p>'+
 (votes.has(c.id)?'<p>与右侧相比 · '+esc(votes.get(c.id).result.replace('新版','定向版').replace('原版','右侧版本'))+'　'+esc(votes.get(c.id).why)+'</p>':'')+
 (finalChecks.has(c.id)?'<b>末次回放 · 未评分</b><p>'+esc(finalChecks.get(c.id).reply)+'</p>':'')+
 (screenCheck?.id===c.id?'<b>同一看图摘要修正后 · 未评分</b><p>'+esc(screenCheck.reply)+'</p>':'')+'</section>':'')+'</article>';
 }).join('')+'<script>const find=id=>document.getElementById(id);function update(){let n=0;for(const e of document.querySelectorAll("article")){e.hidden=Object.keys(e.dataset).some(k=>find(k).value&&find(k).value!==e.dataset[k])||!e.textContent.toLowerCase().includes(find("keyword").value.toLowerCase().trim());if(!e.hidden)n++}find("total").textContent=n+" 段"}document.addEventListener("input",update)</script></html>';
fs.writeFileSync(home+(tail?'tail15.html':retest?'retest.html':'comparison.html'),html);


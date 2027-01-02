// 读取脱敏回放，独立保留盲测和后续修订。
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const root='drafts/trace-seventh/',prev='drafts/trace-sixth/';
const read=f=>fs.readFileSync(f,'utf8').trim();
const json=f=>JSON.parse(read(f+'.json'));
const lines=f=>read(f+'.jsonl').split('\n').map(JSON.parse);
const keyed=a=>{const m=new Map(a.map(x=>[x.id,x]));assert.equal(m.size,a.length);return m};
const meta=json(root+'blind.meta');
const latest=suffix=>new Map(['blind','finalcheck','notice'].flatMap(l=>lines(prev+l+suffix)).map(x=>[x.id,x]));
const prior=latest(''), score=latest('.review');
const grades=['错误','待核实','可改进','通过'];
const count=(a,fn)=>Object.fromEntries(Object.entries(Object.groupBy(a,fn)).map(([k,v])=>[k,v.length]));
const stats=a=>count(a,x=>x.grade);
function panel(home,label,n) {
 const path=home+label, a=keyed(lines(path)), g=keyed(lines(path+'.review')), m=json(path+'.meta');
 const pool=keyed(json(home+'cases'));
 assert.equal(createHash('sha256').update(read(home+'cases.json')).digest('hex'),m.sample);
 assert.equal(a.size,n);assert.equal(g.size,n);
 if(label==='sevenreplay')for(const k of ['src','kb','model','router','vision','verify'])assert.equal(m[k],meta[k]);
 return [...a.values()].map(x=>{
  const id=x.id,c=pool.get(id),y=g.get(id);
  assert(c&&y&&grades.includes(y.grade)&&x.action!=='error');
  const kind=c.img?(c.history.length?'截图多轮':'截图单轮'):(c.history.length?'文本多轮':'文本单轮');
  return {id,c,x,kind,grade:y.grade,why:y.why,rule:y.rule,...(home===prev?{prior:prior.get(id),initial:score.get(id).grade}:{})};
 });
}
const rows=panel(root,'blind',120),ret=panel(prev,'sevenreplay',12);
const follow=panel(root,'after',120);
const firstById=keyed(rows),finalById=keyed(follow);
const delta=x=>firstById.get(x.id).grade+'→'+x.grade;
for(const k of ['kb','model','router','vision','verify'])assert.equal(json(root+'after.meta')[k],meta[k]);
const output={after:{grades:stats(follow),images:stats(follow.filter(x=>x.c.img)),multi:stats(follow.filter(x=>x.c.history.length)),changes:count(follow,delta),regressed:follow.filter(x=>firstById.get(x.id).grade==='通过'&&x.grade!=='通过').map(x=>x.id),errors:follow.filter(x=>x.x.errors.length).map(x=>x.id)},grades:stats(rows),types:Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.kind)).map(([k,a])=>[k,stats(a)])),
history:count(rows,x=>x.c.history.length/2),images:stats(rows.filter(x=>x.c.img)),multi:stats(rows.filter(x=>x.c.history.length)),
actions:count(rows,r=>r.x.action),modelTurns:rows.filter(r=>r.x.stages.length||r.x.vis).length,vision:rows.filter(r=>r.x.vis).length,errors:rows.filter(r=>r.x.errors.length).map(r=>r.id),
old:stats(ret),changes:count(ret,x=>x.initial+'→'+x.grade)};
console.log(output);
const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const second=keyed(lines(root+'reread'));
const stability=keyed(json(root+'stability').rows);
const fixes=(home,label)=>fs.existsSync(home+label+'.review.jsonl')?{replies:keyed(lines(home+label)),grades:keyed(lines(home+label+'.review'))}:undefined;
const close=fixes(root,'close'),verify=fixes(root,'verify');
const repair=fixes(root,'postcheck'),oldRepair=fixes(prev,'sevenfix');
const reply=x=>esc(x.reply||x.reason||'未输出文字');
function card({id,kind,grade,why,rule,c,x,p,prior,initial}){
 const after=!prior&&finalById.get(id);
 const pair=prior?oldRepair:repair;
 const fix=pair?.replies.get(id),review=pair?.grades.get(id);
 const reread=!prior&&second.get(id),comparison=stability.get(id);
 const line=(title,s)=>'<div class="line"><span>'+title+'</span><div>'+s+'</div></div>';
 return '<details data-grade="'+grade+'" data-kind="'+kind+'"><summary><b>'+id+'</b><em class="g'+grades.indexOf(grade)+'">'+grade+'</em><small>'+kind+'</small><span>'+esc(c.q)+'</span>'+(after?'<em class="g'+grades.indexOf(after.grade)+'">复测 '+esc(after.grade)+'</em>':'')+(p?'<b>'+esc(p.result)+'</b>':'')+'</summary>'+
 (c.history.length?line('前文',c.history.map((s,j)=>(j%2?'客服　':'客户　')+esc(s)).join('<br>')):'')+(x.visual?line('看图摘要',esc(x.visual.summary)+' '+esc(Object.values(x.visual.trace??{}).join(' · '))):'')+
 (prior?line(initial?'原评 '+initial:'修复前',reply(prior)):'')+line(prior?'本次回放':'首个动作',reply(x))+
 line('独立质检',esc(rule)+' '+esc(why))+(p?line('匿名对比',esc(p.why)):'')+
 (reread?line('再次读图',esc(reread.visual.summary)+' '+esc(Object.values(reread.visual.trace??{}).join(' · '))+' · '+(comparison.actionEqual?'首个动作类型一致':'答复与转人工发生变化')+(comparison.traceEqual?'':' · 追溯字段变化')):'')+
 (fix&&review?line('定向复测',esc(review.grade)+' · '+reply(fix))+line('复测质检',esc(review.why)):'')+
 (after?line('全量复测',esc(delta(after))+' · '+reply(after.x))+line('复测判定',esc(after.why)):'')+
 (!prior&&close?.grades.has(id)?line('末轮抽查',esc(close.grades.get(id).grade)+' · '+reply(close.replies.get(id)))+line('抽查判定',esc(close.grades.get(id).why)):'')+
 (!prior&&verify?.grades.has(id)?line('提示修订后',esc(verify.grades.get(id).grade)+' · '+reply(verify.replies.get(id)))+line('修订质检',esc(verify.grades.get(id).why)):'')+
 line('首轮处理',esc(x.action==='handoff'?'转人工':x.slot?'追问':'答复')+' · '+esc(x.flow?.join(' / ')||'通用处理')+' · '+(x.stages.length?'调用云端':x.vis?('云端看图'):'本地直接处理'))+'</details>';
}
const options=a=>a.map(x=>'<option>'+esc(x)+'</option>').join('');
const panels=[rows,ret].map((a,i)=>'<section '+(i?'hidden':'')+'><div class="stats">'+grades.map((g,j)=>'<span class="g'+j+'">'+g+' <b>'+(stats(a)[g]||0)+'</b></span>').join('')+'</div>'+
 '<p>'+(i?'第六批抽取 12 段与此前最近一次记录对照。题号仅在同一批内有效。':'从前六批之外抽取。每段只评第一个动作，追问和必要转人工也可通过。')+'</p>'+
 a.sort((x,y)=>grades.indexOf(x.grade)-grades.indexOf(y.grade)||x.id.localeCompare(y.id)).map(card).join('')+'</section>').join('');
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>追溯码 · 第七批独立盲测</title><style>
*{box-sizing:border-box}body{margin:0 auto;padding:24px 4vw;max-width:1170px;background:#f6f8fb;color:#142f46;font:15px/1.7 "Microsoft YaHei",sans-serif}
h1{margin:0;font-size:clamp(23px,3vw,34px)}p,small,.line span{color:#52677b}nav,.stats,summary{display:flex;gap:12px;align-items:center;flex-wrap:wrap}nav{position:sticky;top:0;background:#f6f8fb;padding:16px 0;border-bottom:1px solid #ccd9df}
input,select{border:1px solid #bbcbd9;border-radius:6px;background:white;color:inherit;font:inherit;padding:6px;max-width:100%}input{flex:1;min-width:150px}
.stats span,em{padding:2px 10px;border-radius:5px;font-style:normal}.stats{margin-top:18px}.stats span{padding:8px 18px}.g0{background:#ffe4de;color:#95260c}.g1{background:#e7eafb;color:#3e4688}.g2{background:#ffefca;color:#875300}.g3{background:#d5f5ec;color:#126353}
details{background:white;border:1px solid #e1e8ef;border-radius:9px;margin-bottom:8px;overflow-wrap:anywhere}summary{padding:14px;cursor:pointer}summary span{flex:1;min-width:160px}summary::after{content:'＋'}details[open] summary::after{content:'−'}
.line{display:grid;grid-template-columns:82px 1fr;border-top:1px solid #eef3f6;padding:10px 16px;white-space:pre-wrap}.line:last-child{font-size:13px;color:#52677b}
</style><h1>追溯码 · 第七批独立盲测</h1><p>光谱云诊客服　｜　${esc(meta.model)} · ${esc(meta.verify)}　｜　仅供内部复核</p>
<p>首轮通过 ${stats(rows)['通过']} / 120　｜　修订后同题通过 ${stats(follow)['通过']} / 120　｜　首轮通过后降级 ${output.after.regressed.length} 段。可搜索“通过→错误”核对退化，复测不计入首次盲测。</p>
<nav><select aria-label="批次"><option>新样本 120 段</option><option>第六批复测 12 段</option></select><select aria-label="质检"><option value="">首轮评分</option>${options(grades)}</select><select aria-label="形式"><option value="">全部形式</option>${options(['文本单轮','文本多轮','截图单轮','截图多轮'])}</select><input type="search" placeholder="检索编号、问题、规则或答复"><strong></strong></nav>${panels}
<p>搜索“追溯字段变化”查看二次读图差异，搜索“定向复测”对照修订后的答复。原始云端评分保留不改。客服业务规则和后续代码复核结论见配套说明。未附原始截图、会话标识或客户下一轮回复。</p>
<script>
const [batch,grade,kind,search]=document.querySelectorAll('select,input');
function filter(){
 let n=0;
 document.querySelectorAll('section').forEach((s,i)=>{
  s.hidden=i!==batch.selectedIndex;
  if(s.hidden)return;
  s.querySelectorAll('details').forEach(d=>{
   d.hidden=!!((grade.value&&grade.value!==d.dataset.grade)||(kind.value&&kind.value!==d.dataset.kind)||!d.textContent.toLowerCase().includes(search.value.trim().toLowerCase()));
   if(!d.hidden)n++;
  });
 });
 document.querySelector('strong').textContent=n+' 段';
}
document.querySelector('nav').addEventListener('input',filter);filter();
</script></html>`;
fs.writeFileSync(root+'report.html',html);
fs.writeFileSync(root+'summary.json',JSON.stringify(output,null,2));

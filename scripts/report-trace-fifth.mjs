// 本地离线生成。只读取已冻结的脱敏回放，不读取原始会话或图片。
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const root='drafts/trace-fifth/',prev='drafts/five-fourth/';
const read=f=>fs.readFileSync(f,'utf8').trim();
const json=f=>JSON.parse(read(f+'.json'));
const lines=f=>read(f+'.jsonl').split('\n').map(JSON.parse);
const keyed=a=>{const m=new Map(a.map(x=>[x.id,x]));assert.equal(m.size,a.length);return m};
const b=root+'blind', meta=json(b+'.meta'), fresh=json(root+'cases'), old=keyed(json(prev+'cases'));
const run=keyed(lines(b)), grade=keyed(lines(b+'.review')), replay=keyed(lines(prev+'tracefinal'));
const reviews=keyed(lines(prev+'tracerepair.review'));
const previous=new Map(), pairs=new Map();
for(const l of ['blind','targeted','verifyfix']){
 for(const x of lines(prev+l))previous.set(x.id,x);
 for(const x of lines(prev+'tracefinal.vs-'+l+'.paired')){
  assert(!pairs.has(x.id)); pairs.set(x.id,{...x,l});
 }
}
for(const k of ['src','kb','model','verify','router','vision'])
 assert.equal(meta[k],json(prev+'tracefinal.meta')[k]);
assert.equal(createHash('sha256').update(read(root+'cases.json')).digest('hex'),meta.sample);
assert.equal(keyed(fresh).size,120);assert.equal(run.size,120);assert.equal(grade.size,120);
assert.equal(replay.size,29);assert.equal(pairs.size,29);assert.equal(reviews.size,29);
for(const x of lines(prev+'tracerepair')){
 const y=replay.get(x.id);
 for(const k of ['action','reply','visual'])assert.deepEqual(x[k],y[k]);
}
const typ=c=>c.img?'截图':c.history.length?'多轮':'单轮';
const count=(a,fn)=>Object.fromEntries(Object.entries(Object.groupBy(a,fn)).map(([k,v])=>[k,v.length]));
const rows=fresh.map(c=>{
 const x=run.get(c.id),y=grade.get(c.id);
 return {id:c.id,kind:typ(c),grade:y.grade,why:y.why,rule:y.rule,x,c};
});
const ret=[...replay.values()].sort((a,b)=>a.id.localeCompare(b.id)).map(x=>{
 const c=old.get(x.id),p=pairs.get(x.id),y=reviews.get(x.id);
 return {id:c.id,kind:typ(c),grade:y.grade,rule:y.rule,why:y.why,c,x,p,prior:previous.get(c.id)};
});
for(const {x,c} of [...rows,...ret]){assert(x.action && x.action!=='error');if(c.img)assert(x.visual)}
const grades=['错误','待核实','可改进','通过'], stats=a=>count(a,r=>r.grade);
const output={
 grades:stats(rows),types:Object.fromEntries(Object.entries(Object.groupBy(rows,r=>r.kind)).map(([k,a])=>[k,stats(a)])),
 actions:count(rows,r=>r.x.action), modelTurns:rows.filter(r=>r.x.stages.length||r.x.vis).length,
 vision:rows.filter(r=>r.x.vis).length,errors:rows.filter(r=>r.x.errors.length).map(r=>r.id),
 old:stats(ret),paired:count(ret,r=>r.p.result)
};
const fix=keyed(lines(root+'followup')), checked=keyed(lines(root+'followup.review'));
assert.equal(fix.size,35);assert.equal(checked.size,35);
assert.equal(json(root+'followup.meta').sample,meta.sample);
const targeted=rows.filter(r=>fix.has(r.id)).map(r=>{
 const y=checked.get(r.id),x=fix.get(r.id);
 assert.equal(x.errors.length,0); assert(x.action!=='error');
 return {...r,x,prior:r.x,initial:r.grade,grade:y.grade,why:y.why,rule:y.rule};
});
assert.equal(targeted.length,35);
output.targeted={before:count(targeted,t=>t.initial),after:stats(targeted),originalErrors:stats(targeted.filter(t=>t.initial==='错误'))};
const closeout=keyed(lines(root+'closeout')), finalCheck=keyed(lines(root+'closeout.review'));
assert.deepEqual([...closeout.keys()].sort(),targeted.filter(r=>r.grade!=='通过').map(r=>r.id).sort());
assert.equal(json(root+'closeout.meta').sample,meta.sample);
output.closeout=count([...finalCheck.values()],x=>x.grade);
for (const [id,x] of closeout) {assert.equal(x.errors.length,0); assert(finalCheck.has(id))}
console.log(output);
const esc=s=>String(s??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const reply=x=>esc(x.reply||x.reason||'未输出文字');
function card({id,kind,grade,why,rule,c,x,p,prior,initial}){
 const line=(title,s)=>'<div class="line"><span>'+title+'</span><div>'+s+'</div></div>';
 return '<details data-grade="'+grade+'" data-kind="'+kind+'"><summary><b>'+id+'</b><em class="g'+grades.indexOf(grade)+'">'+grade+'</em><small>'+kind+'</small><span>'+esc(c.q)+'</span>'+(p?'<b>'+esc(p.result)+'</b>':'')+'</summary>'+
 (c.history.length?line('上轮对话',c.history.map(esc).join('<br>')):'')+(x.visual?line('看图摘要',esc(x.visual.summary)):'')+
 (prior?line(initial?'原评 '+initial:'修复前',reply(prior)):'')+line(prior?'修复后':'首个动作',reply(x))+
 line('独立质检',esc(rule)+' '+esc(why))+(p?line('匿名对比',esc(p.why)):'')+
 (initial&&closeout.has(id)?line('单独修订',reply(closeout.get(id)))+line('再次复核',esc(finalCheck.get(id).grade+' · '+finalCheck.get(id).why)):'')+
 line('处理方式',esc(x.action==='handoff'?'转人工':x.slot?'追问':'答复')+' · '+esc(x.flow?.join(' / ')||'通用处理')+' · '+(x.stages.length?'调用云端':x.vis?(prior?'复用看图结果':'云端看图'):'本地直接处理'))+'</details>';
}
const options=a=>a.map(x=>'<option>'+esc(x)+'</option>').join('');
const panels=[rows,ret,targeted].map((a,i)=>'<section '+(i?'hidden':'')+'><div class="stats">'+grades.map((g,j)=>'<span class="g'+j+'">'+g+' <b>'+(stats(a)[g]||0)+'</b></span>').join('')+'</div>'+
 '<p>'+(i===2?'同一批 35 道已知题，使用更新后的 R01–R99 复查。展开未通过项可查看后来单独复核的结果。各轮分数分别保留。':i?'每段与第四批最近一次答复对比，顺序随机。独立评分与相对偏好分别展示。':'从前四批之外抽取。每段只评第一个动作，追问和必要转人工也可通过。')+'</p>'+
 a.sort((x,y)=>grades.indexOf(x.grade)-grades.indexOf(y.grade)||x.id.localeCompare(y.id)).map(card).join('')+'</section>').join('');
const html=`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>追溯码 · 第五批独立盲测</title><style>
*{box-sizing:border-box}body{margin:0 auto;padding:24px 4vw;max-width:1170px;background:#f6f8fb;color:#142f46;font:15px/1.7 "Microsoft YaHei",sans-serif}
h1{margin:0;font-size:clamp(23px,3vw,34px)}p,small,.line span{color:#52677b}nav,.stats,summary{display:flex;gap:12px;align-items:center;flex-wrap:wrap}nav{position:sticky;top:0;background:#f6f8fb;padding:16px 0;border-bottom:1px solid #ccd9df}
input,select{border:1px solid #bbcbd9;border-radius:6px;background:white;color:inherit;font:inherit;padding:6px;max-width:100%}input{flex:1;min-width:150px}
.stats span,em{padding:2px 10px;border-radius:5px;font-style:normal}.stats{margin-top:18px}.stats span{padding:8px 18px}.g0{background:#ffe4de;color:#95260c}.g1{background:#e7eafb;color:#3e4688}.g2{background:#ffefca;color:#875300}.g3{background:#d5f5ec;color:#126353}
details{background:white;border:1px solid #e1e8ef;border-radius:9px;margin-bottom:8px;overflow-wrap:anywhere}summary{padding:14px;cursor:pointer}summary span{flex:1;min-width:160px}summary::after{content:'＋'}details[open] summary::after{content:'−'}
.line{display:grid;grid-template-columns:82px 1fr;border-top:1px solid #eef3f6;padding:10px 16px;white-space:pre-wrap}.line:last-child{font-size:13px;color:#52677b}
</style><h1>追溯码 · 第五批独立盲测</h1><p>光谱云诊客服　｜　${esc(meta.model)} · ${esc(meta.verify)}　｜　仅供内部复核</p>
<nav><select aria-label="批次"><option>新样本 120 段</option><option>旧例复测 29 段</option><option>第五批修后 35 段</option></select><select aria-label="质检"><option value="">全部评分</option>${options(grades)}</select><select aria-label="形式"><option value="">全部形式</option>${options(['单轮','多轮','截图'])}</select><input type="search" placeholder="检索编号、问题、规则或答复"><strong></strong></nav>${panels}
<p>原始云端评分保留不改。客服业务规则和后续代码复核结论见配套说明。未附原始截图、会话标识或客户下一轮回复。</p>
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

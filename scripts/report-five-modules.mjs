// Local report only. Do not publish historical questions or model outputs.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const home='drafts/five120/';
const read=f=>fs.readFileSync(home+f,'utf8');
const data=read('cases.json'),cases=JSON.parse(data);
const hash=x=>createHash('sha256').update(x).digest('hex');
const names={S:'库存',P:'采购入库',T:'追溯码',B:'收费',D:'发药及药房出库'};
const before=JSON.parse(read('before.meta.json')),after=JSON.parse(read('after.meta.json'));
for(const key of ['model','router','verify','vision','kb','sample']) assert.equal(before[key],after[key]);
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
const [a,b,u,v,p]=['before','after','before.review','after.review','after.paired'].map(results);
const fixes=new Map();
if(fs.existsSync(home+'fix.jsonl')){
 const meta=JSON.parse(read('fix.meta.json'));
 assert.equal(meta.sample,before.sample);
 assert.equal(meta.kb,before.kb);
 for(const r of read('fix.jsonl').trim().split('\n').map(JSON.parse)){
  assert.ok(a.has(r.id)&&!fixes.has(r.id)&&!r.errors.length);
  fixes.set(r.id,r);
 }
 assert.equal(fixes.size,11);
}
const rows=cases.map(c=>({...c,old:a.get(c.id),now:b.get(c.id),first:u.get(c.id),last:v.get(c.id),pair:p.get(c.id)}));
for(const side of ['old','now']){
 const output=rows.map(c=>c[side]);
 console.log(side,'model',output.filter(o=>o.stages.length||o.vis).length,'vision',output.filter(o=>o.vis).length,'handoff',output.filter(o=>o.action==='handoff').length,'errors',output.filter(o=>o.errors.length).length);
}
const count=(list,field,values)=>values.map(val=>list.filter(c=>field(c)===val).length);
const grades=['通过','可改进','错误','待核实'],resultsOrder=['新版更好','持平','原版更好','不确定'];
for(const key of ['all','dev','hold',...Object.keys(names)]){
 const g=rows.filter(c=>key==='all'||c.cat===key||c.split===key);
 const metrics=[count(g,c=>c.first.grade,grades),count(g,c=>c.last.grade,grades),count(g,c=>c.pair.result,resultsOrder)];
 for(const m of metrics)assert.equal(m.reduce((s,n)=>s+n,0),g.length);
 console.log(key,metrics.map(m=>m.join('/')).join(' | '));
}
console.log('identical',rows.filter(c=>c.pair.identical).length,'grade drift',rows.filter(c=>c.pair.identical&&c.first.grade!==c.last.grade).length);
const esc=s=>String(s||'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const select=(id,label,values)=>'<select aria-label="'+label+'" id="'+id+'"><option value="">'+label+'</option>'+values.map(x=>'<option>'+x+'</option>').join('')+'</select>';
const reply=(r,grade)=>'<section><b>'+(r.action==='handoff'?'转人工':r.slot?'追问':'回复')+' · '+esc(grade.grade)+'</b><p>'+esc(r.reply)+'</p><small>'+esc(grade.why)+'</small></section>';
const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>光谱云诊 · 120 段盲测对照</title><style>body{margin:2rem auto;padding:0 1rem;max-width:1100px;background:#f3f6f9;color:#142943;font:16px/1.6 system-ui}article{margin:16px 0;padding:20px;border-radius:12px;background:white}header{position:sticky;top:0;padding:10px;background:#e0edf2}select,input{padding:7px;margin:4px;max-width:100%}div{display:grid;grid-template-columns:1fr 1fr;gap:20px}section{padding:14px;background:#f5f6fa}section+section{background:#edfaf6}small{color:#52657a}p{white-space:pre-wrap;overflow-wrap:anywhere}strong{color:#00644f}@media(max-width:720px){div{grid-template-columns:1fr}header{position:static}}</style><h1>五模块历史会话盲测</h1><p>内部脱敏回放 · 左为初测，右为复测。单版评级沿用初测规则，双版比较采用补充确认后的规则。模型意见仅供复核，请勿直接用作操作依据或对外转发。</p><header>'+
 select('domain','全部模块',Object.values(names))+select('split','全部样本',['开发','留出'])+select('grade','复测评级',grades)+select('result','双版比较',resultsOrder)+'<input id="keyword" placeholder="编号或关键词"><span id="total">120 段</span></header>'+
 rows.map(c=>{
 const group=c.split==='dev'?'开发':'留出';
 return '<article data-domain="'+names[c.cat]+'" data-split="'+group+'" data-grade="'+c.last.grade+'" data-result="'+c.pair.result+'"><small>'+c.id+' · '+names[c.cat]+' · '+group+(c.img?' · 附图':'')+'</small>'+
 (c.history.length?'<details><summary>上一轮对话</summary><p>'+esc(c.history.join('\n'))+'</p></details>':'')+
 '<h3>'+esc(c.q)+'</h3>'+(c.img?'<details><summary>两次截图识别摘要</summary><p>'+esc([c.old,c.now].map(r=>r.visual?.summary||'无摘要').join('\n'))+'</p></details>':'')+
 '<div>'+reply(c.old,c.first)+reply(c.now,c.last)+'</div><p><strong>'+c.pair.result+'</strong>　'+esc(c.pair.why)+'</p>'+
 (fixes.has(c.id)?'<section><b>后续定向回放 · 不计入盲测</b><p>'+esc(fixes.get(c.id).reply)+'</p></section>':'')+'</article>';
 }).join('')+'<script>const find=id=>document.getElementById(id);function update(){let n=0;for(const e of document.querySelectorAll("article")){e.hidden=Object.keys(e.dataset).some(k=>find(k).value&&find(k).value!==e.dataset[k])||!e.textContent.toLowerCase().includes(find("keyword").value.toLowerCase().trim());if(!e.hidden)n++}find("total").textContent=n+" 段"}document.addEventListener("input",update)</script></html>';
fs.writeFileSync(home+'comparison.html',html);


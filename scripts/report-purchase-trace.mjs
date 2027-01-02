// Local-only report. Keep raw session identifiers, media and unredacted transcripts out of this page.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const dir='drafts/five-fourth/',prev='drafts/five-third/';
const sha=b=>createHash('sha256').update(b).digest('hex');
const file=p=>fs.readFileSync(p,'utf8');
const read=p=>JSON.parse(file(p+'.json'));
const lines=p=>file(p+'.jsonl').trim().split('\n').map(JSON.parse);
const index=arr=>{
 const map=new Map(arr.map(x=>[x.id,x]));
 assert.equal(arr.length,map.size);
 return map;
};
const meta=read(dir+'blind.meta'),repairMeta=read(prev+'repaired4.meta');
assert.equal(meta.sample,sha(file(dir+'cases.json')));
assert.equal(sha(file(dir+'review-rules.md')),'1466451bd73f3abe84e80101749e6985bb5e2c5408072e75dd0273e6194cd120');
for(const k of ['src','kb','model','router','vision','verify'])assert.equal(meta[k],repairMeta[k],k);
const cases=read(dir+'cases'),replies=index(lines(dir+'blind')),reviews=index(lines(dir+'blind.review'));
const past=['five120','five-next','five-third'].flatMap(x=>read('drafts/'+x+'/cases'));
assert.equal(past.length,360);
assert.equal(cases.length,120);
assert.equal(index(cases).size,120);
assert.equal(replies.size,120);
assert.equal(reviews.size,120);
const normalize=s=>s.normalize('NFKC').replace(/[\s\p{P}]/gu,'');
for(const field of ['q','group','sid','digest']){
 const values=a=>a.filter(x=>x[field]).map(x=>normalize(x[field]));
 const old=new Set(values(past)),now=values(cases);
 assert.equal(now.length,new Set(now).size);
 assert.ok(now.every(x=>!old.has(x)));
}
const targeted=index(lines(dir+'targeted')),votes=index(lines(dir+'targeted.vs-blind.paired')),last=index(lines(dir+'verifyfix'));
for(const label of ['targeted','verifyfix']){
 const m=read(dir+label+'.meta');
 for(const key of ['model','router','verify','vision','sample'])assert.equal(m[key],meta[key]);
 assert.equal(m.reusedVision,'blind');
}
assert.equal(targeted.size,40);
assert.equal(last.size,6);
assert.deepEqual(new Set(targeted.keys()),new Set(votes.keys()));
for(const [id,row] of [...targeted,...last]){
 assert.ok(replies.has(id)&&targeted.has(id)&&!row.errors.length);
 assert.deepEqual(row.visual,replies.get(id).visual);
}
for(const r of reviews.values())if(r.grade==='错误')assert.ok(targeted.has(r.id));
for(const v of votes.values())if(v.result!=='新版更好')assert.ok(last.has(v.id));
const picks=['新版更好','持平','原版更好'].map(k=>[...votes.values()].filter(x=>x.result===k).length);
assert.equal(picks.reduce((a,b)=>a+b),40);
console.log('targeted',picks,'final',last.size);
const grades=['通过','可改进','错误','待核实'],names={P:'采购入库',T:'追溯码',S:'库存成本'};
const rows=cases.map(c=>{
 const a=replies.get(c.id),r=reviews.get(c.id);
 assert.ok(a&&r&&a.cat===c.cat&&a.errors.length===0&&['reply','handoff'].includes(a.action));
 assert.ok(grades.includes(r.grade)&&r.model===meta.verify);
 if(c.img)assert.equal(sha(fs.readFileSync(dir+'approved/'+c.img+'.jpg')),c.digest);
 return {...c,a,r};
});
const stats=a=>({n:a.length,grades:grades.map(k=>a.filter(x=>x.r.grade===k).length),handoff:a.filter(x=>x.a.action==='handoff').length,
 model:a.filter(x=>x.a.vis||x.a.stages.length).length,vision:a.filter(x=>x.a.vis).length,history:a.filter(x=>x.history.length).length});
const groups=['P','T','all'].map(k=>[k,stats(rows.filter(x=>k==='all'||x.cat===k))]);
for(const [k,g] of groups){assert.equal(g.n,k==='all'?120:60);console.log(k,g)}
const before=new Map(['after','focused','finalcheck'].flatMap(l=>lines(prev+l)).map(x=>[x.id,x]));
const base=index(read(prev+'cases'));
const repaired=lines(prev+'repaired4').sort((a,b)=>a.id.localeCompare(b.id)).map(a=>{
 const first=before.get(a.id);
 assert.ok(!a.errors.length&&first);
 return {...base.get(a.id),a,first,changed:first.action!==a.action||first.reply!==a.reply};
});
assert.equal(index(repaired).size,23);
console.log('previous cases',repaired.length,'changed',repaired.filter(x=>x.changed).length);
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const action=x=>x.action==='handoff'?'转人工':'回复';
const choices=(id,label,values)=>'<select aria-label="'+label+'" id="'+id+'"><option value="">'+label+'</option>'+values.map(v=>'<option>'+esc(v)+'</option>').join('')+'</select>';
const notePath=dir+'notes.json',notes=fs.existsSync(notePath)?read(dir+'notes'):{};
for(const k of Object.keys(notes))assert.ok(replies.has(k));
function record(x) {
 const {id,q,history,a,r,first,changed}=x;
 const follow=r&&targeted.get(id),vote=r&&votes.get(id),final=r&&last.get(id);
 const grade=r?.grade||(changed?'答复有变化':'答复相同');
 return '<article data-follow="'+(vote?.result??'')+'" data-batch="'+(first?'第三批回归':'第四批盲测')+'" data-grade="'+grade+'" data-cat="'+names[x.cat]+'" data-mode="'+action(a)+'" data-note="'+(r&&notes[id]?'有复核备注':'')+'">'+
 '<div><b>'+id+'　'+names[x.cat]+'</b>　'+(first?'第三批回归':'第四批盲测')+' · '+action(a)+' · <strong class="'+(grade==='错误'?'bad':'')+'">'+grade+'</strong></div>'+
 (history.length?'<details><summary>同一会话前文</summary><p>'+history.map(esc).join('\n')+'</p></details>':'')+
 '<h3>'+esc(q)+'</h3>'+(a.visual?'<small>看图摘要　'+esc(a.visual.summary)+'</small>':'')+
 (first?'<div class="past">此前最后一次回放<p>'+esc(first.reply)+'</p></div><b>本轮修复后</b>':'')+
 '<p>'+esc(a.reply)+'</p>'+(r?'<small>云端质检　'+esc(r.rule)+'　'+esc(r.why)+'</small>':'')+
 (r&&notes[id]?'<aside>复核备注　'+esc(notes[id])+'</aside>':'')+
 (follow?'<aside class="fix"><b>定向复查 · '+esc(vote.result)+'</b><p>'+esc(follow.reply)+'</p><small>双版盲评　'+esc(vote.why)+'</small></aside>':'')+
 (final?'<aside class="fix"><b>末次回放 · 未评分</b><p>'+esc(final.reply)+'</p></aside>':'')+'</article>';
}
const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>采购入库和追溯码 · 第四批独立盲测</title><style>body{margin:2rem auto;max-width:1040px;padding:0 1rem;background:#f4f7fa;font:16px/1.6 system-ui;color:#163446}article,header,table{background:white;border-radius:14px;padding:20px;margin:14px 0}table{width:100%;text-align:center}header{position:sticky;top:0;background:#d8ebf1}select,input{padding:7px;margin:4px;border:1px solid #bccdd8;border-radius:6px}p{white-space:pre-wrap;overflow-wrap:anywhere}small,.past{color:#526577}strong{color:#006858}.bad{color:#be4028}.fix{background:#e2f7f4}aside{padding:10px;background:#ffefce;margin-top:10px}details{margin-top:8px}summary{cursor:pointer}@media(max-width:740px){header{position:static}table{font-size:13px;padding:4px}}</style>'+
 '<h1>采购入库与追溯码</h1><p>第四批独立盲测 · 两模块各 60 段。按冻结的 R01 至 R89 评审首个动作。转人工和关键追问也可通过。第三批 23 段用于修复回归，另列原答复对照。内部复核用，请勿转发或作为业务操作依据。</p>'+
 '<table><tr><th>模块</th><th>通过</th><th>可改进</th><th>错误</th><th>待核实</th><th>转人工</th></tr>'+groups.map(([k,g])=>'<tr><th>'+(names[k]??'合计')+'</th>'+[...g.grades,g.handoff].map(n=>'<td>'+n+'</td>').join('')+'</tr>').join('')+'</table><p>40 段定向复查 · 修复版更好 '+picks[0]+' 段，持平 '+picks[1]+' 段，原版更好 '+picks[2]+' 段。另有 6 段末次回放。均未计入盲测成绩。</p><header>'+
 choices('batch','全部批次',['第四批盲测','第三批回归'])+choices('cat','全部模块',Object.values(names))+choices('grade','全部结论',[...grades,'答复有变化','答复相同'])+choices('follow','定向复查结论',['新版更好','持平','原版更好'])+choices('mode','全部动作',['回复','转人工'])+choices('note','全部记录',['有复核备注'])+
 '<input id="key" placeholder="编号或关键词"><b id="total"></b></header>'+
 rows.map(record).join('')+repaired.map(record).join('')+
 '<script>const el=k=>document.getElementById(k);el("batch").value="第四批盲测";function update(){let n=0;for(const x of document.querySelectorAll("article")){x.hidden=Object.entries(x.dataset).some(([k,v])=>el(k).value&&el(k).value!==v)||!x.textContent.toLowerCase().includes(el("key").value.trim().toLowerCase());if(!x.hidden)n++}el("total").textContent=n+" 段"}document.addEventListener("input",update);update()</script></html>';
fs.writeFileSync(dir+'report.html',html);

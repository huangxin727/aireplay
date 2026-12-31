// Local-only sampling. Do not include target replies, future turns, media URLs or customer IDs in the evaluation set.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {sessionGroupKey,sanitizeCaseText} from '../src/learning/cases.ts';
import {redactSensitiveText} from '../src/learning/handoffLearner.ts';
import {stockSamples} from './stock-samples.mjs';
const fresh=process.argv.includes('--fresh');
const home=fresh?'drafts/five-next':'drafts/five120', hash=x=>createHash('sha256').update(x).digest('hex');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const norm=s=>s.normalize('NFKC').replace(/[\s\p{P}]/gu,'');
const clean=s=>redactSensitiveText(sanitizeCaseText(s)).trim();
const old=new Set(),seen=new Set(),keys=new Map(),groups=new Set(),past=new Set();
const {files}=stockSamples(id=>old.add(id));
if(fresh){
 const prior=read('drafts/five120/cases.json');
 if(prior.length!==120)throw Error('Prior sample missing');
 for(const c of prior){
   groups.add(c.group);seen.add(c.sid.slice(0,10));
   for(const s of [c.q,...c.history])past.add(norm(s));
 }
}
for(const dir of ['drafts','drafts/case-study','knowledge','knowledge/.reviewed-cases','knowledge/.console-rules','drafts/stock-vision','drafts/fresh60','drafts/batch60','drafts/agent60','drafts/p0-60','src/evaluation','tests']){
 if(!fs.existsSync(dir))continue;
 for(const f of fs.readdirSync(dir)){
  if(!(/^(batch|input|dev|test|hold|replayed)\.json$/.test(f)||(['drafts','drafts/case-study'].includes(dir)||dir.startsWith('knowledge'))&&/\.json$/.test(f)&&!/embeddings|manual-images|variant-cache/.test(f)||/^(replaySet|.*test)\.ts$/.test(f)))continue;
  const txt=fs.readFileSync(dir+'/'+f,'utf8').replace(/data:image\/[^"]+/g,'');
  for(const [s] of txt.matchAll(/\b[a-f0-9]{10,64}\b/g))seen.add(s.slice(0,10));
  for(const [,id] of txt.matchAll(/"(?:sessionId|sourceSessionId)"\s*:\s*"?(\d{8,})/g))old.add(id);
  for(const [,s] of txt.matchAll(/["']([^"'\\\n]{5,150})["']/gu))past.add(norm(s));
 }
}
for(const f of files)for(const m of Object.values(read('sessions_data/'+f.replace('message_','session_')))){
 const id=String(m.id),g=hash(sessionGroupKey(id,m)).slice(0,12);
 keys.set(id,g);if(old.has(id)||[g,hash(id),id].some(s=>seen.has(s.slice(0,10))))groups.add(g);
}
const categories={
 D:/待发药|已发药|发药|退药|药房|发不了药|发过药|药发不了|发药单/,
 B:/收费|退费|挂单|实收|收款|扣款|收不了费|退不了费|欠费|议价|收了费/,
 P:/入库|采购|发货单|送货单|进货单|药师帮订单|随货同行/,
 T:/追[溯朔索]码|溯源码|码上放心|追溯|药监码/,
 S:/库存|盘点|报损|库存量|可售|锁定库存|调拨|库存信息|效期|出库|药品档案/,
};
if(fresh)categories.D=/发药|退药|药房|发不了药|发过药|药发不了|药没发|药品出库|卖药.{0,10}出库|处方.{0,10}出库|收费.{0,8}出库|药品.{0,6}出不了库|药怎么出库|药已发|待发单|药师审核|取药|领药|调配人/;
const rank=fresh?['D','T','P','B','S']:['T','D','P','B','S'];
const blocked=/https?:|@|[<>]|患者姓名|联系电话|住址|电话|身份证|密码|微信|手机号码|验证码|远程|账号|病历|病情|诊断|诊所|门诊部|医院|卫生室|大夫|院长|经理|有限公司|[\d]{5}|[a-zA-Z0-9_-]{8,}|[\u4e00-\u9fa5]{2,3}(医生|主任)|群聊|病人叫|手机号|链接|收货人|[省市县镇村路街区]道|[省市县镇村]|\[已脱敏/;
const candidates=[];
for(const f of files)for(const [id,a] of Object.entries(read('sessions_data/'+f))){
 if(!Array.isArray(a)||!keys.has(id)||groups.has(keys.get(id)))continue;
 const turns=[];
 for(const m of a.sort((a,b)=>+a.time- +b.time)){
  if(+m.autoReply===1||![0,1].includes(+m.from))continue;
  const user=+m.from===1;
  if(turns.at(-1)?.user!==user||m.time-turns.at(-1).time>600000)turns.push({user,text:'',img:[],speakers:new Set()});
  const z=turns.at(-1);z.time=m.time;
  if(user)z.speakers.add(m.externalUserId||m.userId||m.userName);
  if(+m.mType===1&&typeof m.msg==='string')z.text+=(z.text?' ':'')+m.msg.trim();
  else if(+m.mType===2&&user){try{
   const u=new URL(JSON.parse(m.msg).url);
   if(u.protocol!=='https:'||!['ysf.nosdn.127.net','ysb08.qiyukf.net','ysb08.cdn.qiyukf.net'].includes(u.hostname)||u.port||u.username||u.password||/\.gif/i.test(u.pathname))throw Error();
   z.img.push(u.href);
  }catch{z.skip=true}}else z.skip=true;
 }
 const start=turns.findIndex(z=>z.user);
 for(let i=start;i>=0&&i<turns.length-1&&i<=start+(fresh?16:6);i+=2){
  const z=turns[i];if(!z.user||turns[i+1].user||z.skip||z.speakers.size!==1||z.img.length>1||blocked.test(z.text)||z.text.length>98)continue;
  const q=clean(z.text);if(norm(q).length<5||past.has(norm(q))||!/怎么|如何|不能|不行|为什么|吗|呢|不[了对一到出上能足]|没有|显示|咋|少了|错|失败|哪里|哪儿|在哪|[?？]|问题|没[了有扣扫]|想|需要|无法/.test(q))continue;
  const cat=rank.find(k=>categories[k].test(q));if(!cat)continue;
  let history=[];
  if(i>start){
   const h=turns.slice(i-2,i);
   if(!h[0].user||h[1].user||z.time-h[0].time>1200000||!h[0].speakers.has([...z.speakers][0])||
     h.some(y=>y.img.length||y.skip||!y.text||blocked.test(y.text)||y.text.length>96)||!categories[cat].test(h[0].text+h[1].text))continue;
   history=h.map(y=>clean(y.text));
  }
  const sid=hash(id).slice(0,12),group=keys.get(id),sort=hash((fresh?'five-next-sealed-v1':'five120-v1')+sid+'|'+i);
  candidates.push({sid,group,sort,q,history,cat,pic:z.img[0],file:f.slice(8,12),turn:i});
 }
}
const usedText=new Set(), usedG=new Set(),pool={};
for (const c of candidates.sort((a,b)=>(fresh?rank.indexOf(a.cat)-rank.indexOf(b.cat):0)||a.sort.localeCompare(b.sort))){
 if(usedText.has(norm(c.q))||usedG.has(c.group))continue;
 const stratum=c.cat+(c.pic?'i':c.history.length?'h':'t');
 usedG.add(c.group);usedText.add(norm(c.q));
 const arr=pool[stratum]??=[];arr.push(c);
}
console.log('pool',Object.fromEntries(Object.entries(pool).map(([k,v])=>[k,v.length])));
const selected={};const fetches=[];
for(const [s,arr]of Object.entries(pool))for(const [j,c]of arr.slice(0,fresh?(s.endsWith('i')?18:42):s.endsWith('i')?40:28).entries()){
 const {pic,sort,...data}=c,key=s+j;selected[key]=data;
 if(pic&&(!fresh||j<12))fetches.push([key,pic]);
}
fs.mkdirSync(home+'/local',{recursive:true});
fs.writeFileSync(home+'/pool.json',JSON.stringify(selected),{flag:'wx'});
if(process.argv.includes('--local-images')){
 const sharp=createRequire(new URL('../drafts/stock-vision/package.json',import.meta.url))('sharp');
 let next=0,success=0;
 await Promise.all(Array.from({length:5},async()=>{
 while(next<fetches.length){
 const [id,url]=fetches[next++];try{
 const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(9000)});
 if(!res.ok||!/^image\/(jpeg|png|webp)/.test(res.headers.get('content-type')||'')||Number(res.headers.get('content-length'))>5e6){await res.body?.cancel();continue}
 const buf=Buffer.from(await res.arrayBuffer());if(buf.length>5e6)continue;
 await sharp(buf,{limitInputPixels:24000000}).rotate().resize(1700,1500,{fit:'inside',withoutEnlargement:true}).jpeg({quality:93}).toFile(home+'/local/'+id+'.jpg');success++;
 }catch{}
 }
 }));
 console.log('local',success);
}


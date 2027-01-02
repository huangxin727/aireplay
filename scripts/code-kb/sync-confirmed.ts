// 仅同步与已确认规则逐项对齐的内容，不接收扫描器的候选或自动批准外部文件。
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { validateCodeFactCard, type CodeFactRecord } from '../../src/kb/codeFacts.js';
import { confirmedFive } from './confirmed-five.js';

const hashes: Record<string,string> = JSON.parse(fs.readFileSync(new URL('./confirmed-sources.json',import.meta.url),'utf8'));
const digest = (s:string) => createHash('sha256').update(s).digest('hex');

export function verifiedCards(repos:string) {
  const rules=fs.readFileSync(new URL('../../docs/光谱云诊客服业务规则.md',import.meta.url),'utf8');
  const ids=new Set<string>();
  return confirmedFive.map(({record,anchor})=>{
    const ref=record.sourceTrace!;
    const file=path.posix.basename(ref.repo)+'/'+ref.file;
    const body=fs.readFileSync(path.join(repos,file),'utf8').replaceAll('\r\n','\n');
    const line=body.split('\n').findIndex(row=>row.includes(anchor))+1;
    if (!line || hashes[file]!==digest(body)) throw Error('源码变化，请重新核对 '+record.id+' '+file);
    if (!rules.includes('### '+record.alignedRuleId+'　') || ids.has(record.id)) throw Error('规则缺失或编号重复 '+record.id);
    ids.add(record.id);
    const sourceTrace={...ref,line,...(ref.repo==='cms/web/cms-clinic-web'?{commit:'b3cb2ab83b'}:{})};
    const card=validateCodeFactCard({...record,sourceTrace},{requireApproved:true});
    if(!card.ok)throw Error(record.id+' '+card.reason);
    return card.record;
  });
}

// 幂等追加。人工修改过或撤销审核的同名卡必须先核对，不能静默覆盖。
export function mergeCards(existing:CodeFactRecord[], additions:CodeFactRecord[]) {
  const byId=new Map(existing.map(x=>[x.id.startsWith('code:')?x.id:'code:'+x.id,x]));
  if(byId.size!==existing.length)throw Error('现有知识存在重复编号');
  for(const item of additions){
    const old=byId.get(item.id);
    if(old&&!isDeepStrictEqual(old,JSON.parse(JSON.stringify(item))))throw Error('已有同名卡，请人工核对 '+item.id);
    if(!old)byId.set(item.id,item);
  }
  return [...byId.values()];
}

function main(){
  const {values}=parseArgs({options:{repos:{type:'string',default:'D:/cms-repos-readonly'},kb:{type:'string',default:'knowledge'},write:{type:'boolean'}}});
  const target=path.resolve(values.kb!,'.code-facts.approved.json');
  const raw=fs.existsSync(target)?fs.readFileSync(target,'utf8'):undefined;
  const root=raw===undefined?{facts:[]}:JSON.parse(raw.replace(/^\uFEFF/,''));
  const old=Array.isArray(root)?root:root.facts;
  if(!Array.isArray(old))throw Error('知识文件结构异常');
  const additions=verifiedCards(values.repos!);
  const facts=mergeCards(old,additions);
  console.log({verified:additions.length,existing:old.length,added:facts.length-old.length,total:facts.length});
  if(!values.write||facts.length===old.length)return;
  const payload=Array.isArray(root)?facts:{...root,facts,updatedAt:new Date().toISOString()};
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const tmp=target+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(payload,null,2)+'\n',{flag:'wx'});
  try {
    if(raw!==undefined){
      if(fs.readFileSync(target,'utf8')!==raw) throw Error('知识文件已变更，请重新检查');
      const backups=path.resolve('drafts/code-facts/backups');
      fs.mkdirSync(backups,{recursive:true});
      const backup=path.join(backups,digest(raw)+'.json');
      if(!fs.existsSync(backup))fs.writeFileSync(backup,raw,{flag:'wx'});
    }else if(fs.existsSync(target))throw Error('目标文件已创建，请重新检查');
    fs.renameSync(tmp,target);
  } finally {if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main();

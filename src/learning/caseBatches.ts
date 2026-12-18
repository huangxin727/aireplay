import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const statusDir=(dir:string)=>path.join(dir,'.batches');
type Entry={id:string;hash:string};

export async function publishBatch(dir:string,pending:Map<string,string>){
  if(!pending.size)return;
  const batch=randomUUID();
  const records=[...pending].map(([file,json])=>({id:path.basename(file,'.json'),hash:digest(json)}));
  await fs.mkdir(statusDir(dir),{recursive:true});
  const created:string[]=[];
  try{
    for(const [file,json] of pending){
      await fs.writeFile(file,json,{flag:'wx'});
      created.push(file);
    }
    await fs.writeFile(path.join(statusDir(dir),batch+'.json'),JSON.stringify({batch,createdAt:Date.now(),records}),{flag:'wx'});
    return batch;
  }catch(error){
    for(const file of created)await fs.unlink(file);
    throw error;
  }
}

// 停用标记与原始批次分开保存，保留原文以供核对和恢复。
export async function toggleBatch(dir:string,batch:string,disable:boolean){
  if(!/^[a-f0-9-]{36}$/.test(batch))throw Error('无效批次');
  const root=statusDir(dir);
  const manifest=JSON.parse(await fs.readFile(path.join(root,batch+'.json'),'utf8'));
  const records:Entry[]=manifest.records;
  if(!Array.isArray(records)||!records.length||manifest.batch!==batch)throw Error('批次不完整');
  for(const row of records){
    if(!/^[a-f0-9]{16}$/.test(row.id)||digest(await fs.readFile(path.join(dir,row.id+'.json'),'utf8'))!==row.hash)
      throw Error('案例内容与原始批次不符，已中止');
  }
  const file=path.join(root,batch+'.disabled');
  if(disable)await fs.writeFile(file,'',{flag:'wx'});
  else await fs.unlink(file);
  await fs.appendFile(path.join(root,'events.jsonl'),JSON.stringify({batch,disable,time:Date.now()})+'\n');
}

export async function disabledCases(dir:string){
  const root=statusDir(dir),ids=new Set<string>();
  const names=await fs.readdir(root).catch(e=>{if(e.code==='ENOENT')return [];throw e});
  for(const name of names.filter(n=>/^[a-f0-9-]{36}\.disabled$/.test(n))){
    const manifest=JSON.parse(await fs.readFile(path.join(root,name.replace('.disabled','.json')),'utf8'));
    for(const row of manifest.records)ids.add(row.id);
  }
  return ids;
}

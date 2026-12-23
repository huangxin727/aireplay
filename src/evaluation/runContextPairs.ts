import 'dotenv/config';
import fs from 'node:fs/promises';
import {loadConfig} from '../config/env.js';
import {compareContext,contextPairs} from './contextPairs.js';
import {atomicWrite} from '../learning/queue.js';

async function main(){
  if(process.argv.length!==3||process.argv[2]!=='--run'){
    console.log('仅预览虚构场景，未发起模型调用。',contextPairs.map(p=>p.name));
    return;
  }
  const {ai}=loadConfig();
  if(!ai.apiKey||!ai.model||!ai.baseUrl.startsWith('https://')||contextPairs.length!==4)
    throw Error('需要已配置的 HTTPS 模型接口和 4 个固定样本');
  let attempts=0;
  const endpoint=ai.baseUrl.replace(/\/+$/,'')+'/chat/completions';
  const report=await compareContext(ai.model,async messages=>{
    if(++attempts>8)throw Error('超出调用上限');
    const response=await fetch(endpoint,{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(30_000),
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+ai.apiKey},
      body:JSON.stringify({model:ai.model,messages,temperature:0,max_tokens:320,
        ...(/^(?:qwen[34]|deepseek-v4)/i.test(ai.model)?{enable_thinking:false}:{})})
    });
    if(!response.ok)throw {status:response.status};
    const res=await response.json();
    return res.choices[0]?.message.content??'';
  });
  await fs.mkdir('drafts',{recursive:true});
  await atomicWrite('drafts/context-pairs.json',JSON.stringify(report,null,2));
  console.log({attempts,paired:report.paired,single:report.single,context:report.context});
  if(report.paired!==4)process.exitCode=1;
}
main().catch(()=>{console.error('对照评测未完成，请检查模型配置及本机目录');process.exitCode=1});

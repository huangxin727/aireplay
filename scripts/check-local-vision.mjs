import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { OpenAiVisionAnalyzer } from '../dist/ai/vision.js';
import { interpretScreenshot } from '../dist/ai/screenshot.js';
import { planWorkflow } from '../dist/domain/workflows.js';
import { createServer } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

const portServer=createServer();
await new Promise(resolve=>portServer.listen(0,'127.0.0.1',resolve));
const port=portServer.address().port;
await new Promise(resolve=>portServer.close(resolve));
const address='127.0.0.1:'+port;
const baseUrl='http://'+address;
const model='qwen2.5vl:7b';
const browser=await chromium.launch({channel:'msedge',headless:true});
let bytes;
try {
  const page=await browser.newPage({viewport:{width:850,height:460}});
  await page.setContent('<style>body{font:22px Microsoft YaHei;margin:0;background:#eef3f7;color:#203048}header{padding:16px;background:#183954;color:white}main{background:white;margin:24px;padding:20px}aside{border:2px solid #e55440;padding:16px;background:#fff7f3;color:#b12d1f}</style><header>光谱云诊　　库存　 /　 库存信息</header><main><h2>医保对码</h2><p>药品规格　　请选择对应规格</p><aside>不合规提醒<br>请核对药品规格及生产厂家</aside></main>');
  bytes=await page.screenshot({type:'jpeg',quality:82});
} finally { await browser.close(); }
const exe=process.env.OLLAMA_EXE || (existsSync('D:/Ollama/ollama.exe')?'D:/Ollama/ollama.exe':join(process.env.LOCALAPPDATA,'Programs','Ollama','ollama.exe'));
const child=spawn(exe,['serve'],{
 windowsHide:true,stdio:'ignore',env:{...process.env,OLLAMA_HOST:address,OLLAMA_NO_CLOUD:'1',OLLAMA_KEEP_ALIVE:'0s',
 OLLAMA_MODELS:process.env.OLLAMA_MODELS||'D:/ollama-models'}});
try {
  let ready=false;
  for(let i=0;i<50;i++) {
    await wait(200);
    if(child.exitCode!==null)throw Error('本地服务未启动');
    const res=await fetch(baseUrl+'/api/tags').catch(()=>null);
    if(res?.ok){ready=(await res.json()).models.some(m=>m.name===model);break;}
  }
  if(!ready)throw Error('未找到本地视觉模型');
  const start=Date.now();
  const analyzer=new OpenAiVisionAnalyzer({enabled:true,baseUrl:baseUrl+'/v1',model,timeoutMs:45000,apiKey:'ollama'});
  const v=await analyzer.analyze({images:['data:image/jpeg;base64,'+bytes.toString('base64')]});
  const plan=interpretScreenshot('',v,1);
  const routes=planWorkflow(plan.routingText).rules.map(r=>r.id);
  console.log({elapsedMs:Date.now()-start,vision:v,routes});
  if(plan.question || !routes.includes('医保对码提醒') || !v.errorText.includes('不合规')) process.exitCode=1;
} finally {
  if(child.exitCode===null)child.kill();
}

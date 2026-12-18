import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {setTimeout as pause} from 'node:timers/promises';
import Fastify from 'fastify';
import { loadConfig } from '../config/env.js';
import {initializePlaybooks} from '../domain/sopPlaybooks.js';
import { loadKnowledgeDirectory } from '../kb/loader.js';
import { KnowledgeBaseRetriever } from '../kb/retriever.js';
import { InMemorySessionStore } from '../store/memoryStore.js';
import { RpaRuntimeController } from './runtimeState.js';
import { qualityRoutes } from './quality.js';

const config=loadConfig();
// 独立测试不唤醒七鱼坐席使用的模型端口，也不把上传的图片发往云端。
const port=createServer();
await new Promise<void>((resolve,reject)=>port.once('error',reject).listen(0,'127.0.0.1',resolve));
const addr=port.address();
if(!addr||typeof addr==='string')throw Error('未分配本机端口');
const host='127.0.0.1:'+addr.port;
await new Promise<void>(resolve=>port.close(()=>resolve()));
const local='http://'+host;
const model=spawn(process.env.OLLAMA_EXE||'D:/Ollama/ollama.exe',['serve'],{
  windowsHide:true,stdio:'ignore',env:{...process.env,OLLAMA_HOST:host,OLLAMA_NO_CLOUD:'1',OLLAMA_KEEP_ALIVE:'2m',
    OLLAMA_MODELS:process.env.OLLAMA_MODELS||'D:/ollama-models'}});
process.once('exit',()=>{if(model.exitCode===null)model.kill()});
model.once('error',()=>console.warn('未能启动本地模型，请检查 OLLAMA_EXE'));
for(let i=0;i<40 && model.exitCode===null;i++){
  await pause(200);
  if((await fetch(local+'/api/tags').catch(()=>null))?.ok)break;
}
config.ai.baseUrl=config.vision.baseUrl=local+'/v1';
config.ai.apiKey=config.vision.apiKey='ollama';
config.kb.embeddingBaseUrl=local;
await initializePlaybooks(config.kb.dir);
const kb=new KnowledgeBaseRetriever(await loadKnowledgeDirectory(config.kb.dir));
const runtime=new RpaRuntimeController(config,new InMemorySessionStore(),kb);
const app=Fastify();
app.register(qualityRoutes,{runtime,localScreens:process.env.SCREEN_GUIDE!=='0'});
app.get('/',async(_,reply)=>reply.redirect('/quality'));
const url=await app.listen({port:Number(process.env.LAB_PORT||3011),host:'127.0.0.1'});
console.log('质量与学习（不连接七鱼） '+url+'/quality');
void runtime.warmUpVectorIndex(kb);
for(const sig of ['SIGTERM','SIGINT'] as const)process.once(sig,async()=>{
  await app.close();
  model.kill();
});

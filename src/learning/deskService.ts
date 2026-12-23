import {fork,type ChildProcess} from 'node:child_process';

// 审核台只监听本机，独立进程提取历史数据，不阻塞七鱼消息处理。
export function caseDeskService(kbDir:string,port=Number(process.env.CASE_DESK_PORT||3015),dailyOnly=false){
 const origin='http://127.0.0.1:'+port;
 const url=origin+'/quality/cases';
 let owned:ChildProcess|undefined,opening:Promise<string>|undefined,closed=false;
 async function ready(){
  const res=await fetch(origin+'/version',{redirect:'error',signal:AbortSignal.timeout(2000)}).catch(()=>undefined);
  if(!res)return false;
  const v=await res.json().catch(()=>null);
  if(!res.ok||!Number.isFinite(v?.generated)||typeof v?.warning!=='string'||typeof v?.working!=='string')
   throw Error('审核台端口已被其他服务占用');
  return true;
 }
 async function open(){
  if(!Number.isInteger(port)||port<1||port>65535)throw Error('CASE_DESK_PORT 无效');
  if(await ready())return url;
  if(closed||owned)throw Error('审核台暂时无响应');
  const source=import.meta.url.endsWith('.ts');
  const child=fork(new URL(source?'./startDesk.ts':'./startDesk.js',import.meta.url),dailyOnly?['--daily-only']:[],{
   execArgv:source?['--import','tsx']:[],env:{...process.env,KB_DIR:kbDir,CASE_DESK_PORT:String(port)}
  });
  owned=child;
  child.once('exit',()=>{if(owned===child)owned=undefined});
  await new Promise<void>((resolve,reject)=>{
   const timer=setTimeout(()=>{child.kill();reject(Error('审核台启动超时'))},90000);
   child.once('message',msg=>{
    clearTimeout(timer);
    if(msg==='ready')resolve();else reject(Error('审核台启动异常'));
   });
   child.once('error',err=>{clearTimeout(timer);if(owned===child)owned=undefined;reject(err)});
   child.once('exit',()=>{clearTimeout(timer);reject(Error('审核台启动失败，请检查端口、历史导出和知识库'))});
  });
  return url;
 }
 return {
  ensure(){return opening??=open().finally(()=>{opening=undefined})},
  close(){closed=true;owned?.kill()}
 };
}

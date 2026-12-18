import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import type {ManualSection} from './manual.js';

export const digest=(v:string|Buffer)=>createHash('sha256').update(v).digest('hex');
import {anchors} from './screenAnchors.js';
export {anchors};
export type Mark={label:string;area:string};
export type RecordImage={id:string;hash:string;section:number;step:number;image:number;marks:Mark[]};
export function imageKey(s:ManualSection,i:number,j:number,hash:string){
 return digest(JSON.stringify([s.module,s.title,s.steps[i].text,i,j,hash]));
}
export function labels(lines:{t:string;x:number;y:number}[],layout=''){
 const result:Mark[]=[];
 if(layout==='modal')result.push({label:'弹窗布局',area:'居中'});
 if(layout==='drawer')result.push({label:'侧栏布局',area:'右侧'});
 for(const line of lines){
   const t=line.t.replace(/[，。．·\s]/g,'');
   for(const label of anchors){
     if(label.endsWith("布局")||!t.includes(label)||result.some(m=>m.label===label))continue;
     result.push({label,area:['上','中','下'][Math.min(2,Math.floor(line.y*3))]+['左','中','右'][Math.min(2,Math.floor(line.x*3))]});
   }
 }
 return result;
}

// 原始 OCR 文本仅在进程内短暂存在，只返回白名单中的界面词。
export function readMarks(files:string[],base64?:string):Promise<Mark[][]>{
 return new Promise((resolve,reject)=>{
   const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File','scripts/manual-ocr.ps1',...(base64?['stdin']:files)],{windowsHide:true,timeout:base64?15000:120000});
   const chunks:Buffer[]=[];
   child.stdout.on('data',d=>chunks.push(d));
   child.stderr.resume();
   child.on('error',reject);
   child.stdin.on('error',()=>{});
   child.stdin.end(base64?base64+'\n':'');
   child.on('close',code=>{
     try{
       if(code!==0)throw Error('本地中文识别失败，请核对图片尺寸或 Windows OCR 组件');
       const output=Buffer.concat(chunks).toString('utf8').trim().split(/\r?\n/).map(line=>{const data=JSON.parse(line);return labels(data.lines,data.layout)});
       if(output.length!==(base64?1:files.length))throw Error('识别结果与图片数量不一致');
       resolve(output);
     }catch{reject(Error('本地中文识别失败，请核对图片或 Windows OCR 组件'))}
   });
 });
}

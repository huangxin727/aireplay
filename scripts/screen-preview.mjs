import {build} from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import {loadConfig} from '../dist/config/env.js';
import {loadKnowledgeDirectory} from '../dist/kb/loader.js';
import {KnowledgeBaseRetriever} from '../dist/kb/retriever.js';
import {loadScreenIndex} from '../dist/rpa/screenRoutes.js';
import {guide} from '../dist/kb/screenGuide.js';
import {readMarks} from '../dist/kb/manualOcr.js';

const cfg=loadConfig();
const kb=new KnowledgeBaseRetriever(await loadKnowledgeDirectory(cfg.kb.dir));
const {screens,version}=await loadScreenIndex({getKbRetriever:()=>kb,getSettings:()=>cfg});
const [file,question='']=process.argv.slice(2);
const result=file?guide(screens,await readMarks([path.resolve(file)]),question):null;
const preview=screens.map(s=>{
 const chapter=kb.manual.find(c=>c.id===s.section);
 const img=chapter.steps[s.step].images[s.image];
 const observation=guide(screens,[s.marks],'请帮我核对当前步骤');
 const choices=(observation.options??[]).map(o=>({label:o.label,...guide(screens,[s.marks],o.question)}));
 return {...s,choices,path:path.relative('drafts',img).split(path.sep).join('/'),observation};
});
const payload=JSON.stringify({preview,version,result}).replaceAll('<','\\u003c');
const template=await fs.readFile('src/rpa/standalone-screens.html','utf8');
const bundle=await build({entryPoints:['src/kb/screenTurn.ts'],bundle:true,write:false,format:'iife',globalName:'dialogue',minify:true});
await fs.writeFile('drafts/截图定位演示.html',template.replace('__TURN__',()=>bundle.outputFiles[0].text).replace('__DATA__',()=>payload));
console.log('本地图文演示已更新，手册截图',preview.length);
if(result)console.log(result.kind,result.title||'',result.task||'',result.message);

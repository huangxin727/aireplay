import {loadKnowledgeDirectory} from '../kb/loader.js';
import {manualChapters,manualFile} from '../kb/manual.js';
import {digest,imageKey,readMarks,type RecordImage} from '../kb/manualOcr.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {loadConfig} from '../config/env.js';
const dir=loadConfig().kb.dir;
const version=digest(await fs.readFile(path.join(dir,manualFile)));
const chapters=manualChapters(await loadKnowledgeDirectory(dir));
const rows:RecordImage[]=[];
const files:string[]=[];
for(const s of chapters)for(const [step,group] of s.steps.entries())for(const [image,file] of group.images.entries()){
 const hash=digest(await fs.readFile(file));
 rows.push({id:imageKey(s,step,image,hash),hash,section:s.id,step,image,marks:[]});
 files.push(file);
}
if(!files.length)throw Error('手册没有图文组');
for(let i=0;i<files.length;i+=20){
 const groups=await readMarks(files.slice(i,i+20));
 groups.forEach((marks,j)=>rows[i+j].marks=marks);
 console.log(i+groups.length,'/',files.length);
}
await fs.mkdir('drafts',{recursive:true});
await fs.writeFile('drafts/manual-index.tmp',JSON.stringify({version,rows},null,2));
await fs.rename('drafts/manual-index.tmp','drafts/manual-index.json');
console.log('含白名单界面词',rows.filter(x=>x.marks.length).length);

import 'dotenv/config';
import {loadKnowledgeDirectory} from '../kb/loader.js';
import {extract} from './queue.js';
import {studyIndex} from './study.js';
const dir=process.env.KB_DIR||'knowledge';
const data=await extract(dir);
const index=studyIndex(await loadKnowledgeDirectory(dir),'drafts');
for(const c of data.cases.filter(c=>!c.unconfirmed&&!c.images)){
 try{const r=await index.run(c);console.log(c.id,r.verdict,!!r.steps)}
 catch(e){console.error(c.id,(e as Error).name);process.exitCode=1}
}

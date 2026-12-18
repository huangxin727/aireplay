import 'dotenv/config';
import {impact} from './impact.js';
import {extract} from './queue.js';
const kbDir=process.env.KB_DIR||'knowledge';
const queue=await extract(kbDir);
const {history,self,failed,beforePass,afterPass}=await impact(kbDir,'drafts',queue.cases,process.argv.includes('--preview'));
console.log({history,self,failed,beforePass,afterPass});

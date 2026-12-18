import 'dotenv/config';
import path from 'node:path';
import {toggleBatch} from './caseBatches.js';

const [, ,action,batch]=process.argv;
if(!batch||!['disable','restore'].includes(action))throw Error('请使用 npm run cases:batch -- disable 或 restore 并附加批次编号');
await toggleBatch(path.resolve(process.env.KB_DIR||'knowledge','.reviewed-cases'),batch,action==='disable');
console.log('批次状态已更新，请重载目标进程知识库。');

import 'dotenv/config';
import {createDesk} from './desk.js';
if(process.send)process.once('disconnect',()=>process.exit(0));
const dailyOnly=process.argv.includes('--daily-only');
const app=await createDesk(process.env.KB_DIR||'knowledge','drafts','sessions_data',!dailyOnly,dailyOnly);
const url=await app.listen({host:'127.0.0.1',port:Number(process.env.CASE_DESK_PORT||3015)});
console.log('案例学习与审核 '+url+'/quality/cases');
process.send?.('ready');

import 'dotenv/config';
import {extract} from './queue.js';
await extract(process.env.KB_DIR||'knowledge');

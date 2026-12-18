import type {FastifyInstance} from 'fastify';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {ManualSection} from './manual.js';

export function manualRoutes(app:FastifyInstance,sections:()=>ManualSection[]){
  app.get<{Params:{section:string;step:string;image:string}}>('/quality/manual/:section/:step/:image',async(req,reply)=>{
    if(req.headers['sec-fetch-site']&& !['same-origin','none'].includes(String(req.headers['sec-fetch-site'])))return reply.code(403).send();
    const {section,step,image}=req.params;
    if(![section,step,image].every(n=>/^\d{1,4}$/.test(n)))return reply.code(404).send();
    const file=sections().find(s=>s.id===Number(section))?.steps[Number(step)]?.images[Number(image)];
    if(!file)return reply.code(404).send();
    const relative=path.relative(path.resolve('.kb-images'),file).split(path.sep).join('/');
    if(!/^[a-f0-9]{10}\/img_\d+\.(png|jpe?g)$/i.test(relative))return reply.code(404).send();
    const bytes=await fs.readFile(file).catch(()=>undefined);
    if(!bytes)return reply.code(404).send();
    return reply.header('Cross-Origin-Resource-Policy','same-origin').header('X-Content-Type-Options','nosniff')
      .type(file.endsWith('.png')?'image/png':'image/jpeg').send(bytes);
  });
}

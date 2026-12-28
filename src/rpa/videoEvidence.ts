import {execFile} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const VIDEO_MAX_BYTES = 24 * 1024 * 1024;
export type VideoEvidence = {frames: string[]; audio?: Buffer; partial?: boolean};

/** 一次只解码一个视频，避免大录屏抢占工作台 CPU。输入仅允许已下载的本地媒体文件。 */
export class VideoExtractor {
  private tail: Promise<unknown> = Promise.resolve();

  async extract(bytes: Buffer, frames: number, sound: boolean, valid = () => true): Promise<VideoEvidence> {
    if (!bytes.length || bytes.length > VIDEO_MAX_BYTES || (!sound && !frames)) return {frames:[]};
    const task = this.tail.then(async () => {
      if (!valid()) return {frames:[]};
      const dir = await mkdtemp(join(tmpdir(),'qiyu-media-'));
      try {
        const file = join(dir,'clip');
        await writeFile(file,bytes,{mode:0o600});
        const deadline = Date.now()+10_000;
        const run = (seek: number, args: string[], probe = false) => new Promise<Buffer>((resolve)=>{
          if (Date.now()>=deadline || !valid()) return resolve(Buffer.alloc(0));
          const options = ['-nostdin','-hide_banner','-loglevel',probe?'info':'error',
            '-threads','1','-filter_threads','1','-max_alloc','67108864',
            '-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,avi,flv,asf',
            ...(seek ? ['-ss',String(seek)] : []),'-i',file,...args];
          execFile(process.env.FFMPEG_PATH || 'ffmpeg',options,{
            encoding:'buffer',windowsHide:true,timeout:Math.min(4000,deadline-Date.now()),
            killSignal:'SIGKILL',maxBuffer:3*1024*1024,
          },(err,out,log)=>resolve(probe ? log : err ? Buffer.alloc(0) : out));
        });
        // 只探测一次。按时间定位，避免逐帧遍历视频。
        const metadata = (await run(0,[],true)).toString('utf8');
        const match = metadata.match(/Duration: (\d+):(\d+):([\d.]+)/);
        const seconds = match ? +match[1]*3600 + +match[2]*60 + +match[3] : 0;
        const result: VideoEvidence = {frames:[]};
        if (!/Video:/.test(metadata)) return result;
        const offsets = seconds<=1 ? [0] : frames>=2 ? [0.3,0.9] : [0.85];
        for (const fraction of offsets.slice(-Math.min(2,frames))) {
          if (!frames) break;
          const jpeg = await run(Math.min(fraction*seconds,Math.max(0,seconds-0.2)),[
            '-an','-sn','-dn','-frames:v','1','-vf',"scale='min(1440,iw)':'min(1440,ih)':force_original_aspect_ratio=decrease",
            '-threads','1','-q:v','3','-c:v','mjpeg','-f','image2pipe','pipe:1']);
          if (jpeg[0]===255 && jpeg[1]===216) {
            const frame='data:image/jpeg;base64,'+jpeg.toString('base64');
            if(!result.frames.includes(frame)) result.frames.push(frame);
          }
        }
        if (sound && /Audio:/.test(metadata)) {
          const pcm=await run(0,['-vn','-sn','-dn','-t','60','-ac','1','-ar','16000','-f','s16le','pipe:1']);
          // 不把静音轨交给转写模型。构造长度明确的单声道 WAV。
          if (pcm.length>=3200 && pcm.some((_,i)=>i%2===0 && i+1<pcm.length && Math.abs(pcm.readInt16LE(i))>150)) {
            const header=Buffer.alloc(44);
            header.write('RIFF'); header.writeUInt32LE(36+pcm.length,4); header.write('WAVEfmt ',8);
            header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(1,22);
            header.writeUInt32LE(16000,24); header.writeUInt32LE(32000,28);
            header.writeUInt16LE(2,32); header.writeUInt16LE(16,34);
            header.write('data',36); header.writeUInt32LE(pcm.length,40);
            result.audio=Buffer.concat([header,pcm]);
            result.partial=!seconds || seconds>60;
          }
        }
        return result;
      } finally {
        await rm(dir,{recursive:true,force:true,maxRetries:2});
      }
    });
    this.tail = task.catch(()=>undefined);
    return task;
  }
}

/** 仅处理消息附件。远端只取同源或七鱼的 HTTPS 文件，不跟随跳转，不加载外部网页。 */
export async function readVideo(frame: import('playwright').Frame, url: string): Promise<Buffer | undefined> {
  if (/^data:video\//i.test(url)) {
    if (url.length > VIDEO_MAX_BYTES * 4/3 + 128 || !/^data:video\/[\w.+-]+;base64,/i.test(url)) return;
    return Buffer.from(url.slice(url.indexOf(',')+1),'base64');
  }
  if (url.startsWith('blob:')) {
    const data = await frame.evaluate(async ({url,max})=>{
      const response=await fetch(url,{signal:AbortSignal.timeout(8000)});
      const blob=await response.blob();
      if (!blob.size || blob.size>max) return '';
      return new Promise<string>((resolve)=>{
        const reader=new FileReader();
        reader.onerror=()=>resolve('');
        reader.onload=()=>resolve(String(reader.result).split(',')[1]||'');
        reader.readAsDataURL(blob);
      });
    },{url,max:VIDEO_MAX_BYTES});
    return data ? Buffer.from(data,'base64') : undefined;
  }
  const remote=new URL(url);
  if (remote.protocol!=='https:' || remote.username || remote.password || remote.port) return;
  if (!/(^|\.)(qiyukf\.net|qiyukf\.com|nosdn\.127\.net|nos\.netease\.com)$/i.test(remote.hostname)
    && remote.origin!==new URL(frame.url()).origin) return;
  const cookies=await frame.page().context().cookies([remote.href]);
  const response=await fetch(remote,{signal:AbortSignal.timeout(10000),redirect:'error',
    headers:{cookie:cookies.map(c=>c.name+'='+c.value).join('; ')}});
  if(!response.ok || !response.body || Number(response.headers.get('content-length'))>VIDEO_MAX_BYTES) {
    await response.body?.cancel();
    return;
  }
  const pieces:Buffer[]=[];
  let size=0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size+=chunk.length;
    if(size>VIDEO_MAX_BYTES)return;
    pieces.push(Buffer.from(chunk));
  }
  if(size)return Buffer.concat(pieces,size);
}

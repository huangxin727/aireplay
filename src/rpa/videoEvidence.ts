import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const VIDEO_MAX_BYTES = 24 * 1024 * 1024;
export const DEFAULT_SCENE_THRESHOLD = 0.18;
export const MAX_KEYFRAMES = 3;
export const DEFAULT_DEDUP_SIZE_DIFF_RATIO = 0.03;

export type VideoEvidence = {frames: string[]; audio?: Buffer; partial?: boolean};

export interface VideoExtractOptions {
  /** 是否启用基于 ffmpeg 场景变化滤镜的智能关键帧提取，默认 true */
  enableSceneExtract?: boolean;
  /** 场景变化阈值，范围 [0.05, 0.9]，默认 0.18 */
  sceneThreshold?: number;
}

export interface FrameSignature {
  size: number;
  sha256: string;
  sampleHash: string;
  samples: Uint8Array;
}

export interface DeduplicateFramesOptions {
  /** 允许的最大输出帧数（可选） */
  maxFrames?: number;
  /** 判定相邻帧尺寸相近的最大相对差异比例，默认 0.03 (3%) */
  minSizeDiffRatio?: number;
  /** 判定相邻帧内容相近的最小采样字节一致率，默认 0.9 */
  minSampleSimilarity?: number;
}

function toFrameBuffer(frame: Buffer | string): Buffer {
  if (Buffer.isBuffer(frame)) return frame;
  const trimmed = frame.trim();
  const dataUriMatch = trimmed.match(/^data:image\/[\w.+-]+;base64,([\s\S]+)$/i);
  if (dataUriMatch) return Buffer.from(dataUriMatch[1], 'base64');
  return Buffer.from(trimmed, 'utf8');
}

function isValidJpeg(buf: Buffer): boolean {
  return buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8;
}

/** 计算单帧的字节尺寸、全量 SHA-256 与均匀采样指纹，用于无依赖快速去重。 */
export function computeFrameSignature(frame: Buffer | string): FrameSignature {
  const buf = toFrameBuffer(frame);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const sampleCount = Math.min(64, buf.length);
  const samples = new Uint8Array(sampleCount);
  if (sampleCount > 0) {
    // 跳过极短头部元数据差异时优先覆盖全帧主体区域
    const start = buf.length > 128 ? Math.floor(buf.length * 0.08) : 0;
    const end = buf.length > 128 ? Math.floor(buf.length * 0.96) : buf.length;
    const span = Math.max(1, end - start);
    for (let i = 0; i < sampleCount; i++) {
      const offset = start + Math.min(span - 1, Math.floor((i * span) / sampleCount));
      samples[i] = buf[offset];
    }
  }
  const sampleHash = createHash('sha256').update(samples).digest('hex').slice(0, 16);
  return {size: buf.length, sha256, sampleHash, samples};
}

function computeSampleSimilarity(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return a.length === b.length ? 1 : 0;
  let same = 0;
  for (let i = 0; i < len; i++) {
    if (a[i] === b[i]) same++;
  }
  return same / len;
}

/**
 * 判断两帧是否高度相似/重复：
 * 1. 全量 SHA-256 一致直接判重；
 * 2. 否则要求字节尺寸差异不超过阈值且均匀采样指纹/字节一致率达到门槛，避免不同画面误删。
 */
export function areFramesSimilar(
  prev: Buffer | string,
  next: Buffer | string,
  options?: Pick<DeduplicateFramesOptions, 'minSizeDiffRatio' | 'minSampleSimilarity'>,
): boolean {
  const sigA = computeFrameSignature(prev);
  const sigB = computeFrameSignature(next);
  if (sigA.sha256 === sigB.sha256) return true;
  const maxSize = Math.max(sigA.size, sigB.size);
  if (maxSize === 0) return true;
  const sizeDiffRatio = Math.abs(sigA.size - sigB.size) / maxSize;
  const maxAllowedDiff = options?.minSizeDiffRatio ?? DEFAULT_DEDUP_SIZE_DIFF_RATIO;
  if (sizeDiffRatio > maxAllowedDiff) return false;
  if (sigA.sampleHash === sigB.sampleHash) return true;
  const minSimilarity = options?.minSampleSimilarity ?? 0.9;
  return computeSampleSimilarity(sigA.samples, sigB.samples) >= minSimilarity;
}

/**
 * 相邻重复帧去重纯函数：
 * 保留首帧，过滤与前一保留帧内容哈希一致或（尺寸差异极小且采样高度相似）的冗余帧，
 * 避免录屏静止画面重复消耗视觉 Token。
 */
export function deduplicateAdjacentFrames<T extends Buffer | string>(
  frames: readonly T[],
  options?: DeduplicateFramesOptions,
): T[] {
  const kept: T[] = [];
  for (const frame of frames) {
    if (!kept.length || !areFramesSimilar(kept[kept.length - 1], frame, options)) {
      kept.push(frame);
    }
  }
  const maxFrames = options?.maxFrames;
  if (typeof maxFrames === 'number' && maxFrames >= 0 && kept.length > maxFrames) {
    if (maxFrames === 0) return [];
    if (maxFrames === 1) return [kept[0]];
    if (maxFrames === 2) return [kept[0], kept[kept.length - 1]];
    const middleIndex = Math.floor(kept.length / 2);
    return [kept[0], kept[middleIndex], kept[kept.length - 1]];
  }
  return kept;
}

/** 构造 ffmpeg 场景变化抽帧滤镜字符串（含缩放上限，限制分辨率与内存占用）。 */
export function buildSceneExtractFilter(threshold = DEFAULT_SCENE_THRESHOLD): string {
  const safeThreshold = Number.isFinite(threshold)
    ? Math.max(0.05, Math.min(0.9, threshold))
    : DEFAULT_SCENE_THRESHOLD;
  return `select='gt(scene,${safeThreshold})',scale='min(1440,iw)':'min(1440,ih)':force_original_aspect_ratio=decrease`;
}

function selectRepresentativeKeyFrames(
  firstFrame: Buffer | undefined,
  sceneFrames: readonly Buffer[],
  tailFrame: Buffer | undefined,
  maxFrames: number,
): Buffer[] {
  const target = Math.min(MAX_KEYFRAMES, Math.max(0, maxFrames));
  if (target === 0) return [];

  // 过滤与首帧/尾帧高度重复的场景帧，优先保留信息量（压缩后字节数）最高的瞬态变化帧
  const uniqueSceneFrames = deduplicateAdjacentFrames(sceneFrames).filter((buf) => {
    if (firstFrame && areFramesSimilar(firstFrame, buf)) return false;
    if (tailFrame && areFramesSimilar(buf, tailFrame)) return false;
    return true;
  });

  const bestSceneFrame =
    uniqueSceneFrames.length > 0
      ? uniqueSceneFrames.reduce((best, cur) => (cur.length > best.length ? cur : best))
      : undefined;

  const ordered: Buffer[] = [];
  if (firstFrame) ordered.push(firstFrame);
  if (bestSceneFrame) ordered.push(bestSceneFrame);
  if (tailFrame) ordered.push(tailFrame);

  // 如果首/尾缺失但有多个场景帧，按时间顺序补充
  if (ordered.length < target && uniqueSceneFrames.length > 1) {
    for (const candidate of uniqueSceneFrames) {
      if (ordered.length >= target) break;
      if (!ordered.some((existing) => areFramesSimilar(existing, candidate))) {
        ordered.push(candidate);
      }
    }
  }

  return deduplicateAdjacentFrames(ordered, {maxFrames: target});
}

function toDataUri(jpeg: Buffer): string {
  return 'data:image/jpeg;base64,' + jpeg.toString('base64');
}

/** 一次只解码一个视频，避免大录屏抢占工作台 CPU。输入仅允许已下载的本地媒体文件。 */
export class VideoExtractor {
  private tail: Promise<unknown> = Promise.resolve();

  async extract(
    bytes: Buffer,
    frames: number,
    sound: boolean,
    valid = () => true,
    options?: VideoExtractOptions | boolean,
  ): Promise<VideoEvidence> {
    if (!bytes.length || bytes.length > VIDEO_MAX_BYTES || (!sound && !frames)) return {frames:[]};
    const enableSceneExtract =
      typeof options === 'boolean' ? options : (options?.enableSceneExtract ?? true);
    const sceneThreshold =
      typeof options === 'object' && options?.sceneThreshold !== undefined
        ? options.sceneThreshold
        : DEFAULT_SCENE_THRESHOLD;

    const task = this.tail.then(async () => {
      if (!valid()) return {frames:[]};
      const dir = await mkdtemp(join(tmpdir(),'qiyu-media-'));
      try {
        const file = join(dir,'clip');
        await writeFile(file,bytes,{mode:0o600});
        const deadline = Date.now()+10_000;
        const run = (seek: number, args: string[], probe = false, maxStepMs = 4000) => new Promise<Buffer>((resolve)=>{
          const remaining = deadline - Date.now();
          if (remaining <= 0 || !valid()) return resolve(Buffer.alloc(0));
          const options = ['-nostdin','-hide_banner','-loglevel',probe?'info':'error',
            '-threads','1','-filter_threads','1','-max_alloc','67108864',
            '-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,avi,flv,asf',
            ...(seek > 0 ? ['-ss',String(seek)] : []),'-i',file,...args];
          execFile(process.env.FFMPEG_PATH || 'ffmpeg',options,{
            encoding:'buffer',windowsHide:true,timeout:Math.min(maxStepMs,remaining),
            killSignal:'SIGKILL',maxBuffer:3*1024*1024,
          },(err,out,log)=>resolve(probe ? log : err ? Buffer.alloc(0) : out));
        });
        const grabFrameAt = async (seekSeconds: number): Promise<Buffer | undefined> => {
          const jpeg = await run(Math.max(0, seekSeconds), [
            '-an','-sn','-dn','-frames:v','1','-vf',"scale='min(1440,iw)':'min(1440,ih)':force_original_aspect_ratio=decrease",
            '-threads','1','-q:v','3','-c:v','mjpeg','-f','image2pipe','pipe:1']);
          return isValidJpeg(jpeg) ? jpeg : undefined;
        };

        // 只探测一次。
        const metadata = (await run(0,[],true)).toString('utf8');
        const match = metadata.match(/Duration: (\d+):(\d+):([\d.]+)/);
        const seconds = match ? +match[1]*3600 + +match[2]*60 + +match[3] : 0;
        const result: VideoEvidence = {frames:[]};
        if (!/Video:/.test(metadata)) return result;

        const maxFrames = Math.min(MAX_KEYFRAMES, Math.max(0, Math.floor(frames)));
        let extractedBuffers: Buffer[] = [];

        if (enableSceneExtract && maxFrames >= 2 && seconds > 1) {
          // 1. 首帧定位初始页面
          const firstSeek = Math.min(0.2, seconds * 0.05);
          const firstFrame = await grabFrameAt(firstSeek);

          // 2. 场景变化滤镜抓瞬态弹窗/状态切换（最多输出 6 张候选帧，严控内存与耗时）
          const scenePattern = join(dir, 'scene-%02d.jpg');
          await run(0, [
            '-an','-sn','-dn','-t','60',
            '-vf',buildSceneExtractFilter(sceneThreshold),
            '-vsync','vfr','-frames:v','6',
            '-threads','1','-q:v','3','-c:v','mjpeg',
            scenePattern,
          ], false, 4500);

          const sceneFiles = (await readdir(dir))
            .filter((name) => /^scene-\d+\.jpg$/i.test(name))
            .sort();
          const sceneBuffers: Buffer[] = [];
          for (const name of sceneFiles) {
            try {
              const buf = await readFile(join(dir, name));
              if (isValidJpeg(buf)) sceneBuffers.push(buf);
            } catch {
              // 忽略单张坏帧，继续处理其余候选帧
            }
          }

          // 3. 尾帧看最终结果状态
          const tailSeek = Math.min(seconds * 0.95, Math.max(0, seconds - 0.2));
          const tailFrame = await grabFrameAt(tailSeek);

          // 4. 若场景变化滤镜未产出候选帧且需要 3 帧，则补抽时间均匀中点帧作为兜底
          if (!sceneBuffers.length && maxFrames >= 3 && deadline - Date.now() > 800) {
            const midFrame = await grabFrameAt(seconds * 0.5);
            if (midFrame) sceneBuffers.push(midFrame);
          }

          extractedBuffers = selectRepresentativeKeyFrames(firstFrame, sceneBuffers, tailFrame, maxFrames);
        }

        // 关闭场景抽帧、短视频/单帧请求、或场景抽帧无结果时，安全降级回原固定时间点抽帧逻辑
        if (!extractedBuffers.length && maxFrames > 0) {
          const offsets = seconds <= 1 ? [0] : frames >= 2 ? [0.3, 0.9] : [0.85];
          const fallbackBuffers: Buffer[] = [];
          for (const fraction of offsets.slice(-Math.min(2, frames))) {
            if (!frames) break;
            const jpeg = await grabFrameAt(Math.min(fraction * seconds, Math.max(0, seconds - 0.2)));
            if (jpeg) fallbackBuffers.push(jpeg);
          }
          extractedBuffers = deduplicateAdjacentFrames(fallbackBuffers, {maxFrames});
        }

        for (const buf of extractedBuffers) {
          const frame = toDataUri(buf);
          if (!result.frames.includes(frame)) result.frames.push(frame);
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

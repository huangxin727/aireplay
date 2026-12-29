import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const VIDEO_MAX_BYTES = 24 * 1024 * 1024;
export const DEFAULT_SCENE_THRESHOLD = 0.18;
export const DEFAULT_SCENE_SCAN_THRESHOLD = 0.15;
export const MAX_KEYFRAMES = 3;
export const DEFAULT_DEDUP_SIZE_DIFF_RATIO = 0.03;

export type VideoEvidence = {frames: string[]; audio?: Buffer; partial?: boolean};

export interface VideoExtractOptions {
  /** 是否启用 1fps 低清场景变化扫描抽帧（2C2G 安全预算），默认 true */
  videoSceneScanEnabled?: boolean;
  /** 兼容别名（与 videoSceneScanEnabled 等价，两者均未传时默认 true） */
  enableSceneExtract?: boolean;
  /** Pass 1 场景变化阈值，范围 [0.05, 0.9]，默认 0.15 */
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
 * 相邻重复帧去重纯函数（向后兼容导出）：
 * 保留首帧，过滤与前一保留帧内容哈希一致或（尺寸差异极小且采样高度相似）的冗余帧。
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

/**
 * 近似静态帧去重（P2-2 专精实现）：
 * JPEG 大小差 < 2% 且中段 64 字节采样一致则视为重复静止画面，避免浪费视觉模型 Token。
 */
export function isNearDuplicateJpeg(existing: readonly Buffer[], candidate: Buffer): boolean {
  for (const prev of existing) {
    if (prev.length === 0 && candidate.length === 0) return true;
    const ratio = Math.abs(prev.length - candidate.length) / Math.max(prev.length, candidate.length, 1);
    if (ratio < 0.02) {
      const sampleLen = Math.min(64, prev.length, candidate.length);
      const offA = Math.min(Math.max(0, prev.length - sampleLen), Math.floor(prev.length * 0.45));
      const offB = Math.min(Math.max(0, candidate.length - sampleLen), Math.floor(candidate.length * 0.45));
      const midA = prev.subarray(offA, offA + sampleLen);
      const midB = candidate.subarray(offB, offB + sampleLen);
      if (midA.equals(midB)) return true;
    }
  }
  return false;
}

/** 构造 ffmpeg 场景变化抽帧滤镜字符串（向后兼容导出，默认阈值 0.18，含安全钳位）。 */
export function buildSceneExtractFilter(threshold = DEFAULT_SCENE_THRESHOLD): string {
  const safeThreshold = Number.isFinite(threshold)
    ? Math.max(0.05, Math.min(0.9, threshold))
    : DEFAULT_SCENE_THRESHOLD;
  return `select='gt(scene,${safeThreshold})',scale='min(1440,iw)':'min(1440,ih)':force_original_aspect_ratio=decrease`;
}

/** 构造 Pass 1 低清 1fps 场景变化扫描滤镜（严守 2C2G 单核内存与耗时预算）。 */
export function buildSceneScanFilter(threshold = DEFAULT_SCENE_SCAN_THRESHOLD): string {
  const safeThreshold = Number.isFinite(threshold)
    ? Math.max(0.05, Math.min(0.9, threshold))
    : DEFAULT_SCENE_SCAN_THRESHOLD;
  return `fps=1,scale=320:-2,select='gt(scene,${safeThreshold})',showinfo`;
}

/** 从 ffmpeg showinfo stderr 日志解析有效场景突变时间戳（>= 0.3s、<= seconds - 0.3s、相邻间隔 >= 1.2s）。 */
export function parseSceneTimestampsFromLog(log: string, seconds: number): number[] {
  const times: number[] = [];
  const upperBound = Math.max(0.5, seconds - 0.3);
  const re = /pts_time:([\d.]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(log)) !== null) {
    const t = Number(match[1]);
    if (Number.isFinite(t) && t >= 0.3 && t <= upperBound) {
      if (!times.length || t - times[times.length - 1] >= 1.2) {
        times.push(t);
      }
    }
  }
  return times;
}

/** Pass 1：1fps + 320px 低清极速扫描场景变化点（2C2G 安全预算 <= 2.5s）。 */
async function detectSceneTimestamps(
  run: (seek: number, args: string[], probe?: boolean, timeoutMs?: number) => Promise<Buffer>,
  seconds: number,
  threshold = DEFAULT_SCENE_SCAN_THRESHOLD,
): Promise<number[]> {
  if (seconds <= 2) return [];
  const scanSeconds = Math.min(seconds, 60);
  // showinfo 输出在 stderr，probe=true 复用 stderr 捕获
  const logBuf = await run(
    0,
    [
      '-an', '-sn', '-dn',
      '-t', String(scanSeconds),
      '-vf', buildSceneScanFilter(threshold),
      '-f', 'null', '-',
    ],
    true,
    2500,
  );
  return parseSceneTimestampsFromLog(logBuf.toString('utf8'), seconds);
}

/**
 * Pass 2：组合最多 3 个战略时间点（起始定位 + 场景突变峰值抓弹窗 + 结束状态）：
 * - 无突变时回退为均匀 3 帧 [0.22, 0.62, 0.92] 或 2 帧 [0.3, 0.9]；
 * - 有突变时优先取中后段突变峰值，并与首/尾时间点按相邻 < 0.8s 合并去重。
 */
export function selectKeyframeTimestamps(
  seconds: number,
  maxFrames: number,
  sceneTimes: readonly number[],
): number[] {
  const cap = Math.max(1, Math.min(MAX_KEYFRAMES, Math.floor(maxFrames)));
  if (seconds <= 1 || cap === 1) {
    return [Math.max(0, Math.min(seconds * 0.85, Math.max(0, seconds - 0.2)))];
  }

  const endTime = Math.max(0, seconds - 0.35);
  const startTime = Math.min(seconds * 0.15, Math.max(0, endTime - 1));

  const mergeClose = (raw: number[]): number[] => {
    const sorted = [...raw].sort((a, b) => a - b);
    const deduped: number[] = [];
    for (const t of sorted) {
      if (!deduped.length || t - deduped[deduped.length - 1] >= 0.8) {
        deduped.push(t);
      }
    }
    return deduped.slice(-cap);
  };

  if (!sceneTimes.length) {
    const fractions = cap >= 3 ? [0.22, 0.62, 0.92] : [0.3, 0.9];
    const uniform = fractions.map((f) => Math.min(f * seconds, Math.max(0, seconds - 0.2)));
    return mergeClose(uniform);
  }

  // 有突变时：优先取靠近中后段的突变帧（通常为点击后的报错弹窗/新页面）
  const middleCandidates = sceneTimes.filter((t) => t > startTime + 0.8 && t < endTime - 0.6);
  const peak = middleCandidates.length
    ? middleCandidates[Math.floor(middleCandidates.length / 2)]
    : sceneTimes[sceneTimes.length - 1];

  const picked = cap >= 3 ? [startTime, peak, endTime] : [peak, endTime];
  return mergeClose(picked);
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
    const sceneScanEnabled =
      typeof options === 'boolean'
        ? options
        : (options?.videoSceneScanEnabled ?? options?.enableSceneExtract ?? true);
    const sceneThreshold =
      typeof options === 'object' && options?.sceneThreshold !== undefined
        ? options.sceneThreshold
        : DEFAULT_SCENE_SCAN_THRESHOLD;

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
          const ffmpegArgs = ['-nostdin','-hide_banner','-loglevel',probe?'info':'error',
            '-threads','1','-filter_threads','1','-max_alloc','67108864',
            '-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,avi,flv,asf',
            ...(seek > 0 ? ['-ss',String(seek)] : []),'-i',file,...args];
          execFile(process.env.FFMPEG_PATH || 'ffmpeg',ffmpegArgs,{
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

        // 只探测一次基础元信息。
        const metadata = (await run(0,[],true)).toString('utf8');
        const match = metadata.match(/Duration: (\d+):(\d+):([\d.]+)/);
        const seconds = match ? +match[1]*3600 + +match[2]*60 + +match[3] : 0;
        const result: VideoEvidence = {frames:[]};
        if (!/Video:/.test(metadata)) return result;

        const maxFrames = Math.min(MAX_KEYFRAMES, Math.max(0, Math.floor(frames)));
        const keptBuffers: Buffer[] = [];

        if (maxFrames > 0) {
          if (sceneScanEnabled) {
            // Pass 1：1fps + 320px 低清极速扫描场景突变点（<= 2.5s）
            const sceneTimes =
              maxFrames >= 2 && seconds > 2
                ? await detectSceneTimestamps(run, seconds, sceneThreshold)
                : [];
            // Pass 2：按最多 3 个战略时间点精准 -ss 抓帧并做近似静止帧去重
            const timestamps = selectKeyframeTimestamps(seconds, maxFrames, sceneTimes);
            for (const ts of timestamps) {
              const jpeg = await grabFrameAt(ts);
              if (jpeg && !isNearDuplicateJpeg(keptBuffers, jpeg)) {
                keptBuffers.push(jpeg);
              }
            }
          }

          // 关闭场景抽帧开关、或两阶段抽帧无有效结果时，立即安全退回原固定 [0.3, 0.9] 抽帧逻辑
          if (!keptBuffers.length) {
            const offsets = seconds <= 1 ? [0] : frames >= 2 ? [0.3, 0.9] : [0.85];
            for (const fraction of offsets.slice(-Math.min(2, frames))) {
              if (!frames) break;
              const jpeg = await grabFrameAt(Math.min(fraction * seconds, Math.max(0, seconds - 0.2)));
              if (jpeg && !isNearDuplicateJpeg(keptBuffers, jpeg)) {
                keptBuffers.push(jpeg);
              }
            }
          }
        }

        for (const buf of keptBuffers) {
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

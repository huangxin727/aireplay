import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  VideoExtractor,
  buildSceneScanFilter,
  isNearDuplicateJpeg,
  parseSceneTimestampsFromLog,
  selectKeyframeTimestamps,
} from '../src/rpa/videoEvidence.js';

const execFileAsync = promisify(execFile);

async function isFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync(process.env.FFMPEG_PATH || 'ffmpeg', ['-version'], {
      timeout: 3000,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

test('selectKeyframeTimestamps：无突变均匀 3/2 帧、有突变取首+中后段突变+尾帧、相邻 <0.8s 合并、短视频边界', () => {
  // 1. 无场景突变：30s 录屏请求 3 帧 -> 均匀 [0.22, 0.62, 0.92]
  const uniform3 = selectKeyframeTimestamps(30, 3, []);
  assert.equal(uniform3.length, 3);
  assert.ok(Math.abs(uniform3[0] - 6.6) < 0.05);
  assert.ok(Math.abs(uniform3[1] - 18.6) < 0.05);
  assert.ok(Math.abs(uniform3[2] - 27.6) < 0.05);

  // 2. 无场景突变：请求 2 帧 -> [0.3, 0.9]
  const uniform2 = selectKeyframeTimestamps(20, 2, []);
  assert.equal(uniform2.length, 2);
  assert.ok(Math.abs(uniform2[0] - 6) < 0.05);
  assert.ok(Math.abs(uniform2[1] - 18) < 0.05);

  // 3. 有场景突变：30s 录屏在 [8.2, 14.5, 22.0] 突变 -> 取起始(4.5) + 中后段突变峰值(14.5) + 结束(29.65)
  const withScene3 = selectKeyframeTimestamps(30, 3, [8.2, 14.5, 22.0]);
  assert.equal(withScene3.length, 3);
  assert.ok(Math.abs(withScene3[0] - 4.5) < 0.05);
  assert.equal(withScene3[1], 14.5);
  assert.ok(Math.abs(withScene3[2] - 29.65) < 0.05);

  // 4. 有场景突变且请求 2 帧 -> 取 [peak, endTime]
  const withScene2 = selectKeyframeTimestamps(30, 2, [12.0]);
  assert.equal(withScene2.length, 2);
  assert.equal(withScene2[0], 12.0);
  assert.ok(Math.abs(withScene2[1] - 29.65) < 0.05);

  // 5. 相邻间隔 < 0.8s 自动合并去重
  const closeMerged = selectKeyframeTimestamps(4, 3, [0.9]);
  // startTime=0.6, peak=0.9 (距 0.6 仅 0.3s < 0.8s 被合并), endTime=3.65 -> 仅剩 2 个时间点
  assert.equal(closeMerged.length, 2);
  assert.ok(closeMerged[1] - closeMerged[0] >= 0.8);

  // 6. 短视频（<=1s）或 cap=1 边界仅输出 1 帧且非负
  const shortClip = selectKeyframeTimestamps(0.8, 3, [0.4]);
  assert.equal(shortClip.length, 1);
  assert.ok(shortClip[0] >= 0 && shortClip[0] <= 0.8);

  const singleCap = selectKeyframeTimestamps(15, 1, [5, 10]);
  assert.equal(singleCap.length, 1);
});

test('parseSceneTimestampsFromLog 与 buildSceneScanFilter：满足 2C2G 低清 1fps 与边界间隔过滤', () => {
  assert.equal(buildSceneScanFilter(), "fps=1,scale=320:-2,select='gt(scene,0.15)',showinfo");
  assert.equal(buildSceneScanFilter(0.01), "fps=1,scale=320:-2,select='gt(scene,0.05)',showinfo");
  assert.equal(buildSceneScanFilter(0.99), "fps=1,scale=320:-2,select='gt(scene,0.9)',showinfo");

  const fakeLog = [
    '[Parsed_showinfo_3] n:0 pts:100 pts_time:0.10 ...', // < 0.3 被过滤
    '[Parsed_showinfo_3] n:1 pts:200 pts_time:2.00 ...', // 保留
    '[Parsed_showinfo_3] n:2 pts:250 pts_time:2.80 ...', // 距 2.0 仅 0.8s < 1.2s 被过滤
    '[Parsed_showinfo_3] n:3 pts:400 pts_time:5.40 ...', // 保留
    '[Parsed_showinfo_3] n:4 pts:990 pts_time:9.85 ...', // > seconds-0.3 (9.7) 被过滤
  ].join('\n');

  assert.deepEqual(parseSceneTimestampsFromLog(fakeLog, 10), [2, 5.4]);
});

test('isNearDuplicateJpeg：拦截近似静止重复帧，放行不同画面帧', () => {
  const frameA = Buffer.alloc(10_000, 0x22);
  frameA[0] = 0xff;
  frameA[1] = 0xd8;

  // 尺寸差 < 2%（10050 vs 10000 = 0.5%）且中段 64 字节完全一致 -> 判为近似静止重复帧
  const nearDup = Buffer.alloc(10_050, 0x22);
  nearDup[0] = 0xff;
  nearDup[1] = 0xd8;
  nearDup[10] = 0x99; // 头部小变化不影响中段静止判定
  assert.equal(isNearDuplicateJpeg([frameA], nearDup), true);

  // 尺寸相近但中段内容不同（如弹出报错 Toast）-> 放行
  const diffContent = Buffer.alloc(10_020, 0x22);
  diffContent[0] = 0xff;
  diffContent[1] = 0xd8;
  diffContent.fill(0xee, 4400, 4700);
  assert.equal(isNearDuplicateJpeg([frameA], diffContent), false);

  // 尺寸差 >= 2%（12000 vs 10000 = 16.7%）-> 放行
  const diffSize = Buffer.alloc(12_000, 0x22);
  diffSize[0] = 0xff;
  diffSize[1] = 0xd8;
  assert.equal(isNearDuplicateJpeg([frameA], diffSize), false);
});

test('VideoExtractor：videoSceneScanEnabled=false 回退兼容，以及本地样本录屏 2C2G 耗时校验（条件执行）', async (t) => {
  const extractor = new VideoExtractor();

  // 空缓冲 / 无效字节在开关关闭与开启下均安全返回空帧不抛错
  assert.deepEqual(
    await extractor.extract(Buffer.alloc(0), 3, false, () => true, { videoSceneScanEnabled: false }),
    { frames: [] },
  );
  assert.deepEqual(
    await extractor.extract(Buffer.from('invalid-clip'), 3, false, () => true, {
      videoSceneScanEnabled: false,
    }),
    { frames: [] },
  );

  const samplePath = path.resolve(process.cwd(), 'deploy/media-check/video.mp4');
  let sampleBytes: Buffer | undefined;
  try {
    sampleBytes = await fs.readFile(samplePath);
  } catch {
    sampleBytes = undefined;
  }
  const hasFfmpeg = await isFfmpegAvailable();

  if (!sampleBytes || !hasFfmpeg) {
    t.diagnostic(
      `跳过真实样本实测（sampleExists=${Boolean(sampleBytes)}, ffmpegAvailable=${hasFfmpeg}），核心算法与回退路径已由上方单测完整覆盖`,
    );
    return;
  }

  // 1. 开启 2C2G 两阶段场景抽帧（frames=3）：总耗时应 < 6s，输出 1~3 帧有效 JPEG Data URI
  const t0 = Date.now();
  const scanRes = await extractor.extract(sampleBytes, 3, false, () => true, {
    videoSceneScanEnabled: true,
  });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 6000, `场景抽帧耗时 ${elapsedMs}ms 超过 6000ms 上限`);
  assert.ok(scanRes.frames.length >= 1 && scanRes.frames.length <= 3, `帧数应在 1~3 之间，实际=${scanRes.frames.length}`);
  assert.ok(scanRes.frames.every((f) => f.startsWith('data:image/jpeg;base64,')));

  // 2. 关闭开关（videoSceneScanEnabled=false）：回退固定抽帧（最多 2 帧）
  const fallbackRes = await extractor.extract(sampleBytes, 3, false, () => true, {
    videoSceneScanEnabled: false,
  });
  assert.ok(fallbackRes.frames.length >= 1 && fallbackRes.frames.length <= 2);
});

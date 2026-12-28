// 仅在演练容器中使用合成样本。不连接工作台，不读取会话或发送消息。
import { readFile } from 'node:fs/promises';
import { loadConfig } from '../../dist/config/env.js';
import { OpenAiVisionAnalyzer } from '../../dist/ai/vision.js';
import { transcribeAudioBuffer } from '../../dist/ai/asr.js';
import { VideoExtractor } from '../../dist/rpa/videoEvidence.js';

const config = loadConfig();
const health = await (await fetch('http://127.0.0.1:3000/health', {
  signal: AbortSignal.timeout(5000),
})).json();
if (health.mode !== 'dry_run' || !config.rpa.dryRun) throw new Error('Expected dry_run');
const vision = new OpenAiVisionAnalyzer(config.vision);
const sample = name => readFile(new URL(name, import.meta.url));
const transcribe = audioBuffer => transcribeAudioBuffer({
  audioBuffer, mimeType: 'audio/wav', config: config.asr,
});

// 部署日志仅保留预设关键词的匹配结果、耗时和错误类别。
console.warn = message => {
  const reason = String(message).match(/\b[45]\d\d\b|timeout|timed out|connection error/i);
  console.log('MEDIA_CHECK provider_warning', reason?.[0] || 'unknown');
};
async function check(name, run, terms) {
  const start = Date.now();
  try {
    const result = JSON.stringify(await run()) || '';
    const matched = terms.filter(term => result.includes(term));
    const ok = matched.length === terms.length;
    console.log('MEDIA_CHECK', name, ok ? 'PASS' : 'FAIL', Date.now() - start, 'ms', matched.join(','));
    if (!ok) process.exitCode = 1;
  } catch (err) {
    console.log('MEDIA_CHECK', name, 'ERROR', Date.now() - start, 'ms', err.name, Number(err.status) || '');
    process.exitCode = 1;
  }
}

await check('image', async () => vision.analyze({
  images: ['data:image/jpeg;base64,' + (await sample('stock.jpg')).toString('base64')],
}), ['库存', '不足']);
await check('voice', async () => transcribe(await sample('voice.wav')), ['挂号', '打印']);
let clip;
await check('decode', async () => {
  clip = await new VideoExtractor().extract(await sample('video.mp4'), 2, true);
  return [clip.frames.length === 2 && 'two_frames', clip.audio?.length && 'audio'];
}, ['two_frames', 'audio']);
if (clip?.frames.length) {
  await check('video_frames', () => vision.analyze({ images: clip.frames }), ['采购入库', '批号']);
}
if (clip?.audio) {
  await check('video_voice', () => transcribe(clip.audio), ['入库', '失败']);
}

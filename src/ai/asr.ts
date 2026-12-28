import OpenAI from 'openai';

export interface AsrConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface AsrTranscribeParams {
  audioBuffer: Buffer;
  mimeType?: string;
  config: AsrConfig;
}

const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

/**
 * 识别音频格式（优先 MIME 类型，其次文件头魔数）：
 * 支持 mp3 / wav / ogg / m4a / amr / webm / flac，默认回退 mp3。
 */
export function detectAudioFormat(mimeType?: string, buf?: Buffer): string {
  const mime = (mimeType ?? '').toLowerCase().split(';')[0].trim();
  if (mime) {
    if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
    if (mime.includes('wav') || mime.includes('wave')) return 'wav';
    if (mime.includes('ogg') || mime.includes('opus')) return 'ogg';
    if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a';
    if (mime.includes('amr')) return 'amr';
    if (mime.includes('webm')) return 'webm';
    if (mime.includes('flac')) return 'flac';
  }

  if (buf && buf.length >= 4) {
    const ascii4 = buf.subarray(0, 4).toString('ascii');
    if (ascii4 === 'RIFF' && buf.length >= 12 && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
      return 'wav';
    }
    if (ascii4 === 'OggS') return 'ogg';
    if (ascii4 === 'fLaC') return 'flac';
    if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '#!AMR') return 'amr';
    if (buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'm4a';
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
    if (
      buf.subarray(0, 3).toString('ascii') === 'ID3' ||
      (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
    ) {
      return 'mp3';
    }
  }

  return 'mp3';
}

/** 清理 ASR 返回文本（去除空话/包裹引号与过长噪声） */
export function cleanAsrTranscript(raw: string): string | null {
  const cleaned = raw
    .replace(/^(?:转写结果|语音内容|识别结果)[：:\s]*/i, '')
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || /^(?:无语音|无内容|静音|无法识别|听不清|\[?空\]?)[。！!]*$/.test(cleaned)) {
    return null;
  }
  return cleaned.slice(0, 500);
}

/**
 * 按配置选择百炼 Token Plan 语音接口或 OpenAI 兼容接口：
 * - 未启用、缺 Key、空音频或超大音频安全返回 null；
 * - 任何超时、网络、HTTP 或解析异常均吞掉并记 warn 日志，返回 null，绝不阻塞主流程。
 */
export async function transcribeAudioBuffer(params: AsrTranscribeParams): Promise<string | null> {
  const { audioBuffer, mimeType, config } = params;
  if (!config?.enabled || !config.apiKey?.trim() || !config.baseUrl?.trim()) {
    return null;
  }
  if (!audioBuffer || audioBuffer.length === 0 || audioBuffer.length > MAX_AUDIO_BYTES) {
    return null;
  }

  const format = detectAudioFormat(mimeType, audioBuffer);
  const timeoutMs = Math.max(1000, Number.isFinite(config.timeoutMs) ? config.timeoutMs : 15000);
  const model = (config.model || 'qwen-audio-3.0-asr-flash').trim();
  const base64 = audioBuffer.toString('base64');

  try {
    const base = new URL(config.baseUrl.trim());
    // Token Plan 的非实时 ASR 不能用聊天接口。保持现有区域和密钥，不跨服务重试。
    if (model === 'qwen-audio-3.0-asr-flash' && base.protocol === 'https:' &&
        /^token-plan\.[a-z0-9-]+\.maas\.aliyuncs\.com$/.test(base.hostname)) {
      const endpoint = new URL('/api/v1/services/aigc/multimodal-generation/generation', base);
      const mime = format === 'mp3' ? 'mpeg' : format === 'm4a' ? 'mp4' : format;
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${config.apiKey.trim()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          input: { messages: [{ role: 'user', content: [
            { type: 'input_audio', input_audio: { data: `data:audio/${mime};base64,${base64}` } },
          ] }] },
          parameters: { format },
        }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }
      const result = await response.json() as { output?: { text?: string; sentence?: { text?: string } } };
      const text = result.output?.text || result.output?.sentence?.text;
      return typeof text === 'string' ? cleanAsrTranscript(text) : null;
    }

    const client = new OpenAI({
      apiKey: config.apiKey.trim(),
      baseURL: config.baseUrl.trim(),
      timeout: timeoutMs,
      maxRetries: 0,
    });

    const contentParts = [
      {
        type: 'input_audio',
        input_audio: {
          data: `data:audio/${format};base64,${base64}`,
          format,
        },
      },
      {
        type: 'text',
        text: '请准确转写这段中文诊所客服语音，只输出客户原话文字本身，不要添加任何解释或前缀。',
      },
    ];

    const completion = await client.chat.completions.create(
      {
        model,
        temperature: 0,
        max_tokens: 300,
        messages: [
          {
            role: 'user',
            content: contentParts as unknown as OpenAI.Chat.Completions.ChatCompletionContentPart[],
          },
        ],
      },
      { timeout: timeoutMs, maxRetries: 0 },
    );

    const raw = completion.choices[0]?.message?.content ?? '';
    return cleanAsrTranscript(raw);
  } catch (err) {
    // 避免把上游返回的原始音频、密钥或客户文本写到日志。
    const msg = err instanceof OpenAI.APIError ? err.status ?? 'APIError'
      : err instanceof Error && /^HTTP \d{3}$/.test(err.message) ? err.message
      : err instanceof Error ? err.name : 'unknown';
    console.warn(`[asr] 云端语音转写失败，已安全降级: ${msg}`);
    return null;
  }
}

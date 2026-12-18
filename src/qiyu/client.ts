import type { AppConfig } from '../config/env.js';
import { computeOpenApiChecksum } from './crypto.js';
import type {
  QiyuOpenApiResponse,
  StaffLoginRequest,
  StaffSendMessageRequest,
} from './types.js';

export class QiyuOpenApiClient {
  private readonly baseUrl: string;
  private readonly appKey: string;
  private readonly appSecret: string;
  private readonly checksumAlgorithm: 0 | 1;

  constructor(config: AppConfig['qiyu']) {
    this.baseUrl = config.baseUrl;
    this.appKey = config.appKey;
    this.appSecret = config.appSecret;
    this.checksumAlgorithm = config.checksumAlgorithm;
  }

  private async postJson<T = unknown>(
    path: string,
    payload: Record<string, unknown>,
  ): Promise<QiyuOpenApiResponse<T>> {
    if (!this.appKey || !this.appSecret) {
      throw new Error('缺少 QIYU_APP_KEY 或 QIYU_APP_SECRET 配置');
    }

    const rawBody = JSON.stringify(payload);
    const time = Math.floor(Date.now() / 1000);
    const checksum = computeOpenApiChecksum(
      this.appSecret,
      rawBody,
      time,
      this.checksumAlgorithm,
    );

    const url = new URL(`${this.baseUrl}${path}`);
    url.searchParams.set('appKey', this.appKey);
    url.searchParams.set('time', String(time));
    url.searchParams.set('checksum', checksum);
    if (this.checksumAlgorithm === 1) {
      url.searchParams.set('checksumAlgorithm', '1');
    }

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
      },
      body: rawBody,
    });

    const text = await response.text();
    let data: QiyuOpenApiResponse<T>;
    try {
      data = JSON.parse(text) as QiyuOpenApiResponse<T>;
    } catch {
      throw new Error(`七鱼接口返回非 JSON (${response.status}): ${text}`);
    }

    if (!response.ok || (typeof data.code === 'number' && data.code !== 200)) {
      throw new Error(
        `七鱼接口调用失败 [${path}] HTTP=${response.status} code=${data.code} message=${data.message ?? text}`,
      );
    }

    return data;
  }

  /**
   * 客服发送消息（代表当前会话的在线坐席向访客回复）
   * POST /openapi/message/staff/send
   */
  async sendStaffMessage(req: StaffSendMessageRequest): Promise<QiyuOpenApiResponse> {
    return this.postJson('/openapi/message/staff/send', {
      uid: req.uid,
      sessionId: req.sessionId,
      msgType: req.msgType,
      content: req.content,
    });
  }

  /**
   * 在线工具条登录（可用于获取 AI 坐席在线保活入口）
   * POST /openapi/staff/login
   */
  async staffLogin(req: StaffLoginRequest): Promise<QiyuOpenApiResponse> {
    return this.postJson('/openapi/staff/login', req);
  }

  /**
   * 查询坐席列表（可用于核对 AI 坐席 ID 与启停状态）
   * POST /openapi/v2/staff/list
   */
  async listStaff(params: { status?: number; role?: number } = {}): Promise<QiyuOpenApiResponse> {
    return this.postJson('/openapi/v2/staff/list', params);
  }
}

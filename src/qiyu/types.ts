export type QiyuSendMsgType = 'text' | 'picture' | 'cardMsg' | 'customMessage';

export interface StaffSendMessageRequest {
  uid: string;
  sessionId: number | string;
  msgType: QiyuSendMsgType;
  content: string | Record<string, unknown>;
}

export interface QiyuOpenApiResponse<T = unknown> {
  code: number;
  message?: string;
  result?: T;
  [key: string]: unknown;
}

export interface StaffLoginRequest {
  staffId?: number;
  username?: string;
  [key: string]: unknown;
}

export interface QiyuWebhookQuery {
  appkey?: string;
  appKey?: string;
  time?: string;
  nonce?: string;
  echostr?: string;
  checksum?: string;
  checksumAlgorithm?: string;
  eventType?: 'CLIENT_MESSAGE' | 'STAFF_MESSAGE' | 'CLIENT_MARK_READ' | string;
}

/**
 * 网易七鱼「实时消息推送对接」官方推送数据格式
 * 文档：https://b.163.com/docs/qiyu/api/chat/other-interfaces-extra
 */
export interface QiyuWebhookPayload {
  /** 消息创建时间（毫秒） */
  createtime?: number;
  /** 消息更新时间（毫秒） */
  updatetime?: number;
  /** 消息幂等键（客户端消息 ID，用于去重） */
  msgidclient?: string;
  /** 会话 ID（全局唯一） */
  session_id?: number | string;
  /** 消息内容 */
  content?: string | Record<string, unknown>;
  /** 发送方：1=来自访客；0=来自客服 */
  from_user?: number;
  /** 访客外部账号 ID */
  foreign_id?: string;
  /** 是否自动回复：1=自动；0=手动 */
  autoreply?: number;
  /** 七鱼内部访客 ID */
  user_id?: number | string;
  /** 七鱼内部客服 ID */
  staff_id?: number | string;
  /** 消息数据库 ID */
  id?: number | string;
  /** 企业 ID */
  corp_id?: number | string;
  /** 消息类型：TEXT / RICHTEXT / PICTURE / AUDIO / FILE / VIDEO / CUSTOM / CARD_MSG */
  msgtype?: string;
  /** 消息状态：1-正常；2-已撤回 */
  status?: number;
  /** 访客是否离开：0-未离开；1-离开 */
  useLeave?: number;
  /** 最后阅读时间（CLIENT_MARK_READ） */
  lastest_read_time?: number | null;

  // 兼容旧版/其他事件推送的驼峰字段
  eventType?: string;
  sessionId?: number | string;
  uid?: string;
  staffId?: number | string;
  msgId?: string | number;
  msgType?: number | string;
  message?: string;
  [key: string]: unknown;
}

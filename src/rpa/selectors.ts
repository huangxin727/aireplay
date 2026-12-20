/**
 * 网易七鱼网页版客服工作台 DOM 选择器配置（已对齐 ysb08.qiyukf.com/chat/ 真实结构）。
 */
export interface QiyuWorkbenchSelectors {
  /** 会话列表中的单条会话项（按优先级尝试） */
  sessionItems: string[];
  /** 未读红点/角标（在单条会话项内部查找） */
  unreadBadge: string[];
  /** 当前打开的会话标题 / 访客名称 */
  activeSessionTitle: string[];
  /** 聊天区域内的消息列表容器 */
  messageContainer: string[];
  /** 单条访客消息气泡（客户发出的消息，左侧） */
  visitorMessages: string[];
  /** 单条客服消息气泡（坐席自己发出的消息，右侧，用于检测真人手动接管） */
  staffMessages: string[];
  /** 回复输入框（textarea 或 contenteditable） */
  replyInput: string[];
  /** 发送按钮 */
  sendButton: string[];
}

export const DEFAULT_QIYU_SELECTORS: QiyuWorkbenchSelectors = {
  sessionItems: [
    '[class*="session-item"]',
    '[class*="sessionItem"]',
    '[class*="chat-item"]',
    '[class*="conversation-item"]',
    '.m-session-list li',
  ],
  unreadBadge: [
    '.ant-badge-count',
    '[class*="unread"]',
    '[class*="badge"]',
    '[class*="red-dot"]',
  ],
  activeSessionTitle: [
    '[class*="session-header"] [class*="name"]',
    '[class*="chat-header"] [class*="title"]',
    '[class*="visitor-name"]',
    '.m-chat-hd .name',
  ],
  messageContainer: [
    '[class*="message-list"]',
    '[class*="msg-list"]',
    '[class*="chat-content"]',
    '.m-chat-bd',
  ],
  visitorMessages: [
    // 同一轮可能同时有普通气泡、无气泡包装的长文本和图片，按页面顺序一次读取。
    '.msg-left .msg-bubble, .msg.msg-left:not(:has(.msg-bubble))',
  ],
  staffMessages: [
    '.msg.msg-right .msg-bubble',
    '.msg-right .msg-bubble',
    '.msg.msg-right',
  ],
  replyInput: [
    '[contenteditable="true"]',
    'textarea[class*="input"]',
    '[class*="chat-input"] textarea',
    'textarea',
  ],
  sendButton: [
    'button:visible:text-matches("^\\s*发\\s*送\\s*$")',
    'button[aria-label="发送"]:visible',
    'button.ant-btn-primary.ant-btn-compact-first-item',
    '[class*="send-btn"]',
  ],
};

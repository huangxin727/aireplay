// Only the topic is prepared in CI. Send via stdin inside the verified ECS container.
// Never pass the webhook through SSH, the workflow environment or the report package.
const notices = new Map([
  ['service', ['AI 客服系统部署成功', '客服容器已通过 /health 检查。']],
  ['report-entry', ['会话质量日报入口部署成功', '运行入口已核验，定时任务唯一，补跑日期未变。本次未运行日报。']],
  ['report-package', ['会话质量日报业务包部署成功', '业务脚本已安装，定时任务已核验。本次未运行日报。']],
]);
const confirmed = '部署通知已获企业微信确认';

// Publish a single short title, never the commit body or arbitrary workflow commands.
export function cleanTopic(raw = '') {
  const title = raw.split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/\[deploy-daily-report\]/gi, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .trim()
    .replace(/^(?:feat|fix|deploy|chore|docs|refactor|perf|test|ci|build|style|revert)(?:\([^)]*\))?!?\s*[:：]\s*/i, '')
    .replace(/\s+/g, ' ').trim();
  if (/https?:\/\/|(?:key|token|secret|password|密码|密钥)\s*[:=：]|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{8,}|<@|@所有人/i.test(title)) return '';
  const chars = Array.from(title);
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : title;
}

export function deploymentTopic(target, message, override = '') {
  const scoped = target === 'service' ? /^Service-Update:[ \t]*(.*)$/im : /^Report-Update:[ \t]*(.*)$/im;
  const subject = message.split(/\r?\n/, 1)[0];
  return cleanTopic(override.trim() || message.match(scoped)?.[1] || subject);
}

export async function notifyDeployment(target, sha, webhook, send = fetch, topic = '') {
  const notice = notices.get(target);
  if (!notice) return '部署通知跳过，未知部署类型';
  if (!webhook) return '部署通知跳过，未配置告警地址';
  if (!/^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[a-z0-9_-]+$/i.test(webhook)) {
    return '部署通知跳过，告警地址不是有效的企业微信群机器人地址';
  }
  const version = /^[0-9a-f]{40}$/i.test(sha) ? '提交 ' + sha.slice(0, 8) : '手动部署';
  const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const fallback = target === 'service' ? '发布客服程序与控制台' :
    target === 'report-entry' ? '更新并核验日报定时运行入口' : '发布日报业务脚本和定时配置';
  const content = [
    '✅ 光谱云诊 · ' + notice[0],
    '本次更新｜' + (cleanTopic(topic) || fallback),
    notice[1],
    '北京时间 ' + time,
    '阿里云 ECS · ' + version,
  ].join('\n');
  try {
    const response = await send(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content } }),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return '部署通知失败，HTTP ' + response.status;
    const result = await response.json();
    if (result?.errcode === 0) return confirmed;
    return Number.isInteger(result?.errcode)
      ? '部署通知失败，企微错误码 ' + result.errcode
      : '部署通知失败，企微未返回有效确认';
  } catch {
    // Neither the exception nor the response body is safe to log.
    return '部署通知未确认，请检查企业微信连接和响应';
  }
}

if (process.argv[1] !== '-' && process.argv[2] === '--encode-topic') {
  // Keep untrusted commit text out of shell snippets and SSH command syntax.
  const { execFileSync } = await import('node:child_process');
  const message = execFileSync('git', ['log', '-1', '--format=%B'], { encoding: 'utf8' });
  const topic = deploymentTopic(process.argv[3], message, process.env.UPDATE_TOPIC);
  process.stdout.write(Buffer.from(topic).toString('base64'));
} else if (process.argv[1] === '-') {
  let message;
  try {
    const { loadConfig } = await import('./dist/config/env.js');
    const { alertWebhookUrl } = loadConfig().console;
    const topic = Buffer.from(process.argv[4] || '', 'base64').toString('utf8');
    message = await notifyDeployment(process.argv[2], process.argv[3], alertWebhookUrl, fetch, topic);
  } catch {
    message = '部署通知未发送，无法读取客服配置';
  }
  // Only fixed messages and numeric status codes reach GitHub annotations.
  const prefix = process.argv[3] ? (message === confirmed ? '::notice::' : '::warning::') : '';
  console.log(prefix + message);
}

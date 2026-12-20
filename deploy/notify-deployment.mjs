// Executed via stdin inside the running customer service container after verification.
// Never pass the webhook through SSH, the workflow environment or the report package.
const notices = new Map([
  ['service', ['AI 客服系统部署成功', '客服容器已通过 /health 检查。']],
  ['report-entry', ['会话质量日报入口部署成功', '运行入口已核验，定时任务唯一，补跑日期未变。本次未运行日报。']],
  ['report-package', ['会话质量日报业务包部署成功', '业务脚本已安装，定时任务已核验。本次未运行日报。']],
]);
const confirmed = '部署通知已获企业微信确认';

export async function notifyDeployment(target, sha, webhook, send = fetch) {
  const notice = notices.get(target);
  if (!notice) return '部署通知跳过，未知部署类型';
  if (!webhook) return '部署通知跳过，未配置告警地址';
  if (!/^https:\/\/qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=[a-z0-9_-]+$/i.test(webhook)) {
    return '部署通知跳过，告警地址不是有效的企业微信群机器人地址';
  }
  const version = /^[0-9a-f]{40}$/i.test(sha) ? '提交 ' + sha.slice(0, 8) : '手动部署';
  const time = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const content = ['✅ 光谱云诊 · ' + notice[0], notice[1], '阿里云 ECS · ' + version, '北京时间 ' + time].join('\n');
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

if (process.argv[1] === '-') {
  let message;
  try {
    const { loadConfig } = await import('./dist/config/env.js');
    const { alertWebhookUrl } = loadConfig().console;
    message = await notifyDeployment(process.argv[2], process.argv[3], alertWebhookUrl);
  } catch {
    message = '部署通知未发送，无法读取客服配置';
  }
  // Only fixed messages and numeric status codes reach GitHub annotations.
  const prefix = process.argv[3] ? (message === confirmed ? '::notice::' : '::warning::') : '';
  console.log(prefix + message);
}

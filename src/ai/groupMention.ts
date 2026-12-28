// 企微群昵称可能自带语音状态，且七鱼合并多条消息后不一定保留昵称后的空格。
// 只处理称呼位置，保留客户在昵称后另外提出的真实语音问题。
const statusMention = /[@＠][^@\s＠（）()，,。！？!?]{1,40}[ \t]*[（(]\s*(?:无法接入语音|无法接听语音|不接语音)\s*[）)]/gu;
const namePrefix = /^[@＠][^@\s＠（）()，,。！？!?：:]{1,40}(?=[\s，,：:])/u;
const singleName = /^[@＠][\p{L}\p{N}_.·-]{1,24}[！!？?。]*$/u;
const businessText = /怎么|为什么|如何|请问|开通|接入|语音|病历|打印|挂号|收费|处方|退药|退费|发药|库存|追溯|报错|人工|帮忙|资料|登录|对接|密码|验证码|远程|投诉|订单|退款|转账|改价|挂单|医保|药房|盘点|入库|修改|发票|化验/;

/** 只用于业务识别。原始气泡、发言人和发前校验指纹不变。 */
export function groupMessage(raw: string) {
  if (!/[@＠]/.test(raw)) return { text: raw, ping: false };
  let mentioned = false;
  const lines = raw.replace(/[\u200b\ufeff]/g, '').split(/\r?\n/).map(line => {
    const cleaned = line.replace(statusMention, () => {
      mentioned = true;
      return '';
    });
    let text = cleaned.trim();
    let prefix: RegExpMatchArray | null;
    while ((prefix = text.match(namePrefix)) && !businessText.test(prefix[0])) {
      mentioned = true;
      text = text.replace(namePrefix, '').replace(/^[\s，,：:]+/, '');
    }
    // 无分隔符时只剥离确定的称呼，其他情况保留问题原文。
    const joined = text.match(/^[@＠][\p{L}\p{N}_.·-]{1,16}?(?=怎么|请问|如何|挂号|打印|收费|退费|语音)/u);
    if (joined && !businessText.test(joined[0])) {
      mentioned = true;
      text = text.slice(joined[0].length);
    }
    if (singleName.test(text) && !businessText.test(text)) {
      mentioned = true;
      return '';
    }
    return text;
  });
  if (!mentioned) return { text: raw, ping: false };
  const text = lines.filter(Boolean).join('\n').replace(/^[，,：:\s]+/, '');
  return { text, ping: /^[，,。！？!?~～\s]*$/.test(text) };
}

export const groupReminder = '接着上一个问题，下一步怎么操作？';

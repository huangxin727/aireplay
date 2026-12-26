// 本地挑选候选，只返回内存引用。云端运行器另行校验审核过的输入。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sessionGroupKey, sanitizeCaseText } from '../src/learning/cases.ts';
import { redactSensitiveText } from '../src/learning/handoffLearner.ts';
import { stockSamples } from './stock-samples.mjs';
const hash = (s) => createHash('sha256').update(s).digest('hex');
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const compact = (s) => s.normalize('NFKC').replace(/[\s\p{P}]/gu, '');
export function cleanText(s) {
  return redactSensitiveText(sanitizeCaseText(s))
    .replace(/[a-z\d_-]{5,}/gi, '[编号]')
    .slice(0, 160);
}
export function screenSamples() {
  const old = new Set(),
    known = new Set(),
    groups = new Set(),
    priorText = new Set();
  const { files } = stockSamples((id) => old.add(id));
  const refs = ['src/evaluation/replaySet.ts'];
  for (const dir of [
    'drafts',
    'drafts/case-study',
    'knowledge/.reviewed-cases',
    'knowledge/.console-rules',
    'knowledge',
  ]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir))
      if (/\.json$/.test(name) && !/embeddings|manual-images|variant-cache/.test(name))
        refs.push(path.join(dir, name));
  }
  const used = 'drafts/stock-vision/replayed.json';
  if (fs.existsSync(used)) refs.push(used);
  for (const f of refs) {
    const text = fs.readFileSync(f, 'utf8');
    for (const [s] of text.matchAll(/\b[a-f0-9]{10,64}\b/g)) known.add(s.slice(0, 10));
    for (const [, id] of text.matchAll(/"(?:sessionId|sourceSessionId)"\s*:\s*"?(\d{8,})/g)) old.add(id);
    for (const [, s] of text.matchAll(/"([^"\\\n]{7,200})"/gu))
      if (/库存|入库|出库|追[溯索朔]码|码上放心|发货单/.test(s)) priorText.add(compact(s));
  }
  const key = (id, m) => hash(sessionGroupKey(id, m)).slice(0, 10);
  const excluded = (id) => old.has(id) || known.has(hash(id).slice(0, 10)) || known.has(id.slice(0, 10));
  const keys = new Map();
  for (const f of files) {
    const meta = read('sessions_data/' + f.replace('message_', 'session_'));
    for (const m of Object.values(meta)) {
      const id = String(m.id);
      const g = key(id, m);
      keys.set(id, g);
      if (excluded(id) || known.has(g)) groups.add(g);
    }
  }
  const pool = [];
  for (const f of files) {
    for (const [id, a] of Object.entries(read('sessions_data/' + f))) {
      const g = keys.get(id) || key(id);
      if (excluded(id) || groups.has(g) || !Array.isArray(a)) continue;
      const turns = [];
      for (const m of a.sort((a, b) => a.time - b.time)) {
        if (+m.autoReply === 1 || ![0, 1].includes(+m.from)) continue;
        const user = +m.from === 1;
        if (user !== turns.at(-1)?.user || m.time - turns.at(-1).time > 600000)
          turns.push({ user, text: '', pics: [], time: m.time, speakers: [] });
        const t = turns.at(-1);
        t.time = m.time;
        if (user) t.speakers.push(m.externalUserId || m.userId || m.userName);
        if (+m.mType === 1 && typeof m.msg === 'string') t.text += (t.text ? '\n' : '') + m.msg.trim();
        else if (+m.mType === 2 && user) {
          try {
            const pic = JSON.parse(m.msg),
              u = new URL(pic.url);
            if (
              u.protocol !== 'https:' ||
              !['ysf.nosdn.127.net', 'ysb08.qiyukf.net', 'ysb08.cdn.qiyukf.net'].includes(u.hostname) ||
              u.port ||
              u.username ||
              u.password ||
              pic.ext === 'gif'
            )
              throw Error();
            t.pics.push(pic.url);
          } catch {
            t.skip = true;
          }
        } else if (user) t.skip = true;
      }
      const first = turns.findIndex((t) => t.user);
      for (let i = first; i >= 0 && i + 4 < turns.length && i <= first + 4; i += 2) {
        const w = turns.slice(i, i + 5);
        if (w.some((t, j) => t.user !== (j % 2 === 0) || t.skip) || w[4].time - w[0].time > 1200000) continue;
        const q = [w[0], w[2], w[4]];
        if (new Set(q.flatMap((t) => t.speakers)).size !== 1) continue;
        const n = q.flatMap((t) => t.pics).length;
        if (n < 1 || n > 2 || q.some((t) => t.pics.length > 1) || (!q[0].pics.length && !q[1].pics.length))
          continue;
        const combined = q.map((t) => t.text).join(' ');
        if (
          /患者|病人|诊断|医嘱|手机号|电话|证件|验证码|远程|密码|微信|身份证|医保|报销|处方|病历|退费|退药|用量|医生|账号|地址|卫生室|诊所|医院|门诊|[<>@]|https?:|\d{5}/.test(
            combined,
          ) ||
          combined.length > 135
        )
          continue;
        if (
          q.some(
            (t) =>
              t.text.length > 75 ||
              (!t.text && !t.pics.length) ||
              (compact(t.text).length >= 7 && priorText.has(compact(t.text))),
          )
        )
          continue;
        const topic = /追[溯索朔]码|码上放心|发货单|溯源码/.test(combined) ? 'trace' : 'stock';
        if (
          !/库存|追[溯索朔]码|码上放心|发货单|入库|出库|批次|溯源码/.test(q[0].text) ||
          (!q[1].text && !q[2].text)
        )
          continue;
        if (!/怎么|为什么|哪里|不|没有|没|不了|找|错误|提示|失败|补|漏|无法|错|数量|异常|有效期/.test(combined))
          continue;
        if (!q[0].pics.length && !/入库|出库|批次|库存|追[溯索朔]码|码上放心/.test(q[1].text + q[2].text))
          continue;
        pool.push({
          group: g,
          sid: hash(id).slice(0, 12),
          topic,
          n,
          split: parseInt(g[0], 16) < 9 ? 'dev' : 'test',
          q: q.map((t) => ({ text: cleanText(t.text), pics: t.pics })),
          staff: [w[1], w[3], turns[i + 5]].map((t) => (t && !t.user ? cleanText(t.text) : '')),
        });
        break;
      }
    }
  }
  const seen = new Set();
  const ordered = pool
    .sort((a, b) => a.sid.localeCompare(b.sid))
    .filter((x) => {
      if (seen.has(x.group)) return false;
      seen.add(x.group);
      return true;
    });
  return ordered;
}

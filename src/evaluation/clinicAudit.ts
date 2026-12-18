import fs from 'node:fs/promises';
import { analyzeClinicTurn } from '../ai/clinicIntent.js';
import { evaluateMessageGuard } from '../ai/guard.js';

type Message = { from: number; msg: string; mType: number; time: number };
const sessions = new Map<string, Message[]>();
for (const file of (await fs.readdir('sessions_data')).sort()) {
  if (!/^message_\d+\.json$/.test(file)) continue;
  const records: Record<string, Message[]> = JSON.parse(
    (await fs.readFile('sessions_data/' + file, 'utf8')).replace(/^\uFEFF/, ''));
  for (const [id, messages] of Object.entries(records)) sessions.set(id, messages);
}
if (!sessions.size) throw Error('未找到历史会话数据');
const counts = { sessions: sessions.size, textTurns: 0, merged: 0, guard: 0, clarify: 0,
  contextual: 0, ordinary: 0, prescriptionSoftware: 0, imageTurnsExcluded: 0 };
for (const messages of sessions.values()) {
  let batch: Message[] = [];
  function flush() {
    const turn = batch;
    batch = [];
    if (turn.some(m => Number(m.mType) === 2)) {
      counts.imageTurnsExcluded++;
      return;
    }
    const parts = turn.filter(m => Number(m.mType) === 1 && typeof m.msg === 'string' &&
      !/^\s*[{[]/.test(m.msg) && m.msg.trim()).map(m => m.msg.trim());
    if (!parts.length) return;
    const text = parts.join('\n');
    counts.textTurns++;
    if (parts.length > 1) counts.merged++;
    if (evaluateMessageGuard(text).shouldHandoff) { counts.guard++; return; }
    if (text.includes('处方')) counts.prescriptionSoftware++;
    const intent = analyzeClinicTurn(text);
    if (intent.question) counts.clarify++;
    else if (intent.contextual) counts.contextual++;
    else counts.ordinary++;
  }
  for (const msg of messages.sort((a,b) => a.time - b.time)) {
    if (Number(msg.from) !== 1) { flush(); continue; }
    if (batch.length && msg.time - batch.at(-1)!.time > 2500) flush();
    batch.push(msg);
  }
  flush();
}
console.log(JSON.stringify(counts, null, 2));

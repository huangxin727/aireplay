// 本地读取回放日志，只输出分组计数。示例 node scripts/summarize-stock-vision.mjs before blind0 freshbase
import fs from 'node:fs';
import path from 'node:path';
const home = path.resolve('drafts', 'stock-vision');
const labels = process.argv.slice(2);
if (!labels.length || labels.some((label) => !/^[a-z][a-z0-9_-]*$/i.test(label)))
  throw Error('请指定一个或多个不同样本组的运行名');
const sessions = new Map();
for (const label of labels) {
  const lines = fs
    .readFileSync(path.join(home, label + '.jsonl'), 'utf8')
    .trim()
    .split('\n');
  for (const line of lines) {
    const row = JSON.parse(line);
    const turns = sessions.get(row.key) ?? [];
    if (row.i !== turns.length || turns.at(-1)?.action === 'handoff' || row.i >= 3)
      throw Error('重复运行、错序或转接后续跑 ' + row.key);
    turns.push(row);
    sessions.set(row.key, turns);
  }
}
const counts = (topic) => {
  const selected = [...sessions.values()].filter((turns) => !topic || turns[0].topic === topic);
  const turns = selected.flat();
  const count = (f) => turns.filter(f).length;
  return {
    sessions: selected.length,
    turns: turns.length,
    vision: turns.reduce((n, r) => n + r.calls, 0),
    textModelTurns: count((r) => r.stages.length),
    answer: count((r) => r.action === 'reply' && r.source !== 'clarify'),
    clarify: count((r) => r.source === 'clarify'),
    silent: count((r) => r.action === 'silent'),
    handoff: count((r) => r.action === 'handoff'),
    errors: count((r) => r.action === 'error' || r.errors.length),
    incomplete: selected.filter(
      (a) => a.length < 3 && a.at(-1).action !== 'handoff' && a.at(-1).feedback !== 'explicit_confirmed',
    ).length,
  };
};
console.table({ stock: counts('stock'), trace: counts('trace'), all: counts() });

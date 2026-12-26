import fs from 'node:fs';
export function stockSamples(onSelected) {
  const all = new Map();
  const files = fs
    .readdirSync('sessions_data')
    .filter((x) => /^message_\d+\.json$/.test(x))
    .sort();
  let rows = 0;
  for (const f of files) {
    const d = JSON.parse(fs.readFileSync('sessions_data/' + f, 'utf8').replace(/^\uFEFF/, ''));
    for (const [key, a] of Object.entries(d)) {
      if (!Array.isArray(a) || !a.length) continue;
      rows++;
      if (!all.has(key)) all.set(key, []);
      for (const m of a) {
        if (
          m &&
          +m.autoReply !== 1 &&
          [0, 1].includes(+m.from) &&
          [1, 2].includes(+m.mType) &&
          isFinite(+m.time)
        )
          all
            .get(key)
            .push([+m.from, +m.mType, +m.time, +m.mType === 1 && typeof m.msg === 'string' ? m.msg : '']);
      }
    }
  }

  const sets = {
    delivery:
      /(?:发货单|随货同行单|码上放心入库).{0,20}(?:没有|找不到|看不到|查不到|不显示|没看到|没找到|搜不到|没数据|不出来|没出来)|(?:没有|找不到|看不到|查不到|不显示|没看到|没找到|搜不到).{0,9}(?:发货单|随货同行单)/,
    scan: /(?:条形码|追溯码|追朔码|追索码).{0,10}(?:不存在|未关联|扫不|扫了没|识别不|录不|扫上去没)|(?:扫不|扫了没|录不|识别不).{0,8}(?:追溯码|追朔码|追索码)/,
    supplement:
      /(?:补录|补扫|补采|补上|漏扫|忘了扫|忘记录|忘了录|没扫|没有扫|忘记扫|漏了).{0,12}追[溯索朔]码|追[溯索朔]码.{0,12}(?:补录|补扫|补采|补上|漏扫|忘了扫|没扫|没有扫|忘记扫)/,
    shortage: /库存不足/,
    stock:
      /库存.{0,5}(?:没变|没有变|没扣|没有扣|没减|没有减|没动|没有动)|(?:收费|发药|销售|开药|卖了).{0,14}(?:没扣|没有扣|没减|没有减).{0,5}(?:库存|数量)/,
    sync: /追[溯索朔]码.{0,12}(?:没上传|上传失败|未上传|没有上传|没有同步|未同步|没同步|自动上传|自动同步)|(?:没上传|上传失败|未上传|没有上传|没有同步|未同步|没同步|自动上传|自动同步).{0,12}追[溯索朔]码/,
  };
  const samples = [];
  for (const [id, a] of all) {
    a.sort((x, y) => x[2] - y[2]);
    const turns = [];
    for (const [who, typ, t, msg] of a) {
      if (!who && !turns.length) continue;
      if (who !== turns.at(-1)?.who || t - turns.at(-1).t > 600000)
        turns.push({ who, t, text: '', pic: false });
      const turn = turns.at(-1);
      turn.t = t;
      if (typ === 2) turn.pic = true;
      else turn.text += (turn.text ? '\n' : '') + msg.trim();
    }
    for (let i = 0; i < turns.length - 1; i++) {
      const { who, text, pic } = turns[i];
      if (
        !who ||
        turns[i + 1].who ||
        pic ||
        text.length > 120 ||
        text.length < 4 ||
        /https?:|[\d]{5}|@|群聊|[<>]|患者|身份证|医生|电话|诊所|门诊部|卫生室|医院|药房有限公司/.test(text)
      )
        continue;
      const cat = Object.keys(sets).find((k) => sets[k].test(text));
      if (!cat || /退费|退药|盘点|医保|手机|退货|报损|开票|拆零|重复|药师帮|有没有|诊疗项目/.test(text))
        continue;
      const prev =
        i >= 2 && turns[i - 2].who === 1 && turns[i - 1].who === 0 && turns[i].t - turns[i - 1].t < 3600000
          ? turns.slice(i - 2, i)
          : [];
      if (prev.some((m) => m.pic || !m.text || m.text.length > 250)) continue;
      onSelected?.(id, turns, i);
      samples.push({ cat, text, prev });
      break;
    }
  }

  return { samples, files, rows, unique: all.size };
}

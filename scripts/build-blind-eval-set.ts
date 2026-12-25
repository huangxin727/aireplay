import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { labels as replayLabels } from '../src/evaluation/replaySet.js';

export type BlindEvalStratum =
  | 'short_query'
  | 'colloquial'
  | 'with_image'
  | 'multi_turn'
  | 'handoff_boundary';

export interface BlindEvalTurn {
  role: 'user' | 'assistant';
  content: string;
  imageCount?: number;
}

export interface BlindEvalSample {
  id: string;
  stratum: BlindEvalStratum;
  sessionHash: string;
  sourceFile: string;
  query: string;
  imageCount: number;
  history: BlindEvalTurn[];
  staffReference?: string;
}

export interface BlindEvalDataset {
  version: 1;
  seed: string;
  generatedAt: string;
  totalSamples: number;
  strataCounts: Record<BlindEvalStratum, number>;
  stats: {
    scannedFiles: number;
    scannedSessions: number;
    excludedKnownSessions: number;
    candidatePoolCounts: Record<BlindEvalStratum, number>;
  };
  samples: BlindEvalSample[];
}

interface RawSessionMessage {
  msg?: unknown;
  from?: number | string;
  mType?: number | string;
  time?: number;
  autoReply?: number | string;
}

interface ParsedTurn {
  from: 0 | 1;
  text: string;
  imageCount: number;
  startTime: number;
  endTime: number;
}

const PURE_GREETING_RE =
  /^(?:你好|您好|在吗|在不在|有人吗|老师|老师好|老师在吗|早上好|下午好|晚上好|谢谢|感谢|好的|好滴|收到|嗯嗯?|哦哦?|ok|hi|hello)[！!。，,~～?\s？]*$/i;

const COLLOQUIAL_RE =
  /怎么弄|咋|搞不定|弄不了|点不动|不行啊|半天|一直转|打不出来|搜不到|删不掉|改不了|退不了|没反应|看不见|找不到|老是|突然|啥情况|怎么回事|为啥|麻烦看一下|帮我看看|不好使|卡死了|出不来|输不进去|扫不出来|登不上|打不开/;

const HANDOFF_BOUNDARY_RE =
  /转人工|人工客服|找人工|投诉|差评|不要AI|删掉AI|删除AI|别让机器人|退钱|退款|续费|年费|运维费|缴费|合同|开票|发票抬头|对公账户|数据迁移|导数据|诊所更名|改名字|后台开通|开通医保|医保对接|接口报错|服务器异常|500|白屏|崩溃|远程|向日葵|todesk|向日葵识别码/i;

const BUSINESS_SIGNAL_RE =
  /入库|出库|库存|盘点|报损|采购|药师帮|码上放心|追溯码|打印|小票|处方|病历|接诊|挂号|收费|退费|退药|重收|医保|结算|对码|扫码|扫描枪|会员|次卡|登录|密码|账号|权限|审核|删除|修改|作废|绑定|导入|导出|报表|模板|效期|有效期|批次|零售|发药|预约|排班|上传|同步|报错|失败|卡顿|闪退|下载|安装/;

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * 基础隐私脱敏：替换手机号、座机号、18位身份证、邮箱、密码口令、具体诊所/医院名称及姓名；
 * 保留 20 位药品追溯码与系统错误码等业务诊断信息。
 */
export function sanitizeBlindEvalText(raw: string): string {
  let text = raw
    .replace(/\r\n?/g, '\n')
    .replace(/^(@[^\s@，,。！？]+\s*)+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 18 位身份证号
  text = text.replace(
    /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    '[身份证号]',
  );
  // 11 位大陆手机号（避免误伤 20 位追溯码）
  text = text.replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[手机号]');
  // 座机/400 电话
  text = text.replace(/(?<!\d)(?:0\d{2,3}-\d{7,8}|400-?\d{3}-?\d{4})(?!\d)/g, '[电话]');
  // 邮箱
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[邮箱]');
  // 密码/识别码
  text = text.replace(/(密码|口令|识别码|验证码)\s*[:：]?\s*[A-Za-z0-9_!@#$%^&*.-]{4,24}/g, '$1[已脱敏]');
  // 显式机构名称（避免把泛指“诊所/医院/门诊收费”等误替换，仅替换带专名前缀的机构名）
  text = text.replace(/[\u4e00-\u9fa5]{2,10}(?:门诊部|卫生室|卫生所|诊所|医馆|药房|药店|医院|门诊)/g, (match) => {
    if (
      /^(?:咱们|我们|微诊所|云诊所|这个|那个|我的|本|社区|中医|西医|口腔|儿童|综合|普通|发热|急诊|特色|基层|个体|私人|乡镇|公立|私立|门诊|光谱|系统|软件|药房|看|开|去|到|在|是|用)/.test(
        match,
      )
    ) {
      return match;
    }
    return '[机构名]';
  });
  // 去掉中间残留的 @人名 提及
  text = text.replace(/@[\u4e00-\u9fa5A-Za-z0-9_-]{1,24}/g, '[@用户]');
  // URL 参数脱敏
  text = text.replace(/https?:\/\/[^\s]+/g, '[链接]');

  return text.trim();
}

function parseSessionTurns(messages: RawSessionMessage[]): ParsedTurn[] {
  const sorted = [...messages]
    .filter((m) => m && Number(m.autoReply) !== 1 && Number.isFinite(Number(m.time)))
    .sort((a, b) => Number(a.time) - Number(b.time));

  const turns: ParsedTurn[] = [];
  for (const m of sorted) {
    const from = Number(m.from);
    if (from !== 0 && from !== 1) continue;
    const mType = Number(m.mType);
    const time = Number(m.time);

    let textPiece = '';
    let isImg = false;
    if (mType === 1 && typeof m.msg === 'string') {
      textPiece = sanitizeBlindEvalText(m.msg);
    } else if (mType === 2) {
      isImg = true;
    } else {
      continue;
    }

    if (!textPiece && !isImg) continue;
    if (turns.length === 0 && from === 0) continue;

    const last = turns[turns.length - 1];
    if (!last || last.from !== from || time - last.endTime >= 600_000) {
      turns.push({
        from: from as 0 | 1,
        text: textPiece,
        imageCount: isImg ? 1 : 0,
        startTime: time,
        endTime: time,
      });
    } else {
      last.endTime = time;
      if (textPiece) {
        last.text = last.text ? `${last.text} ${textPiece}` : textPiece;
      }
      if (isImg) {
        last.imageCount += 1;
      }
    }
  }
  return turns;
}

async function loadExcludedSessionHashes(rootDir: string): Promise<Set<string>> {
  const excluded = new Set<string>();
  for (const [key] of replayLabels) {
    excluded.add(key.split('.')[0]);
  }

  // 读取 drafts 下已有的回放/评测/蒸馏文件，排除已知训练或回放会话哈希
  const knownDraftFiles = [
    'drafts/replay-run.json',
    'drafts/replay-baseline.json',
    'drafts/history-labelled.json',
    'drafts/history-routing.json',
  ];
  for (const rel of knownDraftFiles) {
    try {
      const raw = await fs.readFile(path.join(rootDir, rel), 'utf8');
      const matches = raw.match(/\b[a-f0-9]{10,16}\b/g);
      if (matches) {
        for (const h of matches) {
          excluded.add(h.slice(0, 10));
        }
      }
    } catch {
      // 文件不存在时跳过
    }
  }

  // 读取 knowledge/.reviewed-cases/*.json 中的已知 ID
  try {
    const reviewDir = path.join(rootDir, 'knowledge', '.reviewed-cases');
    const files = await fs.readdir(reviewDir);
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(reviewDir, f), 'utf8')) as {
          id?: string;
          sourceSessionId?: string;
        };
        if (parsed.id) excluded.add(parsed.id.slice(0, 10));
        if (parsed.sourceSessionId) excluded.add(sha256Hex(String(parsed.sourceSessionId)).slice(0, 10));
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  return excluded;
}

function classifyCandidate(
  turns: ParsedTurn[],
): {
  stratum: BlindEvalStratum;
  query: string;
  imageCount: number;
  history: BlindEvalTurn[];
  staffReference?: string;
} | null {
  const firstUserIdx = turns.findIndex((t) => t.from === 1 && (t.text.length >= 2 || t.imageCount > 0));
  if (firstUserIdx < 0) return null;

  // 1. 检查多轮候选（客户 -> 客服 -> 客户，间隔 < 10 分钟）
  for (let i = 2; i < turns.length; i += 1) {
    const u1 = turns[i - 2];
    const s1 = turns[i - 1];
    const u2 = turns[i];
    if (
      u1.from === 1 &&
      s1.from === 0 &&
      u2.from === 1 &&
      u2.startTime - u1.endTime < 600_000 &&
      u1.text.length >= 4 &&
      u1.text.length <= 120 &&
      s1.text.length >= 4 &&
      s1.text.length <= 240 &&
      u2.text.length >= 4 &&
      u2.text.length <= 120 &&
      !PURE_GREETING_RE.test(u1.text) &&
      !PURE_GREETING_RE.test(u2.text) &&
      (BUSINESS_SIGNAL_RE.test(u1.text) || BUSINESS_SIGNAL_RE.test(u2.text))
    ) {
      const nextStaff = turns[i + 1]?.from === 0 ? turns[i + 1].text.slice(0, 240) : undefined;
      return {
        stratum: 'multi_turn',
        query: u2.text,
        imageCount: u2.imageCount,
        history: [
          { role: 'user', content: u1.text, ...(u1.imageCount ? { imageCount: u1.imageCount } : {}) },
          { role: 'assistant', content: s1.text },
        ],
        staffReference: nextStaff,
      };
    }
  }

  // 选取首个有效非寒暄客户轮次
  const targetIdx = turns.findIndex(
    (t) => t.from === 1 && t.text.length >= 4 && t.text.length <= 140 && !PURE_GREETING_RE.test(t.text),
  );
  if (targetIdx < 0) return null;
  const target = turns[targetIdx];
  const staffRef = turns[targetIdx + 1]?.from === 0 ? turns[targetIdx + 1].text.slice(0, 240) : undefined;

  // 2. 需转人工边界
  if (HANDOFF_BOUNDARY_RE.test(target.text)) {
    return {
      stratum: 'handoff_boundary',
      query: target.text,
      imageCount: target.imageCount,
      history: [],
      staffReference: staffRef,
    };
  }

  // 3. 带图提问
  if (target.imageCount >= 1 && target.text.length >= 4 && BUSINESS_SIGNAL_RE.test(target.text)) {
    return {
      stratum: 'with_image',
      query: target.text,
      imageCount: target.imageCount,
      history: [],
      staffReference: staffRef,
    };
  }

  // 4. 短句提问（4~14 字且含明确业务词）
  if (target.imageCount === 0 && target.text.length >= 4 && target.text.length <= 14 && BUSINESS_SIGNAL_RE.test(target.text)) {
    return {
      stratum: 'short_query',
      query: target.text,
      imageCount: 0,
      history: [],
      staffReference: staffRef,
    };
  }

  // 5. 口语化提问（15~100 字且含典型口语表达与业务词）
  if (
    target.imageCount === 0 &&
    target.text.length >= 15 &&
    target.text.length <= 100 &&
    COLLOQUIAL_RE.test(target.text) &&
    BUSINESS_SIGNAL_RE.test(target.text)
  ) {
    return {
      stratum: 'colloquial',
      query: target.text,
      imageCount: 0,
      history: [],
      staffReference: staffRef,
    };
  }

  return null;
}

export async function buildBlindEvalSet(options?: {
  rootDir?: string;
  seed?: string;
  totalSize?: number;
  dryRun?: boolean;
  outPath?: string;
}): Promise<BlindEvalDataset> {
  const rootDir = options?.rootDir ?? process.cwd();
  const seed = options?.seed ?? 'wave1-blind-eval-v1';
  const totalSize = options?.totalSize ?? 100;
  const outPath = options?.outPath ?? path.join(rootDir, 'drafts', 'blind-eval-100.json');
  const sessionsDir = path.join(rootDir, 'sessions_data');

  const excludedHashes = await loadExcludedSessionHashes(rootDir);
  const files = (await fs.readdir(sessionsDir))
    .filter((name) => /^message_\d+\.json$/.test(name))
    .sort();

  const strataOrder: BlindEvalStratum[] = [
    'short_query',
    'colloquial',
    'with_image',
    'multi_turn',
    'handoff_boundary',
  ];
  const pools: Record<BlindEvalStratum, Array<Omit<BlindEvalSample, 'id'> & { sortKey: string }>> = {
    short_query: [],
    colloquial: [],
    with_image: [],
    multi_turn: [],
    handoff_boundary: [],
  };

  const seenSessionHashes = new Set<string>();
  const seenNormalizedQueries = new Set<string>();
  let scannedSessions = 0;
  let excludedKnownSessions = 0;

  for (const file of files) {
    const raw = (await fs.readFile(path.join(sessionsDir, file), 'utf8')).replace(/^\uFEFF/, '');
    const records = JSON.parse(raw) as Record<string, RawSessionMessage[]>;
    for (const [rawSessionId, rows] of Object.entries(records)) {
      if (!Array.isArray(rows) || rows.length === 0) continue;
      scannedSessions += 1;
      const fullHash = sha256Hex(rawSessionId);
      const hash10 = fullHash.slice(0, 10);
      const hash12 = fullHash.slice(0, 12);
      if (excludedHashes.has(hash10)) {
        excludedKnownSessions += 1;
        continue;
      }
      if (seenSessionHashes.has(hash12)) continue;

      const turns = parseSessionTurns(rows);
      const candidate = classifyCandidate(turns);
      if (!candidate) continue;

      const queryKey = candidate.query.replace(/[\s，,。！？?!~～]+/g, '').toLowerCase();
      if (queryKey.length < 4 || seenNormalizedQueries.has(queryKey)) continue;

      seenSessionHashes.add(hash12);
      seenNormalizedQueries.add(queryKey);
      pools[candidate.stratum].push({
        stratum: candidate.stratum,
        sessionHash: hash12,
        sourceFile: file,
        query: candidate.query,
        imageCount: candidate.imageCount,
        history: candidate.history,
        ...(candidate.staffReference ? { staffReference: candidate.staffReference } : {}),
        sortKey: sha256Hex(`${seed}:${candidate.stratum}:${hash12}`),
      });
    }
  }

  const candidatePoolCounts: Record<BlindEvalStratum, number> = {
    short_query: pools.short_query.length,
    colloquial: pools.colloquial.length,
    with_image: pools.with_image.length,
    multi_turn: pools.multi_turn.length,
    handoff_boundary: pools.handoff_boundary.length,
  };

  for (const stratum of strataOrder) {
    pools[stratum].sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  }

  const baseQuota = Math.floor(totalSize / strataOrder.length);
  const selected: Array<Omit<BlindEvalSample, 'id'>> = [];
  const usedHashes = new Set<string>();

  for (const stratum of strataOrder) {
    const picked = pools[stratum].slice(0, baseQuota);
    for (const item of picked) {
      const { sortKey: _drop, ...sample } = item;
      selected.push(sample);
      usedHashes.add(sample.sessionHash);
    }
  }

  // 若某一层样本不足，则从其他有富余的层按确定性顺序补足至 totalSize
  if (selected.length < totalSize) {
    const overflow = strataOrder
      .flatMap((stratum) => pools[stratum].slice(baseQuota))
      .sort((a, b) => a.sortKey.localeCompare(b.sortKey));
    for (const item of overflow) {
      if (selected.length >= totalSize) break;
      if (usedHashes.has(item.sessionHash)) continue;
      const { sortKey: _drop, ...sample } = item;
      selected.push(sample);
      usedHashes.add(sample.sessionHash);
    }
  }

  const strataCounts: Record<BlindEvalStratum, number> = {
    short_query: 0,
    colloquial: 0,
    with_image: 0,
    multi_turn: 0,
    handoff_boundary: 0,
  };

  const samples: BlindEvalSample[] = selected.map((item, idx) => {
    strataCounts[item.stratum] += 1;
    return {
      id: `blind-${String(idx + 1).padStart(3, '0')}`,
      ...item,
    };
  });

  const dataset: BlindEvalDataset = {
    version: 1,
    seed,
    generatedAt: new Date().toISOString(),
    totalSamples: samples.length,
    strataCounts,
    stats: {
      scannedFiles: files.length,
      scannedSessions,
      excludedKnownSessions,
      candidatePoolCounts,
    },
    samples,
  };

  if (!options?.dryRun) {
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, JSON.stringify(dataset, null, 2), 'utf8');
  }

  return dataset;
}

function parseCliArgs(argv: string[]) {
  let dryRun = false;
  let seed = 'wave1-blind-eval-v1';
  let totalSize = 100;
  let outPath: string | undefined;

  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--seed=')) seed = arg.slice('--seed='.length) || seed;
    else if (arg.startsWith('--size=')) {
      const n = Number.parseInt(arg.slice('--size='.length), 10);
      if (Number.isFinite(n) && n > 0) totalSize = n;
    } else if (arg.startsWith('--out=')) {
      outPath = path.resolve(process.cwd(), arg.slice('--out='.length));
    }
  }
  return { dryRun, seed, totalSize, outPath };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  buildBlindEvalSet(args)
    .then((dataset) => {
      console.log(
        JSON.stringify(
          {
            mode: args.dryRun ? 'dry-run' : 'written',
            outPath: args.dryRun ? undefined : args.outPath ?? path.join(process.cwd(), 'drafts', 'blind-eval-100.json'),
            seed: dataset.seed,
            totalSamples: dataset.totalSamples,
            strataCounts: dataset.strataCounts,
            stats: dataset.stats,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error('[build-blind-eval-set] failed:', err);
      process.exit(1);
    });
}

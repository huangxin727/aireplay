import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { CodeFactRecord } from '../../src/kb/codeFacts.js';

export interface RawJavaExceptionHit {
  repo: string;
  commit?: string;
  file: string;
  line: number;
  rawMessage: string;
  cleanedPrompt: string;
  isPopupAck: boolean;
  preconditionSnippet: string;
  inferredModule: string;
}

const TARGET_JAVA_REPOS: readonly { dirName: string; gitlabPath: string }[] = [
  { dirName: 'cms-asset-server', gitlabPath: 'cms/java/cms-asset-server' },
  { dirName: 'cms-charge-server', gitlabPath: 'cms/java/cms-charge-server' },
  { dirName: 'cms-diag-server', gitlabPath: 'cms/java/cms-diag-server' },
  { dirName: 'cms-mi-server', gitlabPath: 'cms/java/cms-mi-server' },
  { dirName: 'cms-clinic-web-java', gitlabPath: 'cms/java/cms-clinic-web' },
  { dirName: 'cms-clinic-web', gitlabPath: 'cms/java/cms-clinic-web' },
  { dirName: 'cms-clinic-app', gitlabPath: 'cms/java/cms-clinic-app' },
];

function tryGetGitHead(repoDir: string): string | undefined {
  try {
    return execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

async function walkJavaFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'target' || entry.name === 'test') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkJavaFiles(full, out);
    } else if (entry.name.endsWith('.java')) {
      out.push(full);
    }
  }
  return out;
}

function inferJavaModule(repo: string, relFile: string, prompt: string): string {
  const lower = `${repo}/${relFile}`.toLowerCase();
  if (/mashangfangxin|tracecode|trace_code|追溯码|码上放心/.test(lower + prompt)) return '医保与追溯码';
  if (/cms-mi-server|\/mi\/|医保|进销存上传|对码/.test(lower + prompt)) return '医保与追溯码';
  if (/cms-charge-server|\/charge\/|\/dispense\/|收费|退费|欠费|挂单|发药|退药|拉卡拉/.test(lower + prompt)) return '收费与药房';
  if (/cms-asset-server|\/asset\/|采购|入库|盘点|库存|报损|调拨|领用|药师帮/.test(lower + prompt)) return '库存管理';
  if (/appointment|register|挂号|排班|候诊/.test(lower + prompt)) return '挂号预约';
  if (/cms-diag-server|\/diag\/|问诊|处方|病历|poct|检验|检查/.test(lower + prompt)) return '问诊与检验';
  return '管理与设置';
}

/**
 * 将 Java 异常消息中的 `%s` / `%d` / `{0}` / `" + expr + "` 动态拼接清洗为通俗中文指代，
 * 避免代码占位符与内部变量名流入候选卡片。
 */
export function cleanJavaPromptTemplate(rawExpr: string): string {
  return rawExpr
    .replace(/\\n/g, ' ')
    // 替换字符串拼接段："[" + deleteOrDisableDrugNames + "]已停用" -> "[对应商品]已停用"
    .replace(/"\s*\+\s*[^"+]+\s*\+\s*"/g, '对应项目')
    .replace(/^[^"]*"\s*\+\s*/, '')
    .replace(/\s*\+\s*[^"]*$/, '')
    .replace(/^"+|"+$/g, '')
    .replace(/%[sdif]/g, '对应项目')
    .replace(/\{\d+\}/g, '对应项目')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractJavaExceptionsFromSource(
  javaSource: string,
  meta: { repo: string; file: string; commit?: string },
): RawJavaExceptionHit[] {
  const lines = javaSource.split(/\r?\n/);
  const hits: RawJavaExceptionHit[] = [];
  const exceptionLineRe = /(?:new\s+BusinessException|AssertUtils\.must)\s*\((.+)\)/;

  for (let i = 0; i < lines.length; i += 1) {
    const curLine = lines[i]!;
    if (!curLine.includes('BusinessException') && !curLine.includes('AssertUtils.must')) continue;

    // 仅当当前行开启了异常或断言调用时，合并至多 3 行完整语句并跳过已合并的续行
    let endIdx = i;
    while (endIdx < Math.min(lines.length - 1, i + 2) && !lines[endIdx]!.includes(';')) {
      endIdx += 1;
    }
    const windowText = lines.slice(i, endIdx + 1).join(' ');
    const match = windowText.match(exceptionLineRe);
    if (!match) continue;
    const startLine = i + 1;
    i = endIdx;

    const argsText = match[1];
    // 必须包含至少 4 个连续汉字的中文业务提示
    if (!/[\u4e00-\u9fff]{4,}/.test(argsText)) continue;

    // 截取首个含中文的引号表达式至末尾字符串片段
    const strQuotes = [...argsText.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/g)].map((m) => m[1]);
    const cjkSegments = strQuotes.filter((s) => /[\u4e00-\u9fff]{2,}/.test(s));
    if (cjkSegments.length === 0) continue;

    const joinedRaw = cjkSegments.join('对应项目');
    const cleanedPrompt = cleanJavaPromptTemplate(joinedRaw);
    if (cleanedPrompt.length < 4) continue;

    const isPopupAck = /USER_ACK/.test(argsText);
    const contextStart = Math.max(0, startLine - 5);
    const preconditionSnippet = lines
      .slice(contextStart, startLine)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ')
      .slice(0, 260);

    hits.push({
      repo: meta.repo,
      commit: meta.commit,
      file: meta.file,
      line: startLine,
      rawMessage: argsText.slice(0, 200),
      cleanedPrompt,
      isPopupAck,
      preconditionSnippet,
      inferredModule: inferJavaModule(meta.repo, meta.file, cleanedPrompt),
    });
  }
  return hits;
}

export async function runJavaScan(reposDir: string, outCandidatesFile: string): Promise<CodeFactRecord[]> {
  const confirmedRulesDoc = await fs.readFile(path.resolve('docs/光谱云诊客服业务规则.md'), 'utf8').catch(() => '');
  const byPrompt = new Map<string, CodeFactRecord>();

  const scannedGitlabPaths = new Set<string>();
  for (const { dirName, gitlabPath } of TARGET_JAVA_REPOS) {
    if (scannedGitlabPaths.has(gitlabPath)) continue;
    const repoDir = path.join(reposDir, dirName);
    const stat = await fs.stat(repoDir).catch(() => undefined);
    if (!stat?.isDirectory()) continue;
    scannedGitlabPaths.add(gitlabPath);
    const commit = tryGetGitHead(repoDir);
    const files = await walkJavaFiles(repoDir);

    for (const filePath of files) {
      const src = await fs.readFile(filePath, 'utf8').catch(() => '');
      if (!src.includes('BusinessException') && !src.includes('AssertUtils.must')) continue;
      const relFile = path.relative(repoDir, filePath).replace(/\\/g, '/');
      const hits = extractJavaExceptionsFromSource(src, {
        repo: gitlabPath,
        file: relFile,
        commit,
      });

      for (const hit of hits) {
        if (byPrompt.has(hit.cleanedPrompt)) continue;
        const hash = crypto.createHash('sha1').update(`${hit.inferredModule}:${hit.cleanedPrompt}`).digest('hex').slice(0, 10);
        const alreadyMentioned = confirmedRulesDoc.includes(hit.cleanedPrompt.slice(0, 8));
        const highRisk = /退费|退款|删除|盘点|医保|拉卡拉|支付|扣款/.test(hit.cleanedPrompt);

        byPrompt.set(hit.cleanedPrompt, {
          id: `code:err:${hash}`,
          category: 'error_prompt',
          module: hit.inferredModule,
          terminal: '通用',
          title: `系统提示“${hit.cleanedPrompt}”的触发原因与处理`,
          triggerSignals: [hit.cleanedPrompt],
          systemFact: hit.isPopupAck
            ? `当触发该业务前置校验时，系统会弹出驻留提示“${hit.cleanedPrompt}”（需点击“我知道了”关闭）。`
            : `当不满足对应单据或档案状态条件时，系统会提示“${hit.cleanedPrompt}”。`,
          customerGuidance: '【待业务负责人审核填写对客操作指引，或标注直接转人工】',
          actionRisk: highRisk ? 'write_high_impact' : 'read_only',
          handoffCondition: highRisk ? '涉及资金、退费、医保或单据状态异常时，请保留原单转人工核实。' : undefined,
          sourceTrace: {
            repo: hit.repo,
            file: hit.file,
            line: hit.line,
            commit: hit.commit,
          },
          approved: false,
          reviewNote: alreadyMentioned
            ? `文档可能已部分覆盖；前置代码片段: ${hit.preconditionSnippet}`
            : `前置代码片段: ${hit.preconditionSnippet}`,
        });
      }
    }
  }

  const candidates = [...byPrompt.values()];
  await fs.mkdir(path.dirname(outCandidatesFile), { recursive: true });
  await fs.writeFile(outCandidatesFile, JSON.stringify({ generatedAt: new Date().toISOString(), facts: candidates }, null, 2), 'utf8');
  return candidates;
}

async function cli() {
  const { values } = parseArgs({
    options: {
      'repos-dir': { type: 'string' },
      out: { type: 'string' },
    },
  });
  const reposDir = path.resolve(values['repos-dir'] || process.env.CMS_REPOS_DIR || 'D:/cms-repos-readonly');
  const outFile = path.resolve(values.out || 'drafts/code-facts/candidates.json');
  const cards = await runJavaScan(reposDir, outFile);
  console.log(`[codekb:scan-java] 扫描目录: ${reposDir}`);
  console.log(`[codekb:scan-java] 提取去重候选报错事实卡 ${cards.length} 张 -> ${outFile}`);
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  cli().catch((err) => {
    console.error('[codekb:scan-java] 执行失败:', err);
    process.exitCode = 1;
  });
}

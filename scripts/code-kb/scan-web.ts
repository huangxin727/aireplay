import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { ALL_EXTRACTED_MENU_NODES } from '../../src/domain/generatedMenuTree.js';

export interface RawWebModalOrRuleFact {
  repo: string;
  commit?: string;
  file: string;
  line: number;
  kind: 'modal_title' | 'modal_prompt' | 'form_rule' | 'disabled_expr' | 'menu_item';
  label: string;
  detail?: string;
}

export interface WebScanOutput {
  scannedAt: string;
  reposDir: string;
  coverage: Array<{ repo: string; directory: string; commit?: string; files: number; facts: number }>;
  menuDrift: {
    missingInGeneratedTree: string[];
    removedFromSource: string[];
  };
  facts: RawWebModalOrRuleFact[];
}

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

async function walkTsFiles(dir: string, out: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkTsFiles(full, out);
    } else if (/\.(?:tsx|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const HAS_CJK_RE = /[\u4e00-\u9fff]{2,}/;

export function extractWebFactsFromSource(
  sourceCode: string,
  meta: { repo: string; file: string; commit?: string },
): RawWebModalOrRuleFact[] {
  const sf = ts.createSourceFile(meta.file, sourceCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const facts: RawWebModalOrRuleFact[] = [];
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const isMenuSourceFile = /(?:layout\/menu|pages\/index\/(?:stock|personal-center)|app\/\(tabs\)\/index)\.tsx?$/.test(
    meta.file.replace(/\\/g, '/'),
  );

  const visit = (node: ts.Node) => {
    // 1. JSX 属性提取：<Modal title="创建全量盘点" /> 或 <Button disabled={...}>发药</Button>
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      const attrName = node.name.text;
      if (attrName === 'title' && node.initializer && ts.isStringLiteral(node.initializer)) {
        const text = node.initializer.text.trim();
        if (HAS_CJK_RE.test(text)) {
          facts.push({
            ...meta,
            line: lineOf(node.getStart(sf)),
            kind: 'modal_title',
            label: text,
          });
        }
      } else if (attrName === 'disabled' && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const exprText = node.initializer.expression.getText(sf).replace(/\s+/g, ' ').trim();
        if (exprText && exprText !== 'true' && exprText !== 'false' && exprText.length <= 160) {
          let hostLabel = '';
          const jsxElem = node.parent?.parent;
          if (jsxElem && ts.isJsxOpeningElement(jsxElem) && ts.isJsxElement(jsxElem.parent)) {
            const inner = jsxElem.parent.children
              .map((c) => (ts.isJsxText(c) ? c.text.trim() : ''))
              .filter(Boolean)
              .join('');
            if (HAS_CJK_RE.test(inner)) hostLabel = inner;
          }
          if (hostLabel) {
            facts.push({
              ...meta,
              line: lineOf(node.getStart(sf)),
              kind: 'disabled_expr',
              label: hostLabel,
              detail: exprText,
            });
          }
        }
      }
    }

    // 2. 对象字面量属性提取：menu { label/title/name }, modal.confirm({ title, content }), rules [{ message }]
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      const propName = node.name.text;
      if (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)) {
        const val = node.initializer.text.trim();
        if (HAS_CJK_RE.test(val)) {
          if (propName === 'message' && val.length >= 4) {
            facts.push({
              ...meta,
              line: lineOf(node.getStart(sf)),
              kind: 'form_rule',
              label: val,
            });
          } else if ((propName === 'content' || propName === 'title') && val.length >= 6 && /确认|失败|不足|无法|不可|关闭|权限|未绑定/.test(val)) {
            facts.push({
              ...meta,
              line: lineOf(node.getStart(sf)),
              kind: 'modal_prompt',
              label: val,
            });
          } else if (isMenuSourceFile && (propName === 'label' || propName === 'title' || propName === 'name') && val.length <= 12) {
            facts.push({
              ...meta,
              line: lineOf(node.getStart(sf)),
              kind: 'menu_item',
              label: val,
            });
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return facts;
}

export async function runWebScan(reposDir: string, outFile: string): Promise<WebScanOutput> {
  const targets = [
    { repo: 'cms/web/cms-clinic-web', dir: path.join(reposDir, 'cms-clinic-web', 'apps', 'cms-clinic-web', 'src'), root: path.join(reposDir, 'cms-clinic-web') },
    { repo: 'cms/web/cms-clinic-web', dir: path.join(reposDir, 'cms-clinic-web', 'packages', 'clinic-print'), root: path.join(reposDir, 'cms-clinic-web') },
    { repo: 'cms/web/cms-clinic-rn', dir: path.join(reposDir, 'cms-clinic-rn', 'src'), root: path.join(reposDir, 'cms-clinic-rn') },
  ];

  const allFacts: RawWebModalOrRuleFact[] = [];
  const coverage: WebScanOutput['coverage'] = [];
  for (const target of targets) {
    const stat = await fs.stat(target.dir).catch(() => undefined);
    const commit = tryGetGitHead(target.root);
    const files = stat?.isDirectory() ? await walkTsFiles(target.dir) : [];
    const start = allFacts.length;
    for (const filePath of files) {
      const code = await fs.readFile(filePath, 'utf8').catch(() => '');
      if (!code) continue;
      const relFile = path.relative(target.root, filePath).replace(/\\/g, '/');
      allFacts.push(...extractWebFactsFromSource(code, { repo: target.repo, file: relFile, commit }));
    }
    coverage.push({repo: target.repo, directory: path.relative(target.root,target.dir).replaceAll('\\','/'),
      commit, files: files.length, facts: allFacts.length - start});
  }

  const discoveredMenus = new Set(allFacts.filter((f) => f.kind === 'menu_item').map((f) => f.label));
  const registeredMenus = new Set(ALL_EXTRACTED_MENU_NODES.map((n) => n.label));
  const missingInGeneratedTree = discoveredMenus.size > 0
    ? [...discoveredMenus].filter((m) => !registeredMenus.has(m))
    : [];
  const removedFromSource = discoveredMenus.size > 0
    ? [...registeredMenus].filter((m) => !discoveredMenus.has(m))
    : [];

  const output: WebScanOutput = {
    scannedAt: new Date().toISOString(),
    reposDir,
    coverage,
    menuDrift: { missingInGeneratedTree, removedFromSource },
    facts: allFacts,
  };

  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, JSON.stringify(output, null, 2), 'utf8');
  return output;
}

async function cli() {
  const { values } = parseArgs({
    options: {
      'repos-dir': { type: 'string' },
      out: { type: 'string' },
    },
  });
  const reposDir = path.resolve(values['repos-dir'] || process.env.CMS_REPOS_DIR || 'D:/cms-repos-readonly');
  const outFile = path.resolve(values.out || `drafts/code-facts/scans/web-${Date.now()}.json`);
  const res = await runWebScan(reposDir, outFile);
  for (const part of res.coverage) {
    console.log(`[codekb] ${part.repo}/${part.directory} @ ${part.commit ?? '版本未知'}：${part.files} 文件，${part.facts} 条候选`);
    if (!part.files) console.warn('[codekb] 此目录未扫描到源码，不能据此判断功能已移除。');
  }
  console.log(`[codekb:scan-web] 扫描目录: ${reposDir}`);
  console.log(`[codekb:scan-web] 提取前端事实 ${res.facts.length} 条 -> ${outFile}`);
  if (res.menuDrift.missingInGeneratedTree.length > 0) {
    console.warn(`[codekb:scan-web] 发现未同步到 generatedMenuTree.ts 的新菜单: ${res.menuDrift.missingInGeneratedTree.join('、')}`);
  }
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  cli().catch((err) => {
    console.error('[codekb:scan-web] 执行失败:', err);
    process.exitCode = 1;
  });
}

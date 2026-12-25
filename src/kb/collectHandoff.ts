import fsSync from 'node:fs';
import path from 'node:path';
import type { ApprovedPlaybookRecord } from './loader.js';

export interface CollectHandoffFlow {
  id: string;
  title: string;
  module: string;
  triggerKeywords: string[];
  excludeKeywords?: string[];
  requiredMaterials: string[];
  collectPrompt: string;
  handoffConfirmReply: string;
  materialSignals?: string[];
}

function cleanStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return Array.from(
    new Set(
      val
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  );
}

function isValidFlow(raw: unknown): raw is CollectHandoffFlow {
  if (!raw || typeof raw !== 'object') return false;
  const f = raw as Partial<CollectHandoffFlow>;
  return (
    typeof f.id === 'string' &&
    f.id.trim().length > 0 &&
    typeof f.title === 'string' &&
    f.title.trim().length > 0 &&
    typeof f.module === 'string' &&
    f.module.trim().length > 0 &&
    Array.isArray(f.triggerKeywords) &&
    f.triggerKeywords.some((k) => typeof k === 'string' && k.trim().length > 0) &&
    Array.isArray(f.requiredMaterials) &&
    f.requiredMaterials.some((m) => typeof m === 'string' && m.trim().length > 0) &&
    typeof f.collectPrompt === 'string' &&
    f.collectPrompt.trim().length > 0 &&
    typeof f.handoffConfirmReply === 'string' &&
    f.handoffConfirmReply.trim().length > 0
  );
}

function normalizeFlow(f: CollectHandoffFlow): CollectHandoffFlow {
  const excludeKeywords = cleanStringArray(f.excludeKeywords);
  const materialSignals = cleanStringArray(f.materialSignals);
  return {
    id: f.id.trim(),
    title: f.title.trim(),
    module: f.module.trim(),
    triggerKeywords: cleanStringArray(f.triggerKeywords),
    excludeKeywords: excludeKeywords.length > 0 ? excludeKeywords : undefined,
    requiredMaterials: cleanStringArray(f.requiredMaterials),
    collectPrompt: f.collectPrompt.trim(),
    handoffConfirmReply: f.handoffConfirmReply.trim(),
    materialSignals: materialSignals.length > 0 ? materialSignals : undefined,
  };
}

function playbookToCollectFlow(pb: Partial<ApprovedPlaybookRecord>): CollectHandoffFlow | null {
  if (pb.mode !== 'collect_then_handoff') return null;
  const id = typeof pb.id === 'string' ? pb.id.trim() : '';
  const title = typeof pb.title === 'string' ? pb.title.trim() : '';
  const mod = typeof pb.module === 'string' && pb.module.trim() ? pb.module.trim() : '其他';
  if (!id || !title) return null;

  const triggerKeywords = cleanStringArray([
    ...(pb.colloquialIntents ?? []),
    ...(pb.symptoms ?? []),
    title,
  ]);
  if (triggerKeywords.length === 0) return null;

  const requiredMaterials = cleanStringArray(
    pb.requiredMaterials && pb.requiredMaterials.length > 0
      ? pb.requiredMaterials
      : pb.preconditions && pb.preconditions.length > 0
        ? pb.preconditions
        : ['相关业务资料/截图或文件'],
  );

  const listText = requiredMaterials.map((m, i) => `${i + 1}. ${m}`).join('\n');
  const collectPrompt = `老师您好，办理「${title}」麻烦您先发一下以下资料哦：\n${listText}\n您发齐后我马上转给负责同事为您跟进处理~`;
  const handoffConfirmReply = `收到您发来的「${title}」资料啦，这边马上连同资料转给负责同事为您办理，请稍等哦~`;

  return {
    id,
    title,
    module: mod,
    triggerKeywords,
    requiredMaterials,
    collectPrompt,
    handoffConfirmReply,
  };
}

/**
 * 同步加载前置收料转人工流程：
 * 1. 读取 `<kbDir>/.collect-handoff-flows.json`（缺失或损坏时安全返回 `[]`）
 * 2. 自动合并 `<kbDir>/.approved-playbooks.json` 中 `mode === 'collect_then_handoff'` 的已审核 Playbook（按 `id` 去重）
 */
export function loadCollectHandoffFlows(kbDir: string): CollectHandoffFlow[] {
  const byId = new Map<string, CollectHandoffFlow>();

  const flowsPath = path.join(kbDir, '.collect-handoff-flows.json');
  try {
    if (fsSync.existsSync(flowsPath)) {
      const parsed = JSON.parse(fsSync.readFileSync(flowsPath, 'utf8')) as unknown;
      const rows: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { flows?: unknown[] }).flows)
          ? (parsed as { flows: unknown[] }).flows
          : [];
      for (const row of rows) {
        if (!isValidFlow(row)) continue;
        const norm = normalizeFlow(row);
        if (!byId.has(norm.id)) byId.set(norm.id, norm);
      }
    }
  } catch {
    // 缺失或损坏时静默降级
  }

  const playbooksPath = path.join(kbDir, '.approved-playbooks.json');
  try {
    if (fsSync.existsSync(playbooksPath)) {
      const parsed = JSON.parse(fsSync.readFileSync(playbooksPath, 'utf8')) as unknown;
      const rows: unknown[] = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { playbooks?: unknown[] }).playbooks)
          ? (parsed as { playbooks: unknown[] }).playbooks
          : [];
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const converted = playbookToCollectFlow(row as Partial<ApprovedPlaybookRecord>);
        if (converted && !byId.has(converted.id)) {
          byId.set(converted.id, converted);
        }
      }
    }
  } catch {
    // 静默忽略
  }

  return Array.from(byId.values());
}

/**
 * 精准匹配前置收料流程：命中 `triggerKeywords` 且严格排除 `excludeKeywords`。
 */
export function matchCollectHandoffFlow(text: string, flows: CollectHandoffFlow[]): CollectHandoffFlow | null {
  const normalized = (text ?? '').normalize('NFKC').trim().toLowerCase();
  if (!normalized || !Array.isArray(flows) || flows.length === 0) return null;

  for (const flow of flows) {
    if (!flow || !Array.isArray(flow.triggerKeywords)) continue;
    const excluded = (flow.excludeKeywords ?? []).some((kw) => {
      const k = kw.trim().toLowerCase();
      return Boolean(k) && normalized.includes(k);
    });
    if (excluded) continue;

    const triggered = flow.triggerKeywords.some((kw) => {
      const k = kw.trim().toLowerCase();
      return Boolean(k) && normalized.includes(k);
    });
    if (triggered) return flow;
  }

  return null;
}

const FILE_PLACEHOLDER_RE = /\[客户发送了文件\]|\[客户发送了图片|\[发送了文件\]/;
const PHONE_RE = /(?<!\d)1[3-9]\d(?:[\s-]?\d{4}){2}(?!\d)/;
const TAX_ID_RE = /(?<![a-z0-9])(?:9[123]\d{15,16}[0-9a-z]|\d{15,20})(?![a-z0-9])/i;
const ID_CARD_RE = /(?<!\d)[1-9]\d{5}(?:(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dxX])(?!\d)/;
const BANK_OR_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|(?:开户行|银行账号|账号)[：:\s]*\S{4,}/;
const SUBMIT_PHRASE_RE =
  /发过去了|发给您了|发给你了|已经?发了?|发好了|这是资料|资料如下|信息如下|开票信息[：:\s]|麻烦提交|帮我开一下|请查收|附件已发|表格发了|文件发了|这是表格|发过来了|发完了/;

/**
 * 判断客户当前轮次是否已提交办理所需资料。
 */
export function hasSubmittedMaterials(params: {
  text: string;
  hasImages?: boolean;
  flow: CollectHandoffFlow;
}): boolean {
  if (params.hasImages === true) return true;

  const raw = (params.text ?? '').normalize('NFKC').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();

  if (FILE_PLACEHOLDER_RE.test(raw)) return true;
  if (PHONE_RE.test(raw)) return true;
  if (ID_CARD_RE.test(raw)) return true;
  if (TAX_ID_RE.test(raw)) return true;
  if (BANK_OR_EMAIL_RE.test(raw)) return true;
  if (SUBMIT_PHRASE_RE.test(raw)) return true;

  if (Array.isArray(params.flow?.materialSignals) && params.flow.materialSignals.length > 0) {
    // 命中专属资料信号词时，避免把首轮纯提问“开发票需要开票信息吗”误判为已提交：
    // 若同时带有冒号/换行/实体长度信息，或非纯疑问句，即视为已提交资料
    const hitSignal = params.flow.materialSignals.some((sig) => {
      const s = sig.trim().toLowerCase();
      return Boolean(s) && lower.includes(s);
    });
    if (hitSignal) {
      const isPureAsk =
        /[?？吗呢]$/.test(raw) && !/[:：\n\d]/.test(raw) && raw.length <= 24;
      if (!isPureAsk) return true;
    }
  }

  return false;
}

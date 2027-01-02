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

const BUILTIN_FLOW_EXCLUSIONS: Readonly<Record<string, RegExp>> = {
  mashang_onboarding_assist:
    /驳回|注册.{0,8}退回|入驻.{0,6}退回|未通过|没通过|不通过|审核失败|入驻失败|冲突|有影响|会影响|其他系统|别的系统|其他软件|别的软件|换系统/,
};

/**
 * 精准匹配前置收料流程：命中 `triggerKeywords` 且严格排除内置护栏与 `excludeKeywords`。
 */
export function matchCollectHandoffFlow(text: string, flows: CollectHandoffFlow[]): CollectHandoffFlow | null {
  const normalized = (text ?? '').normalize('NFKC').trim().toLowerCase();
  if (!normalized || !Array.isArray(flows) || flows.length === 0) return null;

  for (const flow of flows) {
    if (!flow || !Array.isArray(flow.triggerKeywords)) continue;
    // R01 对接概念咨询不能触发卫健资料收集。
    if (/追[溯塑朔索]码/.test(normalized) && /卫健/.test(normalized) && /是不是|是.{0,6}吗|区别/.test(normalized)) continue;
    if (flow.id==='mashang_onboarding_assist' && /^(?:请问|您好|你好)?[，,]?(?:需要)?申请[码马]上放心[。?？]*$/.test(normalized)) continue;
    if (BUILTIN_FLOW_EXCLUSIONS[flow.id]?.test(normalized)) continue;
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
// 仅保存匹配到的字段名，凭据值及原件留在七鱼。附件内容一律待人工核验。
export function collectProgress(flow: CollectHandoffFlow, input: string, hasImage: boolean, previous: string[] = []) {
  const text = input.normalize('NFKC').trim();
  const attachment = hasImage || FILE_PLACEHOLDER_RE.test(text);
  const fields = new Set(previous);
  const labelled = (field: RegExp) => {
    const value=text.match(field)?.[1]?.trim();
    return value && !/怎么|如何|哪个|什么|哪里|需要|没有|不知道|[?吗呢]|^(?:是|填|写|发|要|找)/.test(value);
  };
  if (attachment) fields.add('attachment');
  if (PHONE_RE.test(text) && !/(?:错了|不是这个|别用)/.test(text)) fields.add('mobile');
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text)) fields.add('email');
  if (labelled(/(?:抬头|公司名称|诊所名称|单位名称|名称)[:\s]*(?:是|为)?([^,;。\n]{2,60})/))
    fields.add('title');
  if (/(?:税号|纳税人识别号|信用代码)[:\s]*(?:是|为)?[A-Z0-9]{15,20}(?![A-Z0-9])/i.test(text)) fields.add('tax');
  if (labelled(/(?:注册地址|地址)[:\s]*([^,;。\n]{4,80})/)) fields.add('address');
  if (/(?:地址电话|单位电话|联系电话|电话|座机)[:\s]*[\d-]{7,16}/.test(text)) fields.add('phone');
  if (labelled(/开户行[:\s]*([^,;。\n]{3,60})/)) fields.add('bank');
  if (/(?:银行账号|账号|卡号)[:\s]*\d{8,24}(?!\d)/.test(text)) fields.add('account');
  if (attachment && /营业执照|许可证|备案证|证件/.test(text)) fields.add('certificate');
  const confirmed = (label: string) => {
    if (/开户行|银行账号/.test(label)) return fields.has('bank') && fields.has('account');
    if (/地址/.test(label)) return fields.has('address') && fields.has('phone');
    if (/税号|识别号/.test(label)) return fields.has('tax');
    if (/公司|诊所名称|抬头/.test(label)) return fields.has('title');
    if (/邮箱/.test(label)) return fields.has('email') || (/手机/.test(label) && fields.has('mobile'));
    if (/手机/.test(label)) return fields.has('mobile');
    if (/证件|许可证|备案证/.test(label)) return fields.has('certificate');
    return false;
  };
  return {
    fields:[...fields],
    received:flow.requiredMaterials.filter(confirmed),
    missing:flow.requiredMaterials.filter(m=>!confirmed(m)),
    pending:fields.has('attachment') || /(?:资料|文件|表格|附件)(?:已经|已)?发(?:了|完|过去)|请查收|已发齐|发完了/.test(text),
  };
}

export function hasSubmittedMaterials(params:{text:string;hasImages?:boolean;flow:CollectHandoffFlow}) {
  const result=collectProgress(params.flow,params.text,Boolean(params.hasImages));
  return !result.pending && !result.missing.length;
}

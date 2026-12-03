import {
  calculateContextTokens,
  estimateTokens as piEstimateTokens,
  findCutPoint,
  sessionEntryToContextMessages,
  type SessionBoundaryDraft,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";

const MACHINE_USER_PREFIX =
  /^(?:Context handoff \(|Delegated task \S+ (?:reached a terminal state|(?:\(.+?\) )?(?:in child thread \S+ )?\[[a-z_]+\])|Background job [0-9a-f]{6,} \[|\[note-context\]|\[pi-curate\]|Attached image\(s\) from tool result:)/;
const ELASTIC_MIN_RATIO = 0.75;
const ELASTIC_MAX_RATIO = 1.4;

export function windowStartIndex(context: readonly SessionEntry[]): number {
  return context[0]?.type === "compaction" ? 1 : 0;
}

export function cutAt(s: string, i: number): number {
  const c = s.charCodeAt(i - 1);
  return i > 0 && i < s.length && c >= 0xd800 && c <= 0xdbff ? i - 1 : i;
}

/**
 * Deterministic multi-script token estimator used for all hard validation gates
 * and [rewrite only] tagging (Latin/ASCII ~3.5 chars/t, CJK/Hangul/Kana/Fullwidth 1t/char,
 * Supplementary CJK ideographs 3t/char).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let dense = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x20000 && cp <= 0x3ffff) {
      dense += 3;
    } else if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0x1100 && cp <= 0x11ff) ||
      (cp >= 0x3130 && cp <= 0x318f) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef)
    ) {
      dense += 1;
    } else {
      other += 1;
    }
  }
  return dense + Math.ceil(other / 3.5);
}

/**
 * Truncate text via binary search under estimateTextTokens so any script (including
 * pure CJK/Hangul/supplementary ideographs) strictly fits within maxTokens.
 */
export function truncateToTokenBudget(text: string, maxTokens: number, suffix = "… (truncated)"): string {
  if (maxTokens <= 0) return "";
  if (estimateTextTokens(text) <= maxTokens) return text;
  const suffixTokens = estimateTextTokens(suffix);
  if (suffixTokens >= maxTokens) {
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const cut = cutAt(text, mid);
      if (estimateTextTokens(text.slice(0, cut)) <= maxTokens) lo = mid;
      else hi = mid - 1;
    }
    return text.slice(0, cutAt(text, lo));
  }
  const budget = maxTokens - suffixTokens;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const cut = cutAt(text, mid);
    if (estimateTextTokens(text.slice(0, cut)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, cutAt(text, lo))}${suffix}`;
}

export function isExcludedContextMessage(m: unknown): boolean {
  if (!m || typeof m !== "object") return true;
  const rec = m as { role?: unknown; excludeFromContext?: unknown };
  if (rec.role === "system") return true;
  if (rec.role === "bashExecution" && rec.excludeFromContext === true) return true;
  return false;
}

export function safeEstimateTokens(m: Parameters<typeof piEstimateTokens>[0]): number {
  try {
    return piEstimateTokens(m);
  } catch {
    return 0;
  }
}

export function collectContextEdits(
  entries: readonly SessionEntry[],
  boundaryDrafts: readonly SessionBoundaryDraft[] = [],
): Map<string, { content: unknown } | null> {
  const edits = new Map<string, { content: unknown } | null>();
  for (const e of entries) {
    const rec = e as unknown as { type?: unknown; targetId?: unknown; replacement?: { content: unknown } | null };
    if (rec.type === "context_edit" && typeof rec.targetId === "string") {
      edits.set(rec.targetId, rec.replacement ?? null);
    }
  }
  for (const d of boundaryDrafts) {
    if (d.type === "context_edit" && typeof d.targetId === "string") {
      edits.set(d.targetId, (d.replacement as { content: unknown } | null) ?? null);
    }
  }
  return edits;
}

export function effectiveContextMessages(
  entry: SessionEntry,
  edits: ReadonlyMap<string, { content: unknown } | null>,
): ReturnType<typeof sessionEntryToContextMessages> {
  if (edits.has(entry.id)) {
    const rep = edits.get(entry.id);
    if (rep == null) return [];
    const base = sessionEntryToContextMessages(entry);
    return base
      .filter((m) => !isExcludedContextMessage(m))
      .map((m) => ({ ...(m as object), content: rep.content } as (typeof base)[number]));
  }
  return sessionEntryToContextMessages(entry).filter((m) => !isExcludedContextMessage(m));
}

function estimateRawMessageMultiScript(m: unknown): number {
  if (!m || typeof m !== "object") return 0;
  const rec = m as Record<string, unknown>;
  const role = rec["role"];
  if (role === "system") {
    let total = 0;
    if (typeof rec["content"] === "string") total += estimateTextTokens(rec["content"]);
    if (rec["sections"] && typeof rec["sections"] === "object") {
      for (const v of Object.values(rec["sections"] as Record<string, unknown>)) {
        if (typeof v === "string") total += estimateTextTokens(v);
      }
    }
    if (rec["toolsAdded"]) {
      try {
        total += estimateTextTokens(JSON.stringify(rec["toolsAdded"]));
      } catch {}
    }
    return total;
  }
  const content = rec["content"];
  if (typeof content === "string") return estimateTextTokens(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p["type"] === "text" && typeof p["text"] === "string") total += estimateTextTokens(p["text"]);
      else if (p["type"] === "thinking" && typeof p["thinking"] === "string") total += estimateTextTokens(p["thinking"]);
      else if (p["type"] === "toolCall") {
        total += estimateTextTokens(String(p["name"] ?? ""));
        try {
          total += estimateTextTokens(JSON.stringify(p["arguments"] ?? {}));
        } catch {}
      } else if (p["type"] === "image") {
        total += 1_200;
      }
    }
    return total;
  }
  if (role === "bashExecution") {
    return estimateTextTokens(`${String(rec["command"] ?? "")}\n${String(rec["output"] ?? "")}`);
  }
  return 0;
}

/**
 * Live same-model calibration factor computed on demand at outline / reclaim time.
 * Compares the latest assistant message's real provider usage (from the SAME provider+model)
 * against the full estimated context at that exact point (including system prompt & tools overhead).
 * Falls back to 1.0 when switching models with no sample yet or when system overhead is unknown.
 */
export function computeSameModelCalibration(params: {
  context: readonly SessionEntry[];
  activeProvider?: string;
  activeModelId?: string;
  systemOverheadTokens?: number | null;
  hasUnpersistedSystemAugment?: boolean;
}): { factor: number; calibrated: boolean } {
  const { context, activeProvider, activeModelId, systemOverheadTokens, hasUnpersistedSystemAugment } = params;
  if (!activeProvider || !activeModelId || hasUnpersistedSystemAugment) return { factor: 1, calibrated: false };

  // Find latest assistant entry in active context matching the current provider+model with non-zero usage.
  let anchorIdx = -1;
  let realTotal = 0;
  for (let i = context.length - 1; i >= 0; i--) {
    const e = context[i]!;
    if (e.type !== "message" || e.message.role !== "assistant") continue;
    const m = e.message as unknown as {
      provider?: string;
      model?: string;
      usage?: Parameters<typeof calculateContextTokens>[0];
      stopReason?: string;
    };
    if (m.provider !== activeProvider || m.model !== activeModelId) continue;
    if (m.stopReason === "error" || m.stopReason === "aborted") continue;
    if (!m.usage) continue;
    const tok = calculateContextTokens(m.usage);
    if (tok > 0) {
      anchorIdx = i;
      realTotal = tok;
      break;
    }
  }
  if (anchorIdx < 0 || realTotal <= 0) return { factor: 1, calibrated: false };

  // Apply only context_edits that existed at or before the sampled assistant turn so later edits cannot skew the ratio.
  const edits = collectContextEdits(context.slice(0, anchorIdx + 1));

  // Check whether system prompt + tool schema overhead is present in context or passed explicitly.
  let hasSystemInContext = false;
  let estTotal = 0;
  for (let i = 0; i <= anchorIdx; i++) {
    const e = context[i]!;
    if (e.type === "message" && e.message.role === "system") {
      hasSystemInContext = true;
      estTotal += estimateRawMessageMultiScript(e.message);
      continue;
    }
    if (e.type === "compaction") {
      estTotal += estimateTextTokens(e.summary);
      const sm = (e as unknown as { systemMessage?: unknown }).systemMessage;
      if (sm && typeof sm === "object") {
        hasSystemInContext = true;
        estTotal += estimateRawMessageMultiScript(sm);
      }
      continue;
    }
    for (const m of effectiveContextMessages(e, edits)) {
      estTotal += estimateRawMessageMultiScript(m);
    }
  }

  if (!hasSystemInContext) {
    if (typeof systemOverheadTokens !== "number" || systemOverheadTokens <= 0) {
      // Cannot separate fixed system/tool overhead from conversation entries: do not inflate item estimates.
      return { factor: 1, calibrated: false };
    }
    estTotal += systemOverheadTokens;
  }

  if (estTotal < 200) return { factor: 1, calibrated: false };
  const rawFactor = realTotal / estTotal;
  const clamped = Math.min(2.5, Math.max(0.5, rawFactor));
  return { factor: clamped, calibrated: true };
}

export function isGenuineUserEntry(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "user") return false;
  const content = (entry.message as { content?: unknown }).content;
  if (typeof content === "string") {
    const trimmed = content.trimStart();
    return Boolean(trimmed) && !MACHINE_USER_PREFIX.test(trimmed);
  }
  if (!Array.isArray(content) || content.length === 0) return false;
  const text = content
    .map((p) =>
      p && typeof p === "object" && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string"
        ? (p as { text: string }).text
        : "",
    )
    .join("\n");
  const trimmed = text.trimStart();
  if (trimmed) return !MACHINE_USER_PREFIX.test(trimmed);
  return content.some((p) => p && typeof p === "object" && (p as { type?: unknown }).type === "image");
}

function firstEffectiveIndexAtOrAfter(
  entries: readonly SessionEntry[],
  from: number,
  edits: ReadonlyMap<string, { content: unknown } | null>,
): number {
  for (let i = from; i < entries.length; i++) {
    if (effectiveContextMessages(entries[i]!, edits).length > 0) return i;
  }
  return -1;
}

export interface CutProjection {
  firstKeptEntryId: string | null;
  firstKeptIndex: number;
  start: number;
}

/** Elastic topic-boundary cut — used for mechanical fallback when model curation did not complete. */
export function projectCut(
  context: readonly SessionEntry[],
  keepRecentTokens: number,
  boundaryDrafts: readonly SessionBoundaryDraft[] = [],
): CutProjection {
  const start = windowStartIndex(context);
  if (start >= context.length) return { firstKeptEntryId: null, firstKeptIndex: start, start };
  const entries = context as SessionEntry[];
  const cut = findCutPoint(entries, start, entries.length, keepRecentTokens);
  let idx = cut.firstKeptEntryIndex;

  if (keepRecentTokens > 0 && idx > start && idx < entries.length) {
    const edits = collectContextEdits(entries, boundaryDrafts);
    const firstDroppableIdx = firstEffectiveIndexAtOrAfter(entries, start, edits);
    const cutOmitted = edits.get(entries[idx]!.id) === null;
    const effectiveIdx = firstEffectiveIndexAtOrAfter(entries, idx, edits);
    const effectiveAtCut = effectiveIdx >= 0 ? entries[effectiveIdx] : undefined;

    if (cutOmitted || !effectiveAtCut || !isGenuineUserEntry(effectiveAtCut)) {
      const minKeep = Math.floor(keepRecentTokens * ELASTIC_MIN_RATIO);
      const maxKeep = Math.ceil(keepRecentTokens * ELASTIC_MAX_RATIO);
      const suffix = new Array<number>(entries.length + 1).fill(0);
      for (let i = entries.length - 1; i >= start; i--) {
        let tok = 0;
        for (const m of effectiveContextMessages(entries[i]!, edits)) tok += safeEstimateTokens(m);
        suffix[i] = suffix[i + 1]! + tok;
      }
      let bestIdx = -1;
      let bestDist = Infinity;
      if (firstDroppableIdx >= 0) {
        for (let i = Math.max(start + 1, firstDroppableIdx + 1); i < entries.length; i++) {
          if (!isGenuineUserEntry(entries[i]!)) continue;
          if (edits.get(entries[i]!.id) === null) continue;
          const kept = suffix[i]!;
          if (kept < minKeep || kept > maxKeep) continue;
          const dist = Math.abs(kept - keepRecentTokens);
          if (dist < bestDist || (dist === bestDist && i > bestIdx)) {
            bestDist = dist;
            bestIdx = i;
          }
        }
      }
      if (bestIdx >= 0) {
        idx = bestIdx;
      } else if (cutOmitted && effectiveIdx > start && firstDroppableIdx >= 0 && effectiveIdx > firstDroppableIdx) {
        idx = effectiveIdx;
      }
    }
  }

  const first = entries[idx];
  return { firstKeptEntryId: first?.id ?? null, firstKeptIndex: idx, start };
}

export function hasDroppableContext(
  entries: readonly SessionEntry[],
  from: number,
  to: number,
  edits: ReadonlyMap<string, { content: unknown } | null> = collectContextEdits(entries),
): boolean {
  for (let i = from; i < to; i++) {
    if (effectiveContextMessages(entries[i]!, edits).length > 0) return true;
  }
  return false;
}

export function estimateRangeMultiScript(
  entries: readonly SessionEntry[],
  from: number,
  to: number,
  calibrationFactor = 1,
): number {
  let total = 0;
  const edits = collectContextEdits(entries);
  for (let i = from; i < to; i++) {
    for (const m of effectiveContextMessages(entries[i]!, edits)) {
      total += estimateRawMessageMultiScript(m);
    }
  }
  return Math.round(total * calibrationFactor);
}

/** Return entries in `[windowStart, cutoffIndex]` (inclusive of cutoffId). */
export function entriesThroughCutoff(
  context: readonly SessionEntry[],
  cutoffId: string | null,
): SessionEntry[] {
  const start = windowStartIndex(context);
  if (cutoffId === null) return [];
  const end = context.findIndex((e) => e.id === cutoffId);
  if (end < start) return [];
  return context.slice(start, end + 1);
}
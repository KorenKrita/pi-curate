import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const CURATE_KIND = "pi-curate/rollover";
export type RolloverReason = "model" | "user" | "host" | "fallback";
export interface HandoffSection { name: string; body: string; window: number }
export interface CuratedItem {
  id: string;
  kind: "verbatim" | "rewrite";
  label: string;
  body: string;
  sources: string[];
  window: number;
  imageCount?: number;
}
export interface CurateDetails {
  kind: typeof CURATE_KIND;
  version: 1;
  window: number;
  reason: RolloverReason;
  curated: boolean;
  sections: HandoffSection[];
  items: CuratedItem[];
}
export interface ImageBlock { type: "image"; data: string; mimeType: string }

export const DEFAULT_CONFIG = {
  enabled: true,
  maxHandoffTokens: 32_000,
  maxKeepItemTokens: 2_000,
  reminderThresholdTokens: 480_000,
  fallbackThresholdTokens: 840_000,
  minReclaimTokens: 120_000,
  historyReadMaxChars: 12_000,
  idleTidyEnabled: false,
  idleTidyAfterMinutes: 25,
  idleTidyMinContextTokens: 250_000,
  idleTidyMinReclaimTokens: 180_000,
  externalCompactionModels: [] as string[],
  excludeCustomTypes: ["day-pulse"] as string[],
};
export type CurateConfig = typeof DEFAULT_CONFIG;

const SECTION_RE = /^[\p{L}\p{N}_ .-]{1,48}$/u;

export function agentDirOf(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["HOME"] || homedir();
  const dir = env["PI_CODING_AGENT_DIR"];
  if (!dir) return join(home, ".pi", "agent");
  if (dir === "~") return home;
  return dir.startsWith("~/") || (process.platform === "win32" && dir.startsWith("~\\")) ? join(home, dir.slice(2)) : dir;
}

function readJson(path: string): Record<string, unknown> {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CurateConfig {
  const raw = readJson(join(agentDirOf(env), "pi-curate.json"));
  const cfg: CurateConfig = { ...DEFAULT_CONFIG, excludeCustomTypes: [...DEFAULT_CONFIG.excludeCustomTypes], externalCompactionModels: [] };
  for (const key of Object.keys(DEFAULT_CONFIG) as (keyof CurateConfig)[]) {
    const v = raw[key];
    const target = cfg as unknown as Record<string, unknown>;
    if (typeof DEFAULT_CONFIG[key] === "boolean" && typeof v === "boolean") target[key] = v;
    else if (typeof DEFAULT_CONFIG[key] === "number" && typeof v === "number" && Number.isFinite(v) && v >= 0) target[key] = v;
    else if (Array.isArray(DEFAULT_CONFIG[key]) && Array.isArray(v)) {
      target[key] = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    }
  }
  if (cfg.maxHandoffTokens < 1_024) cfg.maxHandoffTokens = DEFAULT_CONFIG.maxHandoffTokens;
  if (cfg.idleTidyAfterMinutes < 1 || cfg.idleTidyAfterMinutes * 60_000 > 2_147_483_647) cfg.idleTidyAfterMinutes = 25;
  return cfg;
}

export function readCompactionSettings(env: NodeJS.ProcessEnv = process.env): { keepRecentTokens: number; reserveTokens: number } {
  const c = (readJson(join(agentDirOf(env), "settings.json"))["compaction"] ?? {}) as Record<string, unknown>;
  return {
    keepRecentTokens: typeof c["keepRecentTokens"] === "number" && c["keepRecentTokens"] >= 0 ? c["keepRecentTokens"] : 20_000,
    reserveTokens: typeof c["reserveTokens"] === "number" && c["reserveTokens"] >= 0 ? c["reserveTokens"] : 16_384,
  };
}

export function estimateTokens(text: string): number {
  let cjk = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 0x2e80) cjk++;
  return Math.ceil(cjk * 1.5 + (text.length - cjk) / 4);
}

export function truncateTokens(text: string, maxTokens: number, suffix = "…"): string {
  if (maxTokens <= 0) return "";
  if (estimateTokens(text) <= maxTokens) return text;
  if (estimateTokens(suffix) > maxTokens) return "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid) + suffix) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + suffix;
}

export function resolveThresholds(physicalWindow: number, reserveTokens: number, cfg: CurateConfig): { reminder: number; fallback: number } {
  if (!Number.isFinite(physicalWindow) || physicalWindow <= 0) return { reminder: 0, fallback: 0 };
  const effReserve = Math.min(Math.max(0, reserveTokens), Math.floor(physicalWindow * 0.25));
  const safety = Math.min(8_000, Math.floor(physicalWindow * 0.1));
  const fallback = Math.min(cfg.fallbackThresholdTokens, Math.max(1, physicalWindow - effReserve - safety));
  const gap = Math.max(1_000, Math.min(24_000, Math.floor(fallback * 0.15)));
  return { reminder: Math.min(cfg.reminderThresholdTokens, Math.max(0, fallback - gap)), fallback };
}

export const isCurateDetails = (d: unknown): d is CurateDetails =>
  Boolean(d && typeof d === "object" && (d as { kind?: unknown }).kind === CURATE_KIND);

/** Static fallback detector for persisted codemode calls (when live tool_execution tracking is absent, e.g. after restart). */
export function isPureCodemodeCurateArgs(args: unknown): boolean {
  const rec = args && typeof args === "object" ? (args as { code?: unknown }) : null;
  if (!rec || typeof rec.code !== "string") return false;
  const code = rec.code.trim();
  if (!/\b(?:new_context|history)\s*\(/.test(code)) return false;
  // Never treat cells that perform file/shell/other tool side effects as pure curate protocol calls.
  if (/\b(?:read|edit|write|modify|trash|grep|find|ffind|mcp|ask|advisor)\b|\$\s*[(`]/.test(code)) return false;
  return true;
}

export function extractText(
  content: unknown,
  opts?: { excludeCurateCalls?: boolean; excludedCallIds?: ReadonlySet<string>; maxToolArgs?: number },
): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const excludeCalls = opts?.excludeCurateCalls ?? false;
  const excludedIds = opts?.excludedCallIds;
  const maxArgs = opts?.maxToolArgs;
  return content
    .map((p) => {
      if (!p || typeof p !== "object") return "";
      const b = p as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") return b.text;
      if (b.type === "toolCall" && typeof b.name === "string") {
        const callId = typeof b.id === "string" ? b.id : "";
        if (excludeCalls) {
          if (b.name === "new_context" || b.name === "history") return "";
          if (callId && excludedIds?.has(callId)) return "";
          if (b.name === "codemode" && isPureCodemodeCurateArgs(b.arguments)) return "";
        }
        const rawArgs = JSON.stringify(b.arguments ?? {});
        const renderedArgs = maxArgs !== undefined && rawArgs.length > maxArgs ? `${rawArgs.slice(0, maxArgs)}…` : rawArgs;
        return `[toolCall:${b.name}] ${renderedArgs}`;
      }
      return b.type === "image" ? "[image]" : "";
    })
    .filter(Boolean)
    .join("\n");
}

export function extractImages(content: unknown): ImageBlock[] {
  if (!Array.isArray(content)) return [];
  return content.filter(
    (p): p is ImageBlock =>
      Boolean(p && typeof p === "object" && (p as ImageBlock).type === "image" && typeof (p as ImageBlock).data === "string" && typeof (p as ImageBlock).mimeType === "string"),
  );
}

export const entryImages = (e: SessionEntry): ImageBlock[] =>
  e.type === "message"
    ? extractImages((e.message as { content?: unknown }).content)
    : e.type === "custom_message"
      ? extractImages(e.content)
      : [];

export const entryText = (
  e: SessionEntry,
  opts?: { excludeCurateCalls?: boolean; excludedCallIds?: ReadonlySet<string>; maxToolArgs?: number },
): string =>
  e.type === "message"
    ? extractText((e.message as { content?: unknown }).content, opts)
    : e.type === "custom_message"
      ? extractText(e.content, opts)
      : e.type === "compaction"
        ? e.summary
        : "";

export const entryRole = (e: SessionEntry): string => {
  if (e.type !== "message") return e.type === "custom_message" ? `custom:${e.customType}` : e.type;
  const m = e.message as { role: string; toolName?: string };
  return m.role === "toolResult" ? `tool:${m.toolName ?? "result"}` : m.role;
};

export function isExcludedCustom(e: SessionEntry, excludeTypes: readonly string[]): boolean {
  if (e.type !== "custom_message") return false;
  const k = (e.details as { piKind?: unknown } | undefined)?.piKind;
  return k === "heartbeat" || k === "protocol" || k === "rollover" || e.customType.startsWith("pi-curate/") || e.customType.startsWith("note-context/") || excludeTypes.includes(e.customType);
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const SKILL_BLOCK_RE = /^<skill\b(?=[^>]*\bname="([^"]+)")(?=[^>]*\blocation="[^"]+")[^>]*>(?:\r?\n[\s\S]*?)?\r?\n<\/skill>(?=\r?\n|$)/gm;

export function foldSkillBlocks(text: string): string {
  return text.replace(SKILL_BLOCK_RE, "[skill: $1]");
}

const firstLine = (s: string, max = 90) => {
  const lines = s.split("\n").map((x) => x.trim()).filter(Boolean);
  const l = lines.find((x) => !/^\[skill: [^\]]+\]$/.test(x)) ?? lines[0] ?? "";
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};
const headTailPreview = (s: string, head = 240, tail = 160): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  if (flat.length <= head + tail + 5) return flat;
  return `${flat.slice(0, head)} … ${flat.slice(-tail)}`;
};

export function findToolOwner(entries: readonly SessionEntry[], tr: SessionEntry): SessionEntry | undefined {
  if (tr.type !== "message" || tr.message.role !== "toolResult") return undefined;
  const callId = (tr.message as { toolCallId?: string }).toolCallId;
  if (!callId) return undefined;
  const end = entries.findIndex((e) => e.id === tr.id);
  for (let i = (end >= 0 ? end : entries.length) - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content)) {
      if (e.message.content.some((p) => p && typeof p === "object" && (p as { type?: unknown; id?: unknown }).type === "toolCall" && (p as { id?: unknown }).id === callId)) return e;
    }
  }
  return undefined;
}

export function isCodemodeCurateResult(
  entries: readonly SessionEntry[],
  tr: SessionEntry,
  pureCurateCallIds?: ReadonlySet<string>,
  mixedBusinessCallIds?: ReadonlySet<string>,
): boolean {
  if (tr.type !== "message" || tr.message.role !== "toolResult" || tr.message.toolName !== "codemode") return false;
  const callId = (tr.message as { toolCallId?: string }).toolCallId ?? "";
  if (callId && mixedBusinessCallIds?.has(callId)) return false;
  if (callId && pureCurateCallIds?.has(callId)) return true;
  const details = (tr.message as { details?: { terminalControl?: unknown; touchedPaths?: unknown[]; facts?: { edits?: unknown[]; writes?: unknown[]; commands?: unknown[] } } }).details;
  if (Array.isArray(details?.touchedPaths) && details.touchedPaths.length > 0) return false;
  if (details?.terminalControl === "new_context") return true;
  const owner = findToolOwner(entries, tr);
  if (!owner || owner.type !== "message" || owner.message.role !== "assistant" || !Array.isArray(owner.message.content)) return false;
  const tc = owner.message.content.find((p) => p.type === "toolCall" && p.id === callId);
  if (!tc || tc.type !== "toolCall" || tc.name !== "codemode") return false;
  return isPureCodemodeCurateArgs(tc.arguments);
}

export function buildHandoff(params: {
  window: number;
  reason: RolloverReason;
  context: readonly SessionEntry[];
  branch?: readonly SessionEntry[];
  excludeTypes: readonly string[];
  excludeEntryId?: string | null;
  pureCurateCallIds?: ReadonlySet<string>;
  mixedBusinessCallIds?: ReadonlySet<string>;
  maxHandoffTokens: number;
  maxKeepItemTokens?: number;
  codemodeVarsLine?: string | null;
  keepSections?: readonly string[];
  sections?: Record<string, string>;
  keep?: readonly string[];
  rewrites?: readonly { id?: string; label: string; body: string; anchors?: readonly string[] }[];
}): { ok: true; sections: HandoffSection[]; items: CuratedItem[]; summary: string } | { ok: false; errors: string[] } {
  const prev = params.context[0]?.type === "compaction" && isCurateDetails(params.context[0].details) ? params.context[0].details : null;
  const inhSec = new Map((prev?.sections ?? []).map((s) => [s.name, s]));
  const inhItem = new Map((prev?.items ?? []).map((it) => [it.id, it]));
  const fullBranch = params.branch ?? params.context;
  const branchById = new Map(fullBranch.map((e) => [e.id, e]));

  const textOpts = { excludeCurateCalls: true, excludedCallIds: params.pureCurateCallIds };
  const indexed = params.context
    .filter((e) => {
      if (e.type === "compaction" || e.id === params.excludeEntryId || isExcludedCustom(e, params.excludeTypes)) return false;
      if (e.type === "message") {
        const m = e.message as { role: string; toolName?: string };
        if (m.role === "toolResult" && (m.toolName === "new_context" || m.toolName === "history" || isCodemodeCurateResult(params.context, e, params.pureCurateCallIds, params.mixedBusinessCallIds))) {
          return false;
        }
      }
      return entryText(e, textOpts).trim().length > 0;
    })
    .map((e) => {
      const text = entryText(e, textOpts);
      return { e, role: entryRole(e), text, normText: norm(text) };
    });

  const errors: string[] = [];
  const nextWin = params.window + 1;
  const secMap = new Map<string, HandoffSection>();
  for (const name of params.keepSections ?? []) {
    const s = inhSec.get(name);
    if (!s) errors.push(`keepSections: unknown inherited section "${name}"`);
    else secMap.set(name, s);
  }
  for (const [rawName, rawBody] of Object.entries(params.sections ?? {})) {
    const name = rawName.trim();
    if (!SECTION_RE.test(name)) {
      errors.push(`sections: invalid name "${rawName}"`);
      continue;
    }
    const body = String(rawBody ?? "").trim();
    if (body) secMap.set(name, { name, body, window: nextWin });
    else secMap.delete(name);
  }

  const resolve = (anchor: string, allowMulti: boolean) => {
    const q = anchor.trim();
    if (!q) return { kind: "miss" as const };
    const inh = inhItem.get(q);
    if (inh) return { kind: "inherited" as const, item: inh };
    const byId = indexed.find((x) => x.e.id === q);
    if (byId) return { kind: "entries" as const, hits: [byId] };
    const exact = indexed.filter((x) => x.text.includes(q));
    const hits = exact.length > 0 ? exact : indexed.filter((x) => x.normText.includes(norm(q)));
    if (hits.length === 0) return { kind: "miss" as const };
    if (hits.length === 1) return { kind: "entries" as const, hits };
    if (allowMulti) return { kind: "entries" as const, hits: hits.slice(-5) };
    const users = hits.filter((x) => x.role === "user");
    if (users.length === 1) return { kind: "entries" as const, hits: users };
    // If the quote matched exactly one toolResult and its own owning assistant call, keep the toolResult (which already bundles its owner).
    if (hits.length === 2) {
      const tr = hits.find((x) => x.e.type === "message" && x.e.message.role === "toolResult");
      const other = hits.find((x) => x !== tr);
      if (tr && other && findToolOwner(params.context, tr.e)?.id === other.e.id) {
        return { kind: "entries" as const, hits: [tr] };
      }
    }
    return { kind: "ambiguous" as const, hits };
  };

  const items: CuratedItem[] = [];
  const seen = new Set<string>();
  const maxKeepItemTokens = params.maxKeepItemTokens ?? DEFAULT_CONFIG.maxKeepItemTokens;
  const hardKeepCap = maxKeepItemTokens > 0 ? Math.max(6_000, maxKeepItemTokens) : 6_000;

  for (const raw of params.keep ?? []) {
    const r = resolve(raw, false);
    if (r.kind === "miss") errors.push(`keep: anchor not found: "${raw.slice(0, 60)}" (copy an exact 10-35 char quote or use history({ query }))`);
    else if (r.kind === "ambiguous") {
      const sample = r.hits.slice(-3).map((h) => `[${h.role}] ${firstLine(h.role === "user" ? foldSkillBlocks(h.text) : h.text, 50)}`).join(" | ");
      errors.push(`keep: anchor matched ${r.hits.length} entries ("${raw.slice(0, 40)}"): ${sample} — use a longer quote`);
    } else if (r.kind === "inherited" && !seen.has(r.item.id)) {
      seen.add(r.item.id);
      items.push(r.item);
    } else if (r.kind === "entries" && !seen.has(r.hits[0]!.e.id)) {
      const h = r.hits[0]!;
      seen.add(h.e.id);
      const owner = findToolOwner(params.context, h.e);
      const imgs = entryImages(h.e).length;
      const displayText = h.role === "user" ? foldSkillBlocks(h.text) : h.text;
      const body = owner ? `${entryText(owner, { ...textOpts, maxToolArgs: 400 })}\n${displayText}` : displayText;
      const bodyTokens = estimateTokens(body);
      if (maxKeepItemTokens > 0 && bodyTokens > maxKeepItemTokens) {
        errors.push(
          `keep: entry [${h.e.id}] (${h.role}) is ~${bodyTokens} tokens (${body.length} chars, limit ${maxKeepItemTokens}). ` +
          `Preview: "${headTailPreview(body)}" — use rewrites with anchors: ["${h.e.id}"] to distill it (or inspect via history({ id: "${h.e.id}" }))`,
        );
        continue;
      }
      items.push({
        id: h.e.id,
        kind: "verbatim",
        label: `[${h.role}] ${firstLine(displayText, 80)}`,
        body: truncateTokens(body, hardKeepCap, "\n… (truncated; use history({ id }) for full text)"),
        sources: [...new Set([owner?.id, h.e.id].filter((id): id is string => Boolean(id)))],
        window: nextWin,
        ...(imgs > 0 ? { imageCount: imgs } : {}),
      });
    }
  }

  // Reserve all explicit rewrite IDs up front so earlier auto-generated IDs never collide with them (A13)
  const reservedExplicitIds = new Set(
    (params.rewrites ?? []).map((rw) => rw.id?.trim().slice(0, 48)).filter((id): id is string => Boolean(id)),
  );

  let seq = 1;
  for (const rw of params.rewrites ?? []) {
    const label = String(rw.label ?? "").trim();
    const body = String(rw.body ?? "").trim();
    if (!label || !body) {
      errors.push("rewrites: each item requires non-empty label and body");
      continue;
    }
    const sources: string[] = [];
    let unbackedInhImgs = 0;
    const seenUnbackedInh = new Set<string>();
    for (const a of rw.anchors ?? []) {
      const r = resolve(a, true);
      if (r.kind === "miss") errors.push(`rewrites("${label}"): anchor not found: "${a.slice(0, 60)}"`);
      else if (r.kind === "inherited") {
        sources.push(...r.item.sources);
        if (r.item.sources.length === 0 && !seenUnbackedInh.has(r.item.id)) {
          seenUnbackedInh.add(r.item.id);
          unbackedInhImgs += r.item.imageCount ?? 0;
        }
      } else if (r.kind === "entries") {
        for (const h of r.hits) {
          const owner = findToolOwner(params.context, h.e);
          if (owner) sources.push(owner.id);
          sources.push(h.e.id);
        }
      }
    }
    const explicitId = rw.id?.trim().slice(0, 48);
    let id: string;
    if (explicitId) {
      if (seen.has(explicitId)) {
        errors.push(`rewrites: duplicate item id "${explicitId}"`);
        continue;
      }
      id = explicitId;
    } else {
      do {
        id = `w${nextWin}-item-${seq++}`;
      } while (seen.has(id) || reservedExplicitIds.has(id));
    }
    seen.add(id);
    const uniqueSources = [...new Set(sources)];
    // Count original images directly from deduplicated branch entries (accurate across zero-tail rollovers, A14)
    let totalImgs = unbackedInhImgs;
    for (const sid of uniqueSources) {
      const se = branchById.get(sid);
      if (se) totalImgs += entryImages(se).length;
    }
    items.push({ id, kind: "rewrite", label, body: truncateTokens(body, 3_000), sources: uniqueSources, window: nextWin, ...(totalImgs > 0 ? { imageCount: totalImgs } : {}) });
  }

  if (errors.length > 0) return { ok: false, errors };
  const sections = [...secMap.values()];
  if (sections.length === 0 && items.length === 0) {
    return { ok: false, errors: ["new_context requires at least one surviving section or evidence item (v3 is single-step; no outline preview needed)"] };
  }
  const base = { window: nextWin, previousWindow: params.window, reason: params.reason, curated: true, sections, items, codemodeVarsLine: null };
  if (estimateTokens(renderSummary(base)) > params.maxHandoffTokens) {
    return { ok: false, errors: [`handoff exceeds ${params.maxHandoffTokens} token budget; trim sections or kept items`] };
  }
  return { ok: true, sections, items, summary: fitAndRender({ ...base, codemodeVarsLine: params.codemodeVarsLine ?? null }, params.maxHandoffTokens) };
}

export function renderSummary(i: {
  window: number;
  previousWindow: number;
  reason: RolloverReason;
  curated: boolean;
  sections: readonly HandoffSection[];
  items: readonly CuratedItem[];
  codemodeVarsLine: string | null;
}): string {
  const out = [
    `Context window #${i.window} started (previous #${i.previousWindow}, reason: ${i.reason}${i.curated ? "" : ", mechanical fallback"}).`,
    "Use history({ id }) to inspect any [history: ...] entry verbatim (including original images), or history({ query | list: true }) to search earlier entries.",
  ];
  if (i.sections.length > 0) {
    out.push("", "## Handoff Summary");
    for (const s of i.sections) out.push(`### [section name=${s.name} window=#${s.window}]`, s.body);
  }
  if (i.items.length > 0) {
    out.push("", "## Curated Evidence");
    for (const it of i.items) {
      const refs = it.sources.length ? ` [history: ${it.sources.join(", ")}]` : "";
      const img = it.imageCount ? ` [${it.imageCount} image(s) via history({ id })]` : "";
      out.push(`### [item id=${it.id} kind=${it.kind} window=#${it.window}] ${it.label}${refs}${img}`, it.body);
    }
  }
  if (i.codemodeVarsLine) out.push("", "## Codemode VM Snapshot", i.codemodeVarsLine);
  return out.join("\n");
}

export function fitAndRender(input: Parameters<typeof renderSummary>[0], maxTokens: number): string {
  const full = renderSummary(input);
  if (estimateTokens(full) <= maxTokens) return full;
  let cur = renderSummary({ ...input, codemodeVarsLine: null });
  if (estimateTokens(cur) <= maxTokens) return cur;
  const items = [...input.items];
  while (items.length > 0 && estimateTokens(cur) > maxTokens) {
    items.shift();
    cur = renderSummary({ ...input, items, codemodeVarsLine: null });
  }
  return estimateTokens(cur) <= maxTokens ? cur : truncateTokens(cur, maxTokens);
}

export function queryHistory(
  branch: readonly SessionEntry[],
  params: { id?: string; query?: string; list?: boolean; limit?: number; offset?: number },
  excludeTypes: readonly string[],
  maxChars: number,
): { text: string; images: ImageBlock[] } {
  if (params.id) {
    const t = branch.find((e) => e.id === params.id);
    if (!t) return { text: `Entry "${params.id}" not found on this branch.`, images: [] };
    const full = entryText(t);
    const start = Math.max(0, Math.floor(params.offset ?? 0));
    const slice = full.slice(start, start + maxChars);
    const images = entryImages(t);
    const more = start + maxChars < full.length ? `\n… (${full.length - start - maxChars} more chars; pass offset: ${start + maxChars})` : "";
    return { text: `[${t.id}] (${entryRole(t)})\n${slice}${more}`, images };
  }
  const readable = branch.filter((e) => (e.type === "message" || e.type === "custom_message") && !isExcludedCustom(e, excludeTypes));
  const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const q = params.query ? norm(params.query) : null;
  const matched = q ? readable.filter((e) => norm(entryText(e)).includes(q)) : readable;
  const page = matched.slice(offset, offset + limit);
  const head = q ? `Search "${params.query}": ${matched.length} hit(s)` : `Branch entries: ${matched.length} total`;
  const previewOf = (e: SessionEntry) => {
    const role = entryRole(e);
    const txt = entryText(e);
    return firstLine(role === "user" ? foldSkillBlocks(txt) : txt, 90);
  };
  return { text: [`${head} (showing ${page.length ? offset + 1 : 0}–${offset + page.length})`, ...page.map((e) => `- [${e.id}] (${entryRole(e)}) ${previewOf(e)}`)].join("\n"), images: [] };
}
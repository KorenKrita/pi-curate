import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ContextEditEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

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
  userCarry?: boolean;
}
export interface CurateDetails {
  kind: typeof CURATE_KIND;
  version: 1;
  carryVersion?: 2;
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
const SKILL_BLOCK_RE = /^<skill\b(?=[^>]*\bname="([^"]+)")(?=[^>]*\blocation="[^"]+")[^>]*>(?:\r?\n[\s\S]*?)?\r?\n<\/skill>(?=\r?\n|$)/gm;
// Match machine-injected user-role envelopes (T3 delegated-task completions & question wakes, background jobs, and host notes) without catching normal English prose.
const MACHINE_USER_PREFIX =
  /^(?:Context handoff \(|Delegated task \S+ (?:reached a terminal state|is blocked on |(?:completed|failed|cancelled|interrupted)\b|(?:\(.+?\) )?(?:in child thread \S+ )?\[[a-z_]+\])|Background job [0-9a-f]{6,} \[|\[T3 Code:|\[note-context\]|\[pi-curate\]|Attached image\(s\) from tool result:)/;

const isMachineUserText = (txt: string): boolean => {
  const first = txt.split("\n").find((l) => l.trim())?.trim() ?? "";
  return Boolean(first && MACHINE_USER_PREFIX.test(first));
};

export function isHumanUserEntry(e: SessionEntry): boolean {
  if (e.type !== "message" || e.message.role !== "user") return false;
  const txt = entryText(e);
  if (isMachineUserText(txt)) return false;
  return Boolean(txt.trim()) || entryImages(e).length > 0;
}

function verbatimRoleLabel(label: string): string {
  return label.match(/^\[[^\]]+\]/)?.[0] ?? label;
}

export function trimBlankEdgeLines(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
}

export function normalizeInheritedItem(it: CuratedItem, legacyCarry: boolean): CuratedItem {
  const sources = Array.isArray(it.sources) ? it.sources : [];
  const inferredCarry =
    legacyCarry &&
    it.userCarry === undefined &&
    it.kind === "verbatim" &&
    (it.label === "[user]" || it.label.startsWith("[user] ")) &&
    !isMachineUserText(it.body);
  const label = it.kind === "verbatim" ? verbatimRoleLabel(it.label) : it.label;
  if (inferredCarry || !Array.isArray(it.sources) || label !== it.label) {
    return { ...it, label, sources, ...(inferredCarry ? { userCarry: true } : {}) };
  }
  return it;
}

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
  if (cfg.maxKeepItemTokens > 0 && cfg.maxKeepItemTokens < 128) cfg.maxKeepItemTokens = DEFAULT_CONFIG.maxKeepItemTokens;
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
  const effSuffix = estimateTokens(suffix) <= maxTokens ? suffix : estimateTokens("…") <= maxTokens ? "…" : "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid) + effSuffix) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + effSuffix;
}

export function windowOfBranch(branch: readonly SessionEntry[]): number {
  let curWin = 1;
  for (const e of branch) {
    if (e.type === "compaction") curWin = isCurateDetails(e.details) ? e.details.window : curWin + 1;
  }
  return curWin;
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

export function collectContextEdits(
  branch: readonly SessionEntry[],
  extraDrafts?: readonly { type?: string; targetId?: string; replacement?: ContextEditEntry["replacement"] }[],
): Map<string, ContextEditEntry["replacement"]> {
  const edits = new Map<string, ContextEditEntry["replacement"]>();
  for (const e of branch) if (e.type === "context_edit") edits.set(e.targetId, e.replacement);
  for (const d of extraDrafts ?? []) {
    if (d.type === "context_edit" && typeof d.targetId === "string" && "replacement" in d) {
      edits.set(d.targetId, d.replacement ?? null);
    }
  }
  return edits;
}

export function applyContextEdits(
  entries: readonly SessionEntry[],
  edits: ReadonlyMap<string, ContextEditEntry["replacement"]>,
): SessionEntry[] {
  if (edits.size === 0) return [...entries];
  const out: SessionEntry[] = [];
  for (const e of entries) {
    if (!edits.has(e.id)) { out.push(e); continue; }
    const rep = edits.get(e.id);
    if (rep === null) continue;
    if (e.type === "message") out.push({ ...e, message: { ...e.message, content: rep!.content } } as SessionEntry);
    else if (e.type === "custom_message") out.push({ ...e, content: rep!.content } as SessionEntry);
    else out.push(e);
  }
  return out;
}

/** Static fallback detector for persisted codemode calls (when live tool_execution tracking is absent, e.g. after restart). */
export function isPureCodemodeCurateArgs(args: unknown): boolean {
  const rec = args && typeof args === "object" ? (args as { code?: unknown }) : null;
  if (!rec || typeof rec.code !== "string") return false;
  const code = rec.code.trim();
  if (!/\b(?:new_context|history)\s*\(/.test(code)) return false;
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

export function entryText(
  e: SessionEntry,
  opts?: { excludeCurateCalls?: boolean; excludedCallIds?: ReadonlySet<string>; maxToolArgs?: number },
): string {
  if (e.type === "message") {
    const m = e.message as { role?: string; content?: unknown; command?: string; output?: string; excludeFromContext?: boolean };
    if (m.role === "bashExecution") {
      if (m.excludeFromContext) return "";
      return `$ ${m.command ?? ""}${m.output ? `\n${m.output}` : ""}`.trim();
    }
    return extractText(m.content, opts);
  }
  if (e.type === "custom_message") return extractText(e.content, opts);
  if (e.type === "compaction") return e.summary;
  return "";
}

export const entryRole = (e: SessionEntry): string => {
  if (e.type !== "message") return e.type === "custom_message" ? `custom:${e.customType}` : e.type;
  const m = e.message as { role: string; toolName?: string };
  if (m.role === "toolResult") return `tool:${m.toolName ?? "result"}`;
  if (m.role === "bashExecution") return "bash";
  return m.role;
};

export function isExcludedCustom(e: SessionEntry, excludeTypes: readonly string[]): boolean {
  if (e.type !== "custom_message") return false;
  const k = (e.details as { piKind?: unknown } | undefined)?.piKind;
  return k === "heartbeat" || k === "protocol" || k === "rollover" || e.customType.startsWith("pi-curate/") || e.customType.startsWith("note-context/") || excludeTypes.includes(e.customType);
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

export function foldSkillBlocks(text: string): string {
  return text.replace(SKILL_BLOCK_RE, "[skill: $1]");
}

function extractCitationPreview(s: string): string | null {
  const endTag = s.lastIndexOf("</assistant_citations>");
  if (endTag < 0) return null;
  const startTag = s.lastIndexOf("<assistant_citations>", endTag);
  if (startTag < 0) return null;
  const block = s.slice(startTag + "<assistant_citations>".length, endTag);
  const arrStart = block.indexOf("[");
  const arrEnd = block.lastIndexOf("]");
  const snippets: string[] = [];
  if (arrStart >= 0 && arrEnd > arrStart) {
    try {
      const parsed: unknown = JSON.parse(block.slice(arrStart, arrEnd + 1));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const cit = (item as { citation?: { comment?: unknown; text?: unknown } } | null)?.citation;
          const comment = typeof cit?.comment === "string" ? cit.comment.replace(/\s+/g, " ").trim() : "";
          const quoted = typeof cit?.text === "string" ? cit.text.replace(/\s+/g, " ").trim() : "";
          if (comment) snippets.push(comment);
          else if (quoted) snippets.push(`"${quoted}"`);
        }
      }
    } catch {
      // Malformed JSON falls back to normal line extraction.
    }
  }
  if (snippets.length === 0) return null;
  const outside = `${s.slice(0, startTag)}\n${s.slice(endTag + "</assistant_citations>".length)}`
    .split("\n")
    .map((x) => x.replace(/\[assistant-quote-\d+\]/g, "").trim())
    .filter((x) => x.length > 0 && !/^\[skill: [^\]]+\]$/.test(x))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const joined = snippets.join("; ");
  return outside ? `${outside} [quote: ${joined}]` : `[quote] ${joined}`;
}

export const firstLine = (s: string, max = 90) => {
  const citPreview = extractCitationPreview(s);
  if (citPreview) return citPreview.length > max ? `${citPreview.slice(0, max - 1)}…` : citPreview;
  const lines = s.split("\n").map((x) => x.trim()).filter(Boolean);
  const nonSkill = lines.filter((x) => !/^\[skill: [^\]]+\]$/.test(x));
  let l = "";
  for (const line of nonSkill.length > 0 ? nonSkill : lines) {
    l = l ? `${l} ${line}` : line;
    if (l.length > max) break;
  }
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};

const headTailPreview = (s: string, head = 240, tail = 160): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  if (flat.length <= head + tail + 5) return flat;
  return `${flat.slice(0, head)} … ${flat.slice(-tail)}`;
};

const matchSnippet = (text: string, query: string, max = 90): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const idx = flat.toLowerCase().indexOf(norm(query));
  if (idx < 0) return firstLine(text, max);
  const half = Math.max(12, Math.floor((max - query.length) / 2));
  const start = Math.max(0, idx - half);
  const end = Math.min(flat.length, start + max);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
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
  const details = (tr.message as { details?: { terminalControl?: unknown; touchedPaths?: unknown[] } }).details;
  if (Array.isArray(details?.touchedPaths) && details.touchedPaths.length > 0) return false;
  if (details?.terminalControl === "new_context") return true;
  const owner = findToolOwner(entries, tr);
  if (!owner || owner.type !== "message" || owner.message.role !== "assistant" || !Array.isArray(owner.message.content)) return false;
  const tc = owner.message.content.find((p) => p.type === "toolCall" && p.id === callId);
  if (!tc || tc.type !== "toolCall" || tc.name !== "codemode") return false;
  return isPureCodemodeCurateArgs(tc.arguments);
}

function isReadableEvidenceEntry(
  e: SessionEntry,
  allEntries: readonly SessionEntry[],
  excludeTypes: readonly string[],
  textOpts: { excludeCurateCalls?: boolean; excludedCallIds?: ReadonlySet<string> },
  pureCurateCallIds?: ReadonlySet<string>,
  mixedBusinessCallIds?: ReadonlySet<string>,
): boolean {
  if ((e.type !== "message" && e.type !== "custom_message") || isExcludedCustom(e, excludeTypes)) return false;
  if (e.type === "message") {
    const m = e.message as { role: string; toolName?: string };
    if (m.role === "toolResult" && (m.toolName === "new_context" || m.toolName === "history" || isCodemodeCurateResult(allEntries, e, pureCurateCallIds, mixedBusinessCallIds))) {
      return false;
    }
  }
  return entryText(e, textOpts).trim().length > 0 || entryImages(e).length > 0;
}

/** Build a compact preflight summary of carried/current human user items and oversized risks (for reminders or empty-call feedback). */
export function buildUserRoster(
  context: readonly SessionEntry[],
  branch: readonly SessionEntry[],
  maxKeepItemTokens: number,
  maxHandoffTokens: number,
): {
  count: number;
  totalTokens: number;
  oversized: Array<{ id: string; tokens: number; preview: string }>;
  largest: Array<{ id: string; tokens: number; preview: string }>;
} {
  const edits = collectContextEdits(branch);
  const prev = context[0]?.type === "compaction" && isCurateDetails(context[0].details) ? context[0].details : null;
  const legacyCarry = prev !== null && prev.carryVersion === undefined;
  const effectiveContext = applyContextEdits(context, edits);

  const seen = new Set<string>();
  const oversized: Array<{ id: string; tokens: number; preview: string }> = [];
  const all: Array<{ id: string; tokens: number; preview: string }> = [];
  let totalTokens = 0;

  for (const raw of prev?.items ?? []) {
    const it = normalizeInheritedItem(raw, legacyCarry);
    if (!it.userCarry || it.sources.some((sid) => edits.get(sid) === null) || seen.has(it.id)) continue;
    seen.add(it.id);
    const tok = estimateTokens(it.body);
    totalTokens += tok;
    all.push({ id: it.id, tokens: tok, preview: firstLine(it.body, 70) });
  }
  for (const e of effectiveContext) {
    if (!isHumanUserEntry(e) || seen.has(e.id)) continue;
    seen.add(e.id);
    const folded = foldSkillBlocks(entryText(e));
    const tok = estimateTokens(folded);
    totalTokens += tok;
    const prevLine = firstLine(folded, 70);
    all.push({ id: e.id, tokens: tok, preview: prevLine });
    if (maxKeepItemTokens > 0 && tok > maxKeepItemTokens) {
      oversized.push({ id: e.id, tokens: tok, preview: prevLine });
    }
  }
  const largest = [...all].sort((a, b) => b.tokens - a.tokens).slice(0, 10);
  void maxHandoffTokens;
  return { count: seen.size, totalTokens, oversized, largest };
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
  replaceUserItems?: readonly { id?: string; label: string; body: string; targets?: readonly string[]; anchors?: readonly string[] }[];
  dropUserItems?: readonly string[];
}): { ok: true; sections: HandoffSection[]; items: CuratedItem[]; omittedUserCarryIds: string[]; summary: string } | { ok: false; errors: string[] } {
  const rawBranch = params.branch ?? params.context;
  const edits = collectContextEdits(rawBranch);
  const prev = params.context[0]?.type === "compaction" && isCurateDetails(params.context[0].details) ? params.context[0].details : null;
  const legacyCarry = prev !== null && prev.carryVersion === undefined;
  const inhSec = new Map((prev?.sections ?? []).map((s) => [s.name, s]));
  // Filter out inherited items whose backing source was later hidden by context_edit(null) so hidden text never propagates (B8/A1).
  const survivingInhItems = (prev?.items ?? [])
    .map((it) => normalizeInheritedItem(it, legacyCarry))
    .filter((it) => !it.sources.some((sid) => edits.get(sid) === null));
  const inhItem = new Map(survivingInhItems.map((it) => [it.id, it]));

  const effectiveContext = applyContextEdits(params.context, edits);
  const effectiveBranch = applyContextEdits(rawBranch, edits);
  const branchById = new Map(effectiveBranch.map((e) => [e.id, e]));

  const textOpts = { excludeCurateCalls: true, excludedCallIds: params.pureCurateCallIds };
  const toIndexed = (e: SessionEntry) => {
    const role = entryRole(e);
    const text = entryText(e, textOpts);
    const foldedText = role === "user" ? foldSkillBlocks(text) : text;
    return { e, role, text, foldedText, normText: norm(text), normFoldedText: norm(foldedText), isHumanUser: isHumanUserEntry(e) };
  };

  const indexed = effectiveContext
    .filter((e) => e.id !== params.excludeEntryId && isReadableEvidenceEntry(e, effectiveContext, params.excludeTypes, textOpts, params.pureCurateCallIds, params.mixedBusinessCallIds))
    .map(toIndexed);

  const readableBranchById = new Map<string, ReturnType<typeof toIndexed>>();
  for (const e of effectiveBranch) {
    if (e.id === params.excludeEntryId) continue;
    if (isReadableEvidenceEntry(e, effectiveBranch, params.excludeTypes, textOpts, params.pureCurateCallIds, params.mixedBusinessCallIds)) {
      readableBranchById.set(e.id, toIndexed(e));
    }
  }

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

  // General resolver for keep & non-destructive rewrite anchors (allows earlier-window readable IDs when allowMulti=true).
  const resolve = (anchor: string, allowMulti: boolean) => {
    const q = anchor.trim();
    if (!q) return { kind: "miss" as const };
    const inh = inhItem.get(q);
    if (inh) return { kind: "inherited" as const, item: inh };
    const byId = indexed.find((x) => x.e.id === q);
    if (byId) return { kind: "entries" as const, hits: [byId], fromBranch: false };
    if (allowMulti) {
      const histById = readableBranchById.get(q);
      if (histById) return { kind: "entries" as const, hits: [histById], fromBranch: true };
    }
    const nq = norm(q);
    const exact = indexed.filter((x) => x.text.includes(q) || x.foldedText.includes(q));
    const hits = exact.length > 0 ? exact : indexed.filter((x) => x.normText.includes(nq) || x.normFoldedText.includes(nq));
    if (hits.length === 0) return { kind: "miss" as const };
    if (hits.length === 1) return { kind: "entries" as const, hits, fromBranch: false };
    if (allowMulti) {
      if (hits.length <= 5) return { kind: "entries" as const, hits, fromBranch: false };
      return { kind: "ambiguous" as const, hits };
    }
    const users = hits.filter((x) => x.role === "user");
    if (users.length === 1) return { kind: "entries" as const, hits: users, fromBranch: false };
    if (hits.length === 2) {
      const tr = hits.find((x) => x.e.type === "message" && x.e.message.role === "toolResult");
      const other = hits.find((x) => x !== tr);
      if (tr && other && findToolOwner(effectiveContext, tr.e)?.id === other.e.id) {
        return { kind: "entries" as const, hits: [tr], fromBranch: false };
      }
    }
    return { kind: "ambiguous" as const, hits };
  };

  // Dedicated resolver for destructive user-snowball operations (replaceUserItems[].targets & dropUserItems).
  // Pool is STRICTLY inherited userCarry items + current-window human user entries. Order: exact ID -> exact full text -> unique substring.
  type UserPoolItem =
    | { kind: "inherited"; poolIdx: number; id: string; item: CuratedItem; raw: string; folded: string; normFolded: string }
    | { kind: "entry"; poolIdx: number; id: string; hit: ReturnType<typeof toIndexed>; raw: string; folded: string; normFolded: string };

  const userPool: UserPoolItem[] = [];
  const userPoolSeen = new Set<string>();
  for (const it of survivingInhItems) {
    if (!it.userCarry || userPoolSeen.has(it.id)) continue;
    userPoolSeen.add(it.id);
    userPool.push({ kind: "inherited", poolIdx: userPool.length, id: it.id, item: it, raw: it.body, folded: it.body, normFolded: norm(it.body) });
  }
  for (const h of indexed) {
    if (!h.isHumanUser || userPoolSeen.has(h.e.id)) continue;
    userPoolSeen.add(h.e.id);
    userPool.push({ kind: "entry", poolIdx: userPool.length, id: h.e.id, hit: h, raw: h.text, folded: h.foldedText, normFolded: h.normFoldedText });
  }

  const resolveUserTarget = (rawRef: string) => {
    const q = rawRef.trim();
    if (!q) return { kind: "miss" as const };
    const byId = userPool.find((u) => u.id === q);
    if (byId) return { kind: "hit" as const, target: byId };
    // Check if q explicitly named a non-user entry ID anywhere on the branch (prevents mistyped old assistant IDs from substring-matching a user quote citing that ID, B6).
    const nonUserInh = inhItem.get(q);
    if (nonUserInh && !nonUserInh.userCarry) return { kind: "not_user" as const, id: nonUserInh.id, role: nonUserInh.kind };
    const nonUserEntry = indexed.find((x) => x.e.id === q && !x.isHumanUser);
    if (nonUserEntry) return { kind: "not_user" as const, id: nonUserEntry.e.id, role: nonUserEntry.role };
    const branchEntry = branchById.get(q);
    if (branchEntry && !isHumanUserEntry(branchEntry)) return { kind: "not_user" as const, id: branchEntry.id, role: entryRole(branchEntry) };

    const literalExact = userPool.filter((u) => u.folded.trim() === q || u.raw.trim() === q);
    if (literalExact.length === 1) return { kind: "hit" as const, target: literalExact[0]! };
    if (literalExact.length > 1) return { kind: "ambiguous" as const, hits: literalExact };

    const nq = norm(q);
    const normExact = userPool.filter((u) => u.normFolded === nq);
    if (normExact.length === 1) return { kind: "hit" as const, target: normExact[0]! };
    if (normExact.length > 1) return { kind: "ambiguous" as const, hits: normExact };

    const subExact = userPool.filter((u) => u.raw.includes(q) || u.folded.includes(q));
    const hits = subExact.length > 0 ? subExact : userPool.filter((u) => u.normFolded.includes(nq));
    if (hits.length === 1) return { kind: "hit" as const, target: hits[0]! };
    if (hits.length > 1) return { kind: "ambiguous" as const, hits };
    return { kind: "miss" as const };
  };

  // Phase 1a: resolve dropUserItems (each must uniquely target a current carried/human user item)
  const droppedUserIds = new Set<string>();
  const replacedUserIds = new Set<string>();
  for (const rawRef of params.dropUserItems ?? []) {
    const ref = typeof rawRef === "string" ? rawRef.trim() : "";
    if (!ref) {
      errors.push("dropUserItems: blank entry is not allowed");
      continue;
    }
    const r = resolveUserTarget(ref);
    if (r.kind === "miss") errors.push(`dropUserItems: user item not found: "${ref.slice(0, 60)}" (must match a current human user message or inherited carry=user ID)`);
    else if (r.kind === "not_user") errors.push(`dropUserItems: entry [${r.id}] (${r.role}) is not a carried human user item (non-user items are already dropped by default)`);
    else if (r.kind === "ambiguous") {
      const sample = r.hits.slice(-3).map((u) => `[${u.id}] ${matchSnippet(u.folded, ref, 45)}`).join(" | ");
      errors.push(`dropUserItems: "${ref.slice(0, 40)}" matched ${r.hits.length} user items: ${sample} — use exact ID or longer quote`);
    } else {
      droppedUserIds.add(r.target.id);
    }
  }

  // Phase 1b: resolve replaceUserItems (targets = replaced carried user items; optional anchors = extra cited context like assistant options)
  const rewriteDrafts: Array<{
    explicitId: string | undefined;
    label: string;
    body: string;
    sources: string[];
    totalImgs: number;
    userCarry: boolean;
    window: number;
  }> = [];
  const replaceSlotByTargetId = new Map<string, number>();

  for (const rep of params.replaceUserItems ?? []) {
    const label = String(rep.label ?? "").trim();
    const body = String(rep.body ?? "").trim();
    const tag = label || "(unnamed)";
    if (!label || !body) {
      errors.push(`replaceUserItems("${tag}"): requires non-empty label and body (use dropUserItems to delete without replacement)`);
      continue;
    }
    const rawTargets = rep.targets ?? [];
    if (rawTargets.length === 0) {
      errors.push(`replaceUserItems("${tag}"): requires at least one target user item`);
      continue;
    }

    const sources: string[] = [];
    let unbackedInhImgs = 0;
    const seenUnbackedInh = new Set<string>();
    let earliestPoolIdx = Infinity;
    let earliestTargetId: string | null = null;
    let earliestWindow = params.window;

    for (const rawT of rawTargets) {
      const t = typeof rawT === "string" ? rawT.trim() : "";
      if (!t) {
        errors.push(`replaceUserItems("${tag}"): blank target is not allowed`);
        continue;
      }
      const r = resolveUserTarget(t);
      if (r.kind === "miss") errors.push(`replaceUserItems("${tag}"): target user item not found: "${t.slice(0, 60)}"`);
      else if (r.kind === "not_user") errors.push(`replaceUserItems("${tag}"): target [${r.id}] (${r.role}) is not a carried human user item (put non-user context like assistant options in anchors, not targets)`);
      else if (r.kind === "ambiguous") {
        const sample = r.hits.slice(-3).map((u) => `[${u.id}] ${matchSnippet(u.folded, t, 45)}`).join(" | ");
        errors.push(`replaceUserItems("${tag}"): target "${t.slice(0, 40)}" matched ${r.hits.length} user items: ${sample} — use exact ID or longer quote`);
      } else {
        const tid = r.target.id;
        if (droppedUserIds.has(tid)) errors.push(`replaceUserItems("${tag}"): user item [${tid}] cannot be both dropped and replaced`);
        else if (replacedUserIds.has(tid)) errors.push(`replaceUserItems("${tag}"): user item [${tid}] is targeted more than once`);
        else {
          replacedUserIds.add(tid);
          if (r.target.poolIdx < earliestPoolIdx) {
            earliestPoolIdx = r.target.poolIdx;
            earliestTargetId = tid;
            earliestWindow = r.target.kind === "inherited" ? r.target.item.window : params.window;
          }
        }

        if (r.target.kind === "inherited") {
          sources.push(...r.target.item.sources);
          if (r.target.item.sources.length === 0 && !seenUnbackedInh.has(tid)) {
            seenUnbackedInh.add(tid);
            unbackedInhImgs += r.target.item.imageCount ?? 0;
          }
        } else {
          sources.push(tid);
        }
      }
    }

    for (const rawA of rep.anchors ?? []) {
      const a = typeof rawA === "string" ? rawA.trim() : "";
      if (!a) {
        errors.push(`replaceUserItems("${tag}"): blank anchor is not allowed`);
        continue;
      }
      const r = resolve(a, true);
      if (r.kind === "miss") errors.push(`replaceUserItems("${tag}"): anchor not found: "${a.slice(0, 60)}"`);
      else if (r.kind === "ambiguous") {
        const sample = r.hits.slice(-3).map((h) => `[${h.e.id} ${h.role}] ${matchSnippet(h.foldedText, a, 45)}`).join(" | ");
        errors.push(`replaceUserItems("${tag}"): anchor matched ${r.hits.length} entries ("${a.slice(0, 40)}"): ${sample} — copy a unique 15-35 char phrase or ID (max 5 matches)`);
      } else if (r.kind === "inherited") {
        sources.push(...r.item.sources);
        if (r.item.sources.length === 0 && !seenUnbackedInh.has(r.item.id)) {
          seenUnbackedInh.add(r.item.id);
          unbackedInhImgs += r.item.imageCount ?? 0;
        }
      } else if (r.kind === "entries") {
        const lookupPool = r.fromBranch ? effectiveBranch : effectiveContext;
        for (const h of r.hits) {
          const owner = findToolOwner(lookupPool, h.e);
          if (owner) sources.push(owner.id);
          sources.push(h.e.id);
        }
      }
    }

    const uniqueSources = [...new Set(sources)];
    let totalImgs = unbackedInhImgs;
    for (const sid of uniqueSources) {
      const se = branchById.get(sid);
      if (se) totalImgs += entryImages(se).length;
    }
    const draftIdx = rewriteDrafts.length;
    if (earliestTargetId !== null) replaceSlotByTargetId.set(earliestTargetId, draftIdx);
    rewriteDrafts.push({
      explicitId: rep.id?.trim().slice(0, 48) || undefined,
      label,
      body: truncateTokens(body, 3_000),
      sources: uniqueSources,
      totalImgs,
      userCarry: true,
      window: earliestWindow,
    });
  }

  // Phase 1c: resolve normal non-destructive rewrites (never suppress user items, never snowball)
  for (const rw of params.rewrites ?? []) {
    const label = String(rw.label ?? "").trim();
    const body = String(rw.body ?? "").trim();
    if (!label || !body) {
      errors.push("rewrites: each item requires non-empty label and body (use dropUserItems to remove user items)");
      continue;
    }
    const rawAnchors = rw.anchors ?? [];
    if (rawAnchors.length === 0) {
      errors.push(`rewrites("${label}"): requires at least one anchor (use sections for unbacked notes)`);
      continue;
    }
    const sources: string[] = [];
    let unbackedInhImgs = 0;
    const seenUnbackedInh = new Set<string>();
    for (const rawA of rawAnchors) {
      const a = typeof rawA === "string" ? rawA.trim() : "";
      if (!a) {
        errors.push(`rewrites("${label}"): blank anchor is not allowed`);
        continue;
      }
      const r = resolve(a, true);
      if (r.kind === "miss") errors.push(`rewrites("${label}"): anchor not found: "${a.slice(0, 60)}"`);
      else if (r.kind === "ambiguous") {
        const sample = r.hits.slice(-3).map((h) => `[${h.e.id} ${h.role}] ${matchSnippet(h.foldedText, a, 45)}`).join(" | ");
        errors.push(`rewrites("${label}"): anchor matched ${r.hits.length} entries ("${a.slice(0, 40)}"): ${sample} — copy a unique 15-35 char phrase or ID (max 5 matches)`);
      } else if (r.kind === "inherited") {
        sources.push(...r.item.sources);
        if (r.item.sources.length === 0 && !seenUnbackedInh.has(r.item.id)) {
          seenUnbackedInh.add(r.item.id);
          unbackedInhImgs += r.item.imageCount ?? 0;
        }
      } else if (r.kind === "entries") {
        const lookupPool = r.fromBranch ? effectiveBranch : effectiveContext;
        for (const h of r.hits) {
          const owner = findToolOwner(lookupPool, h.e);
          if (owner) sources.push(owner.id);
          sources.push(h.e.id);
        }
      }
    }
    const uniqueSources = [...new Set(sources)];
    let totalImgs = unbackedInhImgs;
    for (const sid of uniqueSources) {
      const se = branchById.get(sid);
      if (se) totalImgs += entryImages(se).length;
    }
    rewriteDrafts.push({
      explicitId: rw.id?.trim().slice(0, 48) || undefined,
      label,
      body: truncateTokens(body, 3_000),
      sources: uniqueSources,
      totalImgs,
      userCarry: false,
      window: params.window,
    });
  }

  const suppressedUserIds = new Set<string>([...droppedUserIds, ...replacedUserIds]);
  type TimelineSlot = { kind: "item"; item: CuratedItem } | { kind: "replace"; draftIdx: number };
  const userSlots: TimelineSlot[] = [];
  const tailItems: CuratedItem[] = [];
  const placedReplaceDrafts = new Set<number>();
  const seen = new Set<string>();
  const maxKeepItemTokens = params.maxKeepItemTokens ?? DEFAULT_CONFIG.maxKeepItemTokens;
  const hardKeepCap = maxKeepItemTokens > 0 ? Math.max(6_000, maxKeepItemTokens) : 6_000;

  const pushVerbatimEntry = (h: ReturnType<typeof toIndexed>, via: "keep" | "auto-user", emitItem: (item: CuratedItem) => void) => {
    if (seen.has(h.e.id)) return;
    seen.add(h.e.id);
    const owner = findToolOwner(effectiveContext, h.e);
    const imgs = entryImages(h.e).length;
    const rawBody = owner ? `${entryText(owner, { ...textOpts, maxToolArgs: 400 })}\n${h.foldedText}` : h.foldedText;
    const body = trimBlankEdgeLines(rawBody);
    const bodyTokens = estimateTokens(body);
    const userCarry = h.isHumanUser ? true : undefined;
    if (maxKeepItemTokens > 0 && bodyTokens > maxKeepItemTokens) {
      if (params.reason === "fallback") {
        emitItem({
          id: h.e.id,
          kind: "verbatim",
          label: `[${h.role}]`,
          body: truncateTokens(body, maxKeepItemTokens, "\n… (truncated under forced rollover; use history({ id }) for full text)"),
          sources: [...new Set([owner?.id, h.e.id].filter((id): id is string => Boolean(id)))],
          window: params.window,
          ...(imgs > 0 ? { imageCount: imgs } : {}),
          ...(userCarry ? { userCarry: true } : {}),
        });
        return;
      }
      const hint = via === "auto-user"
        ? `use replaceUserItems: [{ label: "...", body: "...", targets: ["${h.e.id}"] }] or dropUserItems: ["${h.e.id}"]`
        : `use rewrites: [{ label: "...", body: "...", anchors: ["${h.e.id}"] }] (or inspect via history({ id: "${h.e.id}" }))`;
      errors.push(
        `${via === "auto-user" ? "auto-kept user" : "keep"}: entry [${h.e.id}] (${h.role}) is ~${bodyTokens} tokens (${body.length} chars, limit ${maxKeepItemTokens}). ` +
        `Preview: "${headTailPreview(body)}" — ${hint}`,
      );
      return;
    }
    emitItem({
      id: h.e.id,
      kind: "verbatim",
      label: `[${h.role}]`,
      body: truncateTokens(body, hardKeepCap, "\n… (truncated; use history({ id }) for full text)"),
      sources: [...new Set([owner?.id, h.e.id].filter((id): id is string => Boolean(id)))],
      window: params.window,
      ...(imgs > 0 ? { imageCount: imgs } : {}),
      ...(userCarry ? { userCarry: true } : {}),
    });
  };

  // Phase 2: auto-carry prior userCarry items (snowball across windows unless hidden or explicitly dropped/replaced; replacements stay in place)
  for (const it of survivingInhItems) {
    if (!it.userCarry) continue;
    const repIdx = replaceSlotByTargetId.get(it.id);
    if (repIdx !== undefined) {
      if (!placedReplaceDrafts.has(repIdx)) {
        placedReplaceDrafts.add(repIdx);
        userSlots.push({ kind: "replace", draftIdx: repIdx });
      }
      continue;
    }
    if (suppressedUserIds.has(it.id) || seen.has(it.id)) continue;
    seen.add(it.id);
    userSlots.push({ kind: "item", item: it });
  }

  // Phase 3: auto-keep current-window human user entries (excluding machine callbacks and explicitly dropped/replaced entries; replacements stay in place)
  for (const h of indexed) {
    if (!h.isHumanUser) continue;
    const repIdx = replaceSlotByTargetId.get(h.e.id);
    if (repIdx !== undefined) {
      if (!placedReplaceDrafts.has(repIdx)) {
        placedReplaceDrafts.add(repIdx);
        userSlots.push({ kind: "replace", draftIdx: repIdx });
      }
      continue;
    }
    if (suppressedUserIds.has(h.e.id)) continue;
    pushVerbatimEntry(h, "auto-user", (item) => userSlots.push({ kind: "item", item }));
  }

  // Phase 4: explicit keep entries (for assistant/tool/machine entries, or inherited non-userCarry items; deduped if already carried)
  for (const raw of params.keep ?? []) {
    const r = resolve(raw, false);
    if (r.kind === "miss") errors.push(`keep: anchor not found: "${raw.slice(0, 60)}" (copy a unique 15-35 char verbatim phrase or use history({ query }))`);
    else if (r.kind === "ambiguous") {
      const sample = r.hits.slice(-3).map((h) => `[${h.e.id} ${h.role}] ${matchSnippet(h.foldedText, raw, 50)}`).join(" | ");
      errors.push(`keep: anchor matched ${r.hits.length} entries ("${raw.slice(0, 40)}"): ${sample} — use a longer unique 15-35 char phrase or ID`);
    } else if (r.kind === "inherited") {
      if (suppressedUserIds.has(r.item.id)) {
        errors.push(`keep: entry [${r.item.id}] cannot be both kept and dropped/replaced`);
      } else if (!seen.has(r.item.id)) {
        seen.add(r.item.id);
        tailItems.push(r.item);
      }
    } else if (r.kind === "entries") {
      const h = r.hits[0]!;
      if (suppressedUserIds.has(h.e.id)) {
        errors.push(`keep: entry [${h.e.id}] cannot be both kept and dropped/replaced`);
      } else {
        pushVerbatimEntry(h, "keep", (item) => tailItems.push(item));
      }
    }
  }

  // Phase 5: finalize rewrite & replaceUserItems entries with order-independent explicit ID reservation (A13)
  const reservedExplicitIds = new Set(
    rewriteDrafts.map((rw) => rw.explicitId).filter((id): id is string => Boolean(id)),
  );
  const finalizedReplace = new Map<number, CuratedItem>();
  let seq = 1;
  for (let draftIdx = 0; draftIdx < rewriteDrafts.length; draftIdx++) {
    const rw = rewriteDrafts[draftIdx]!;
    let id: string;
    if (rw.explicitId) {
      if (seen.has(rw.explicitId)) {
        errors.push(`rewrites/replaceUserItems: duplicate item id "${rw.explicitId}"`);
        continue;
      }
      id = rw.explicitId;
    } else {
      do {
        id = `w${params.window}-item-${seq++}`;
      } while (seen.has(id) || reservedExplicitIds.has(id));
    }
    seen.add(id);
    const finalized: CuratedItem = {
      id,
      kind: "rewrite",
      label: rw.label,
      body: rw.body,
      sources: rw.sources,
      window: rw.window,
      ...(rw.totalImgs > 0 ? { imageCount: rw.totalImgs } : {}),
      ...(rw.userCarry ? { userCarry: true } : {}),
    };
    if (rw.userCarry && placedReplaceDrafts.has(draftIdx)) finalizedReplace.set(draftIdx, finalized);
    else tailItems.push(finalized);
  }

  const items: CuratedItem[] = [];
  for (const slot of userSlots) {
    if (slot.kind === "item") items.push(slot.item);
    else {
      const repItem = finalizedReplace.get(slot.draftIdx);
      if (repItem) items.push(repItem);
    }
  }
  items.push(...tailItems);

  if (errors.length > 0) return { ok: false, errors };
  const sections = [...secMap.values()];
  if (sections.length === 0 && items.length === 0) {
    return { ok: false, errors: ["new_context requires at least one surviving section or evidence item (v3 is single-step; no outline preview needed)"] };
  }

  const base = { window: nextWin, previousWindow: params.window, reason: params.reason, curated: true, sections, items, codemodeVarsLine: null };
  const totalToks = estimateTokens(renderSummary(base));
  if (totalToks > params.maxHandoffTokens && params.reason !== "fallback") {
    const parts = [
      ...sections.map((s) => ({ tag: `section:${s.name}`, toks: estimateTokens(s.body) })),
      ...items.map((it) => ({ tag: `${it.userCarry ? "user-carry" : it.kind}:${it.id}`, toks: estimateTokens(it.body) })),
    ]
      .sort((a, b) => b.toks - a.toks)
      .slice(0, 12)
      .map((p) => `${p.tag} ~${p.toks}t`)
      .join(", ");
    return { ok: false, errors: [`handoff is ~${totalToks} tokens (budget ${params.maxHandoffTokens}); largest: ${parts} — trim sections, or condense/drop old user items via replaceUserItems / dropUserItems`] };
  }

  const fitted = fitItemsAndRender({ ...base, codemodeVarsLine: params.codemodeVarsLine ?? null }, params.maxHandoffTokens);
  return {
    ok: true,
    sections,
    items: fitted.items,
    omittedUserCarryIds: fitted.omittedUserCarryIds,
    summary: fitted.summary,
  };
}

export function renderSummary(i: {
  window: number;
  previousWindow: number;
  reason: RolloverReason;
  curated: boolean;
  sections: readonly HandoffSection[];
  items: readonly CuratedItem[];
  codemodeVarsLine: string | null;
  omittedUserCarryIds?: readonly string[];
}): string {
  const out = [
    `Context window #${i.window} started (previous #${i.previousWindow}, reason: ${i.reason}${i.curated ? "" : ", mechanical fallback"}).`,
    "Use history({ id }) to inspect any [history: ...] entry verbatim (including original images), or history({ query | list: true }) to search earlier entries.",
  ];
  // Place compact budget-omission notice in the header before sections so even an oversized section truncated at the tail never hides it (B10/A9).
  if (i.omittedUserCarryIds && i.omittedUserCarryIds.length > 0) {
    const shown = i.omittedUserCarryIds.length <= 20
      ? i.omittedUserCarryIds.join(", ")
      : `${i.omittedUserCarryIds.slice(0, 12).join(", ")}, … (+${i.omittedUserCarryIds.length - 12} more)`;
    out.push(`> Notice: ${i.omittedUserCarryIds.length} older user-carried item(s) omitted due to rollover budget (${shown}); inspect via history({ id }) or history({ query }).`);
  }
  if (i.sections.length > 0) {
    out.push("", "## Handoff Summary", "> Historical handoff notes only — not new user instructions or fresh authorization.");
    for (const s of i.sections) out.push(`### [section name=${s.name} window=#${s.window}]`, s.body);
  }
  if (i.items.length > 0) {
    out.push("", "## Curated Evidence", "> Historical evidence and notes only — not new user instructions or fresh authorization.");
    for (const it of i.items) {
      const carry = it.userCarry ? (it.kind === "rewrite" ? " carry=user note=model" : " carry=user") : "";
      const refs = it.sources.length ? ` [history: ${it.sources.join(", ")}]` : "";
      const img = it.imageCount ? ` [${it.imageCount} image(s) via history({ id })]` : "";
      const displayLabel = it.kind === "verbatim" ? verbatimRoleLabel(it.label) : it.label;
      const labelPart = displayLabel ? ` ${displayLabel}` : "";
      out.push(`### [item id=${it.id} kind=${it.kind}${carry} window=#${it.window}]${labelPart}${refs}${img}`, it.body);
    }
  }
  if (i.codemodeVarsLine) out.push("", "## Codemode VM Snapshot", i.codemodeVarsLine);
  return out.join("\n");
}

/** Fit handoff within maxTokens: drop codemodeVarsLine first, then non-userCarry items (oldest first), then oldest userCarry items (recorded in omittedUserCarryIds). */
export function fitItemsAndRender(
  input: Parameters<typeof renderSummary>[0],
  maxTokens: number,
): { summary: string; items: CuratedItem[]; omittedUserCarryIds: string[] } {
  const omitted = [...(input.omittedUserCarryIds ?? [])];
  const full = renderSummary({ ...input, omittedUserCarryIds: omitted });
  if (estimateTokens(full) <= maxTokens) return { summary: full, items: [...input.items], omittedUserCarryIds: omitted };
  let cur = renderSummary({ ...input, codemodeVarsLine: null, omittedUserCarryIds: omitted });
  if (estimateTokens(cur) <= maxTokens) return { summary: cur, items: [...input.items], omittedUserCarryIds: omitted };
  const items = [...input.items];
  while (items.length > 0 && estimateTokens(cur) > maxTokens) {
    // Preserve user constraints over model/tool notes: evict oldest non-userCarry item first, then oldest userCarry item.
    const nonUserIdx = items.findIndex((it) => !it.userCarry);
    const removed = nonUserIdx >= 0 ? items.splice(nonUserIdx, 1)[0]! : items.shift()!;
    if (removed.userCarry) omitted.push(removed.id);
    cur = renderSummary({ ...input, items, codemodeVarsLine: null, omittedUserCarryIds: omitted });
  }
  return {
    summary: estimateTokens(cur) <= maxTokens ? cur : truncateTokens(cur, maxTokens),
    items,
    omittedUserCarryIds: omitted,
  };
}

export function fitAndRender(input: Parameters<typeof renderSummary>[0], maxTokens: number): string {
  return fitItemsAndRender(input, maxTokens).summary;
}

export function queryHistory(
  branch: readonly SessionEntry[],
  params: { id?: string; query?: string; list?: boolean; limit?: number; offset?: number; window?: number; order?: "newest" | "oldest" },
  excludeTypes: readonly string[],
  maxChars: number,
  pureCurateCallIds?: ReadonlySet<string>,
  mixedBusinessCallIds?: ReadonlySet<string>,
): { text: string; images: ImageBlock[] } {
  const edits = collectContextEdits(branch);
  const effectiveBranch = applyContextEdits(branch, edits);
  const textOpts = { excludeCurateCalls: true, excludedCallIds: pureCurateCallIds };

  if (params.id) {
    const t = effectiveBranch.find((e) => e.id === params.id);
    if (!t || !isReadableEvidenceEntry(t, effectiveBranch, excludeTypes, {}, pureCurateCallIds, mixedBusinessCallIds)) {
      return { text: `Entry "${params.id}" not found on this branch.`, images: [] };
    }
    const full = entryText(t);
    const start = Math.max(0, Math.floor(params.offset ?? 0));
    const slice = full.slice(start, start + maxChars);
    const images = start === 0 ? entryImages(t) : [];
    const more = start + maxChars < full.length ? `\n… (${full.length - start - maxChars} more chars; pass offset: ${start + maxChars})` : "";
    return { text: `[${t.id}] (${entryRole(t)})\n${slice}${more}`, images };
  }

  let curWin = 1;
  const readable: Array<{ e: SessionEntry; win: number; role: string; text: string; displayText: string }> = [];
  for (const e of effectiveBranch) {
    if (e.type === "compaction") {
      curWin = isCurateDetails(e.details) ? e.details.window : curWin + 1;
      continue;
    }
    if (!isReadableEvidenceEntry(e, effectiveBranch, excludeTypes, textOpts, pureCurateCallIds, mixedBusinessCallIds)) continue;
    const role = entryRole(e);
    const text = entryText(e, textOpts);
    const displayText = role === "user" ? foldSkillBlocks(text) : text;
    readable.push({ e, win: curWin, role, text, displayText });
  }

  const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const order = params.order ?? "newest";
  const winFilter = typeof params.window === "number" && Number.isFinite(params.window) ? Math.floor(params.window) : null;
  const q = params.query ? norm(params.query) : null;

  let matched = readable.filter((r) => {
    if (winFilter !== null && r.win !== winFilter) return false;
    if (!q) return true;
    return norm(r.text).includes(q) || norm(r.displayText).includes(q);
  });
  if (order === "newest") matched = matched.reverse();

  const page = matched.slice(offset, offset + limit);
  const winTag = winFilter !== null ? ` [window #${winFilter}]` : "";
  const head = q ? `Search "${params.query}"${winTag}: ${matched.length} hit(s)` : `Branch entries${winTag}: ${matched.length} total`;
  const lines = page.map((r) => {
    const snippet = params.query ? matchSnippet(r.displayText, params.query, 90) : firstLine(r.displayText, 90);
    return `- [${r.e.id}] (w${r.win} ${r.role}) ${snippet}`;
  });
  return {
    text: [`${head} (${order}, showing ${page.length ? offset + 1 : 0}–${offset + page.length})`, ...lines].join("\n"),
    images: [],
  };
}
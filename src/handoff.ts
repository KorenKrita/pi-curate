import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const CURATE_KIND = "pi-curate/rollover";
export type RolloverReason = "model" | "user" | "host" | "fallback";
export interface HandoffSection { name: string; body: string; window: number }
export interface CuratedItem {
  id: string; kind: "verbatim" | "rewrite"; label: string; body: string;
  sources: string[]; window: number; imageCount?: number; userCarry?: boolean;
}
export interface CurateDetails {
  kind: typeof CURATE_KIND; version: 1; window: number; reason: RolloverReason;
  curated: boolean; sections: HandoffSection[]; items: CuratedItem[];
}
export interface ImageBlock { type: "image"; data: string; mimeType: string }

export const DEFAULT_CONFIG = {
  enabled: true, maxHandoffTokens: 32_000, maxKeepItemTokens: 2_000,
  reminderThresholdTokens: 480_000, fallbackThresholdTokens: 840_000,
  minReclaimTokens: 120_000, historyReadMaxChars: 12_000,
  idleTidyEnabled: false, idleTidyAfterMinutes: 25,
  idleTidyMinContextTokens: 250_000, idleTidyMinReclaimTokens: 180_000,
  externalCompactionModels: [] as string[], excludeCustomTypes: ["day-pulse"] as string[],
};
export type CurateConfig = typeof DEFAULT_CONFIG;

const SECTION_RE = /^[\p{L}\p{N}_ .-]{1,48}$/u;
const SKILL_BLOCK_RE = /^<skill\b(?=[^>]*\bname="([^"]+)")(?=[^>]*\blocation="[^"]+")[^>]*>(?:\r?\n[\s\S]*?)?\r?\n<\/skill>(?=\r?\n|$)/gm;
const MACHINE_USER_PREFIX =
  /^(?:Context handoff \(|Delegated task \S+ (?:reached a terminal state|is blocked on |(?:completed|failed|cancelled|interrupted)\b|(?:\(.+?\) )?(?:in child thread \S+ )?\[[a-z_]+\])|Background job [0-9a-f]{6,} \[|\[T3 Code:|\[note-context\]|\[pi-curate\]|Attached image\(s\) from tool result:)/;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const verbatimRoleLabel = (label: string): string => label.match(/^\[[^\]]+\]/)?.[0] ?? label;
const isMachineUserText = (txt: string): boolean => {
  const first = txt.split("\n").find((l) => l.trim())?.trim() ?? "";
  return Boolean(first && MACHINE_USER_PREFIX.test(first));
};

export const trimBlankEdgeLines = (text: string): string => text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
export const foldSkillBlocks = (text: string): string => text.replace(SKILL_BLOCK_RE, "[skill: $1]");
export const isCurateDetails = (d: unknown): d is CurateDetails =>
  Boolean(d && typeof d === "object" && (d as { kind?: unknown }).kind === CURATE_KIND);

export function isHumanUserEntry(e: SessionEntry): boolean {
  if (e.type !== "message" || e.message.role !== "user") return false;
  const txt = entryText(e);
  return !isMachineUserText(txt) && (Boolean(txt.trim()) || entryImages(e).length > 0);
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
  } catch { return {}; }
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
  return cfg;
}

export function readCompactionSettings(env: NodeJS.ProcessEnv = process.env) {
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
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid) + suffix) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + suffix;
}

export function windowOfBranch(branch: readonly SessionEntry[]): number {
  let curWin = 1;
  for (const e of branch) {
    if (e.type === "compaction") curWin = isCurateDetails(e.details) ? e.details.window : curWin + 1;
  }
  return curWin;
}

export function resolveThresholds(physicalWindow: number, reserveTokens: number, cfg: CurateConfig) {
  if (!Number.isFinite(physicalWindow) || physicalWindow <= 0) return { reminder: 0, fallback: 0 };
  const fallback = Math.min(cfg.fallbackThresholdTokens, Math.max(1, physicalWindow - Math.max(0, reserveTokens) - 8_000));
  return { reminder: Math.min(cfg.reminderThresholdTokens, Math.max(0, fallback - 24_000)), fallback };
}

type TextOpts = {
  excludeCurateCalls?: boolean;
  pureCodemodeCallIds?: ReadonlySet<string>;
  resolvedCodemodeCallIds?: ReadonlySet<string>;
  maxToolArgs?: number;
};

function isPureCodemodeCurateArgs(args: unknown): boolean {
  const code = args && typeof args === "object" && typeof (args as { code?: unknown }).code === "string" ? (args as { code: string }).code.trim() : "";
  return /\b(?:new_context|history)\s*\(/.test(code) && !/\b(?:read|edit|write|modify|trash|grep|find|ffind|mcp|ask|advisor)\b|\$\s*[(`]/.test(code);
}

function collectCodemodeCallSets(entries: readonly SessionEntry[]) {
  const pureCodemodeCallIds = new Set<string>();
  const resolvedCodemodeCallIds = new Set<string>();
  for (const e of entries) {
    if (e.type !== "message" || e.message.role !== "toolResult" || e.message.toolName !== "codemode") continue;
    const cid = (e.message as { toolCallId?: string }).toolCallId;
    if (!cid) continue;
    resolvedCodemodeCallIds.add(cid);
    if (isCodemodeCurateResult(e)) pureCodemodeCallIds.add(cid);
  }
  return { pureCodemodeCallIds, resolvedCodemodeCallIds };
}

export function collectContextEdits(entries: readonly SessionEntry[]) {
  const edits = new Map<string, { content?: unknown } | null>();
  for (const e of entries) {
    if (e.type === "context_edit") {
      const ce = e as unknown as { targetId?: string; replacement?: { content?: unknown } | null };
      if (typeof ce.targetId === "string") edits.set(ce.targetId, ce.replacement ?? null);
    }
  }
  return edits;
}

function applyContextEdits(entries: readonly SessionEntry[], edits: ReadonlyMap<string, { content?: unknown } | null>): SessionEntry[] {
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

export function extractText(content: unknown, opts?: TextOpts): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => {
      if (!p || typeof p !== "object") return "";
      const b = p as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") return b.text;
      if (b.type === "toolCall" && typeof b.name === "string") {
        if (opts?.excludeCurateCalls) {
          if (b.name === "new_context" || b.name === "history") return "";
          if (b.name === "codemode") {
            const cid = typeof b.id === "string" ? b.id : "";
            if (opts.pureCodemodeCallIds?.has(cid) || (!opts.resolvedCodemodeCallIds?.has(cid) && isPureCodemodeCurateArgs(b.arguments))) return "";
          }
        }
        const raw = JSON.stringify(b.arguments ?? {});
        const args = opts?.maxToolArgs !== undefined && raw.length > opts.maxToolArgs ? `${raw.slice(0, opts.maxToolArgs)}…` : raw;
        return `[toolCall:${b.name}] ${args}`;
      }
      return b.type === "image" ? "[image]" : "";
    })
    .filter(Boolean)
    .join("\n");
}

export const extractImages = (content: unknown): ImageBlock[] =>
  Array.isArray(content)
    ? content.filter((p): p is ImageBlock =>
        Boolean(p && typeof p === "object" && (p as ImageBlock).type === "image" && typeof (p as ImageBlock).data === "string" && typeof (p as ImageBlock).mimeType === "string"))
    : [];

export const entryImages = (e: SessionEntry): ImageBlock[] =>
  e.type === "message" ? extractImages((e.message as { content?: unknown }).content) : e.type === "custom_message" ? extractImages(e.content) : [];

export function entryText(e: SessionEntry, opts?: TextOpts): string {
  if (e.type === "message") {
    const m = e.message as { role?: string; content?: unknown; command?: string; output?: string; excludeFromContext?: boolean };
    if (m.role === "bashExecution") return m.excludeFromContext ? "" : `$ ${m.command ?? ""}${m.output ? `\n${m.output}` : ""}`.trim();
    return extractText(m.content, opts);
  }
  return e.type === "custom_message" ? extractText(e.content, opts) : e.type === "compaction" ? e.summary : "";
}

export const entryRole = (e: SessionEntry): string => {
  if (e.type !== "message") return e.type === "custom_message" ? `custom:${e.customType}` : e.type;
  const m = e.message as { role: string; toolName?: string };
  return m.role === "toolResult" ? `tool:${m.toolName ?? "result"}` : m.role === "bashExecution" ? "bash" : m.role;
};

export function isExcludedCustom(e: SessionEntry, excludeTypes: readonly string[]): boolean {
  if (e.type !== "custom_message") return false;
  const k = (e.details as { piKind?: unknown } | undefined)?.piKind;
  return k === "heartbeat" || k === "protocol" || k === "rollover" || e.customType.startsWith("pi-curate/") || e.customType.startsWith("note-context/") || excludeTypes.includes(e.customType);
}

function extractCitationPreview(s: string): string | null {
  const endTag = s.lastIndexOf("</assistant_citations>");
  const startTag = endTag >= 0 ? s.lastIndexOf("<assistant_citations>", endTag) : -1;
  if (startTag < 0) return null;
  const block = s.slice(startTag + 21, endTag);
  const arrStart = block.indexOf("["), arrEnd = block.lastIndexOf("]");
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
    } catch {}
  }
  if (snippets.length === 0) return null;
  const outside = `${s.slice(0, startTag)}\n${s.slice(endTag + 22)}`
    .split("\n").map((x) => x.replace(/\[assistant-quote-\d+\]/g, "").trim())
    .filter((x) => x.length > 0 && !/^\[skill: [^\]]+\]$/.test(x)).join(" ").replace(/\s+/g, " ").trim();
  const joined = snippets.join("; ");
  return outside ? `${outside} [quote: ${joined}]` : `[quote] ${joined}`;
}

export const firstLine = (s: string, max = 90) => {
  const citPreview = extractCitationPreview(s);
  if (citPreview) return citPreview.length > max ? `${citPreview.slice(0, max - 1)}…` : citPreview;
  const lines = s.split("\n").map((x) => x.trim()).filter(Boolean);
  const src = lines.filter((x) => !/^\[skill: [^\]]+\]$/.test(x));
  let l = "";
  for (const line of src.length > 0 ? src : lines) {
    l = l ? `${l} ${line}` : line;
    if (l.length > max) break;
  }
  return l.length > max ? `${l.slice(0, max - 1)}…` : l;
};

const headTailPreview = (s: string, head = 240, tail = 160): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= head + tail + 5 ? flat : `${flat.slice(0, head)} … ${flat.slice(-tail)}`;
};

const matchSnippet = (text: string, query: string, max = 90): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const idx = flat.toLowerCase().indexOf(norm(query));
  if (idx < 0) return firstLine(text, max);
  const start = Math.max(0, idx - Math.max(12, Math.floor((max - query.length) / 2)));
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

export function isCodemodeCurateResult(tr: SessionEntry): boolean {
  if (tr.type !== "message" || tr.message.role !== "toolResult" || tr.message.toolName !== "codemode") return false;
  const details = (tr.message as { details?: { terminalControl?: unknown; skippedByLatch?: unknown; touchedPaths?: unknown[]; nestedCalls?: { calls?: Array<{ name?: string }> } } }).details;
  if (Array.isArray(details?.touchedPaths) && details.touchedPaths.length > 0) return false;
  if (details?.terminalControl === "new_context" || details?.skippedByLatch === true) return true;
  const nested = (tr.message as { nestedCalls?: { calls?: Array<{ name?: string }> } }).nestedCalls?.calls ?? details?.nestedCalls?.calls;
  return Array.isArray(nested) && nested.length > 0 && nested.every((c) => c?.name === "new_context" || c?.name === "history");
}

function isReadableEvidence(e: SessionEntry, excludeTypes: readonly string[], textOpts: TextOpts): boolean {
  if ((e.type !== "message" && e.type !== "custom_message") || isExcludedCustom(e, excludeTypes)) return false;
  if (e.type === "message") {
    const m = e.message as { role: string; toolName?: string };
    if (m.role === "toolResult" && (m.toolName === "new_context" || m.toolName === "history" || isCodemodeCurateResult(e))) return false;
  }
  return entryText(e, textOpts).trim().length > 0 || entryImages(e).length > 0;
}

type IndexedEntry = { e: SessionEntry; role: string; text: string; foldedText: string; normText: string; normFoldedText: string; isHumanUser: boolean };
type UserPoolItem =
  | { kind: "inherited"; poolIdx: number; id: string; item: CuratedItem; raw: string; folded: string; normFolded: string }
  | { kind: "entry"; poolIdx: number; id: string; hit: IndexedEntry; raw: string; folded: string; normFolded: string };

const indexEntry = (e: SessionEntry, textOpts: TextOpts = { excludeCurateCalls: true }): IndexedEntry => {
  const role = entryRole(e);
  const text = entryText(e, textOpts);
  const foldedText = role === "user" ? foldSkillBlocks(text) : text;
  return { e, role, text, foldedText, normText: norm(text), normFoldedText: norm(foldedText), isHumanUser: isHumanUserEntry(e) };
};

function collectUserPool(inhItems: readonly CuratedItem[], indexed: readonly IndexedEntry[]): UserPoolItem[] {
  const pool: UserPoolItem[] = [];
  const seen = new Set<string>();
  for (const it of inhItems) {
    if (!it.userCarry || seen.has(it.id)) continue;
    seen.add(it.id);
    pool.push({ kind: "inherited", poolIdx: pool.length, id: it.id, item: it, raw: it.body, folded: it.body, normFolded: norm(it.body) });
  }
  for (const h of indexed) {
    if (!h.isHumanUser || seen.has(h.e.id)) continue;
    seen.add(h.e.id);
    pool.push({ kind: "entry", poolIdx: pool.length, id: h.e.id, hit: h, raw: h.text, folded: h.foldedText, normFolded: h.normFoldedText });
  }
  return pool;
}

export function buildUserRoster(context: readonly SessionEntry[], maxKeepItemTokens: number, branch?: readonly SessionEntry[]) {
  const edits = collectContextEdits(branch ?? context);
  const prev = context[0]?.type === "compaction" && isCurateDetails(context[0].details) ? context[0].details : null;
  const inhItems = (prev?.items ?? []).filter((it) => !it.sources.some((sid) => edits.get(sid) === null));
  const pool = collectUserPool(inhItems, applyContextEdits(context, edits).filter(isHumanUserEntry).map((e) => indexEntry(e)));
  const oversized: Array<{ id: string; tokens: number; preview: string }> = [];
  const all: Array<{ id: string; tokens: number; preview: string }> = [];
  let totalTokens = 0;
  for (const u of pool) {
    const tokens = estimateTokens(u.folded);
    totalTokens += tokens;
    const rec = { id: u.id, tokens, preview: firstLine(u.folded, 70) };
    all.push(rec);
    if (u.kind === "entry" && maxKeepItemTokens > 0 && tokens > maxKeepItemTokens) oversized.push(rec);
  }
  return { count: pool.length, totalTokens, oversized, largest: [...all].sort((a, b) => b.tokens - a.tokens).slice(0, 10) };
}

function resolveGeneral(
  anchor: string, allowMulti: boolean, context: readonly SessionEntry[],
  indexed: readonly IndexedEntry[], inhItem: ReadonlyMap<string, CuratedItem>,
  readableBranchById: ReadonlyMap<string, IndexedEntry>,
) {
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
  if (allowMulti) return hits.length <= 5 ? { kind: "entries" as const, hits, fromBranch: false } : { kind: "ambiguous" as const, hits };
  const users = hits.filter((x) => x.role === "user");
  if (users.length === 1) return { kind: "entries" as const, hits: users, fromBranch: false };
  if (hits.length === 2) {
    const tr = hits.find((x) => x.e.type === "message" && x.e.message.role === "toolResult");
    const other = hits.find((x) => x !== tr);
    if (tr && other && findToolOwner(context, tr.e)?.id === other.e.id) return { kind: "entries" as const, hits: [tr], fromBranch: false };
  }
  return { kind: "ambiguous" as const, hits };
}

function resolveUser(
  rawRef: string, userPool: readonly UserPoolItem[],
  inhItem: ReadonlyMap<string, CuratedItem>, indexed: readonly IndexedEntry[],
  readableBranchById: ReadonlyMap<string, IndexedEntry>,
) {
  const q = rawRef.trim();
  if (!q) return { kind: "miss" as const };
  const byId = userPool.find((u) => u.id === q);
  if (byId) return { kind: "hit" as const, target: byId };
  const nonUserInh = inhItem.get(q);
  if (nonUserInh && !nonUserInh.userCarry) return { kind: "not_user" as const, id: nonUserInh.id, role: nonUserInh.kind };
  const nonUserEntry = indexed.find((x) => x.e.id === q && !x.isHumanUser) ?? readableBranchById.get(q);
  if (nonUserEntry && !nonUserEntry.isHumanUser) return { kind: "not_user" as const, id: nonUserEntry.e.id, role: nonUserEntry.role };

  const litExact = userPool.filter((u) => u.folded.trim() === q || u.raw.trim() === q);
  if (litExact.length === 1) return { kind: "hit" as const, target: litExact[0]! };
  if (litExact.length > 1) return { kind: "ambiguous" as const, hits: litExact };
  const nq = norm(q);
  const normExact = userPool.filter((u) => u.normFolded === nq);
  if (normExact.length === 1) return { kind: "hit" as const, target: normExact[0]! };
  if (normExact.length > 1) return { kind: "ambiguous" as const, hits: normExact };

  const sub = userPool.filter((u) => u.raw.includes(q) || u.folded.includes(q));
  const hits = sub.length > 0 ? sub : userPool.filter((u) => u.normFolded.includes(nq));
  if (hits.length === 1) return { kind: "hit" as const, target: hits[0]! };
  if (hits.length > 1) return { kind: "ambiguous" as const, hits };
  return { kind: "miss" as const };
}

interface RewriteDraft {
  explicitId?: string; label: string; body: string;
  sources: string[]; totalImgs: number; userCarry: boolean; window: number;
}

export function makeVerbatimItem(
  e: SessionEntry, window: number, maxTokens: number, suffix: string, owner?: SessionEntry,
): CuratedItem {
  const role = entryRole(e);
  const folded = role === "user" ? foldSkillBlocks(entryText(e, { excludeCurateCalls: true })) : entryText(e, { excludeCurateCalls: true });
  const rawBody = owner ? `${entryText(owner, { excludeCurateCalls: true, maxToolArgs: 400 })}\n${folded}` : folded;
  const imgs = entryImages(e).length;
  return {
    id: e.id, kind: "verbatim", label: `[${role}]`,
    body: truncateTokens(trimBlankEdgeLines(rawBody), maxTokens, suffix),
    sources: [...new Set([owner?.id, e.id].filter((id): id is string => Boolean(id)))],
    window, ...(imgs > 0 ? { imageCount: imgs } : {}), ...(isHumanUserEntry(e) ? { userCarry: true } : {}),
  };
}

function resolveUserActions(
  params: { window: number; dropUserItems?: readonly string[]; replaceUserItems?: readonly { id?: string; label: string; body: string; targets?: readonly string[]; anchors?: readonly string[] }[]; rewrites?: readonly { id?: string; label: string; body: string; anchors?: readonly string[] }[] },
  userPool: readonly UserPoolItem[], inhItem: ReadonlyMap<string, CuratedItem>,
  indexed: readonly IndexedEntry[], context: readonly SessionEntry[], rawBranch: readonly SessionEntry[],
  readableBranchById: ReadonlyMap<string, IndexedEntry>, errors: string[],
) {
  const droppedUserIds = new Set<string>();
  const replacedUserIds = new Set<string>();
  const rewriteDrafts: RewriteDraft[] = [];
  const replaceSlotByTargetId = new Map<string, number>();

  const resolveAnchors = (ctxTag: string, rawAnchors: readonly string[], sources: string[], seenImgIds: Set<string>): number => {
    let imgs = 0;
    for (const rawA of rawAnchors) {
      const a = typeof rawA === "string" ? rawA.trim() : "";
      if (!a) { errors.push(`${ctxTag}: blank anchor is not allowed`); continue; }
      const r = resolveGeneral(a, true, context, indexed, inhItem, readableBranchById);
      if (r.kind === "miss") errors.push(`${ctxTag}: anchor not found: "${a.slice(0, 60)}"`);
      else if (r.kind === "ambiguous") {
        const sample = r.hits.slice(-3).map((h) => `[${h.e.id} ${h.role}] ${matchSnippet(h.foldedText, a, 45)}`).join(" | ");
        errors.push(`${ctxTag}: anchor matched ${r.hits.length} entries ("${a.slice(0, 40)}"): ${sample} — copy a unique 15-35 char phrase or ID (max 5 matches)`);
      } else if (r.kind === "inherited") {
        sources.push(...r.item.sources);
        if (!seenImgIds.has(`inh:${r.item.id}`)) { seenImgIds.add(`inh:${r.item.id}`); imgs += r.item.imageCount ?? 0; }
      } else {
        const pool = r.fromBranch ? rawBranch : context;
        for (const h of r.hits) {
          const owner = findToolOwner(pool, h.e);
          if (owner) sources.push(owner.id);
          sources.push(h.e.id);
          if (!seenImgIds.has(h.e.id)) { seenImgIds.add(h.e.id); imgs += entryImages(h.e).length; }
        }
      }
    }
    return imgs;
  };

  for (const rawRef of params.dropUserItems ?? []) {
    const ref = typeof rawRef === "string" ? rawRef.trim() : "";
    if (!ref) { errors.push("dropUserItems: blank entry is not allowed"); continue; }
    const r = resolveUser(ref, userPool, inhItem, indexed, readableBranchById);
    if (r.kind === "miss") errors.push(`dropUserItems: user item not found: "${ref.slice(0, 60)}" (must match a current human user message or inherited carry=user ID)`);
    else if (r.kind === "not_user") errors.push(`dropUserItems: entry [${r.id}] (${r.role}) is not a carried human user item (non-user items are already dropped by default)`);
    else if (r.kind === "ambiguous") {
      const sample = r.hits.slice(-3).map((u) => `[${u.id}] ${matchSnippet(u.folded, ref, 45)}`).join(" | ");
      errors.push(`dropUserItems: "${ref.slice(0, 40)}" matched ${r.hits.length} user items: ${sample} — use exact ID or longer quote`);
    } else droppedUserIds.add(r.target.id);
  }

  for (const rep of params.replaceUserItems ?? []) {
    const label = String(rep.label ?? "").trim(), body = String(rep.body ?? "").trim(), tag = label || "(unnamed)";
    if (!label || !body) { errors.push(`replaceUserItems("${tag}"): requires non-empty label and body (use dropUserItems to delete without replacement)`); continue; }
    if (!rep.targets?.length) { errors.push(`replaceUserItems("${tag}"): requires at least one target user item`); continue; }
    const sources: string[] = [];
    const seenImgIds = new Set<string>();
    let totalImgs = 0, earliestPoolIdx = Infinity, earliestTargetId: string | null = null, earliestWindow = params.window;
    for (const rawT of rep.targets) {
      const t = typeof rawT === "string" ? rawT.trim() : "";
      if (!t) { errors.push(`replaceUserItems("${tag}"): blank target is not allowed`); continue; }
      const r = resolveUser(t, userPool, inhItem, indexed, readableBranchById);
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
          if (!seenImgIds.has(`inh:${r.target.item.id}`)) { seenImgIds.add(`inh:${r.target.item.id}`); totalImgs += r.target.item.imageCount ?? 0; }
        } else {
          sources.push(tid);
          if (!seenImgIds.has(tid)) { seenImgIds.add(tid); totalImgs += entryImages(r.target.hit.e).length; }
        }
      }
    }
    totalImgs += resolveAnchors(`replaceUserItems("${tag}")`, rep.anchors ?? [], sources, seenImgIds);
    if (earliestTargetId !== null) replaceSlotByTargetId.set(earliestTargetId, rewriteDrafts.length);
    rewriteDrafts.push({ explicitId: rep.id?.trim().slice(0, 48) || undefined, label, body: truncateTokens(body, 3_000), sources: [...new Set(sources)], totalImgs, userCarry: true, window: earliestWindow });
  }

  for (const rw of params.rewrites ?? []) {
    const label = String(rw.label ?? "").trim(), body = String(rw.body ?? "").trim();
    if (!label || !body) { errors.push("rewrites: each item requires non-empty label and body (use dropUserItems to remove user items)"); continue; }
    if (!rw.anchors?.length) { errors.push(`rewrites("${label}"): requires at least one anchor (use sections for unbacked notes)`); continue; }
    const sources: string[] = [];
    const totalImgs = resolveAnchors(`rewrites("${label}")`, rw.anchors, sources, new Set<string>());
    rewriteDrafts.push({ explicitId: rw.id?.trim().slice(0, 48) || undefined, label, body: truncateTokens(body, 3_000), sources: [...new Set(sources)], totalImgs, userCarry: false, window: params.window });
  }

  return { suppressedUserIds: new Set([...droppedUserIds, ...replacedUserIds]), rewriteDrafts, replaceSlotByTargetId };
}

function assembleItems(
  params: { window: number; reason: RolloverReason; context: readonly SessionEntry[]; keep?: readonly string[]; maxKeepItemTokens?: number },
  inhItems: readonly CuratedItem[], inhItem: ReadonlyMap<string, CuratedItem>,
  indexed: readonly IndexedEntry[], readableBranchById: ReadonlyMap<string, IndexedEntry>,
  actions: ReturnType<typeof resolveUserActions>, errors: string[],
): CuratedItem[] {
  type Slot = { kind: "item"; item: CuratedItem } | { kind: "replace"; draftIdx: number };
  const userSlots: Slot[] = [];
  const tailItems: CuratedItem[] = [];
  const placedReplace = new Set<number>();
  const seen = new Set<string>();
  const maxKeep = params.maxKeepItemTokens ?? DEFAULT_CONFIG.maxKeepItemTokens;
  const hardCap = maxKeep > 0 ? Math.max(6_000, maxKeep) : 6_000;

  const pushVerbatim = (h: IndexedEntry, via: "keep" | "auto-user", emit: (it: CuratedItem) => void) => {
    if (seen.has(h.e.id)) return;
    seen.add(h.e.id);
    const owner = findToolOwner(params.context, h.e);
    const rawBody = trimBlankEdgeLines(owner ? `${entryText(owner, { excludeCurateCalls: true, maxToolArgs: 400 })}\n${h.foldedText}` : h.foldedText);
    const bodyTokens = estimateTokens(rawBody);
    if (maxKeep > 0 && bodyTokens > maxKeep) {
      if (params.reason === "fallback") {
        emit(makeVerbatimItem(h.e, params.window, maxKeep, "\n… (truncated under forced rollover; use history({ id }) for full text)", owner));
        return;
      }
      const hint = via === "auto-user"
        ? `use replaceUserItems: [{ label: "...", body: "...", targets: ["${h.e.id}"] }] or dropUserItems: ["${h.e.id}"]`
        : `use rewrites: [{ label: "...", body: "...", anchors: ["${h.e.id}"] }] (or inspect via history({ id: "${h.e.id}" }))`;
      errors.push(`${via === "auto-user" ? "auto-kept user" : "keep"}: entry [${h.e.id}] (${h.role}) is ~${bodyTokens} tokens (${rawBody.length} chars, limit ${maxKeep}). Preview: "${headTailPreview(rawBody)}" — ${hint}`);
      return;
    }
    emit(makeVerbatimItem(h.e, params.window, hardCap, "\n… (truncated; use history({ id }) for full text)", owner));
  };

  const placeUserSlot = (id: string, onKeep: () => void) => {
    const repIdx = actions.replaceSlotByTargetId.get(id);
    if (repIdx !== undefined) {
      if (!placedReplace.has(repIdx)) { placedReplace.add(repIdx); userSlots.push({ kind: "replace", draftIdx: repIdx }); }
      return;
    }
    if (!actions.suppressedUserIds.has(id) && !seen.has(id)) onKeep();
  };

  for (const it of inhItems) if (it.userCarry) placeUserSlot(it.id, () => { seen.add(it.id); userSlots.push({ kind: "item", item: it }); });
  for (const h of indexed) if (h.isHumanUser) placeUserSlot(h.e.id, () => pushVerbatim(h, "auto-user", (it) => userSlots.push({ kind: "item", item: it })));

  for (const raw of params.keep ?? []) {
    const r = resolveGeneral(raw, false, params.context, indexed, inhItem, readableBranchById);
    if (r.kind === "miss") errors.push(`keep: anchor not found: "${raw.slice(0, 60)}" (copy a unique 15-35 char verbatim phrase or use history({ query }))`);
    else if (r.kind === "ambiguous") {
      const sample = r.hits.slice(-3).map((h) => `[${h.e.id} ${h.role}] ${matchSnippet(h.foldedText, raw, 50)}`).join(" | ");
      errors.push(`keep: anchor matched ${r.hits.length} entries ("${raw.slice(0, 40)}"): ${sample} — use a longer unique 15-35 char phrase or ID`);
    } else if (r.kind === "inherited") {
      if (actions.suppressedUserIds.has(r.item.id)) errors.push(`keep: entry [${r.item.id}] cannot be both kept and dropped/replaced`);
      else if (!seen.has(r.item.id)) { seen.add(r.item.id); tailItems.push(r.item); }
    } else {
      const h = r.hits[0]!;
      if (actions.suppressedUserIds.has(h.e.id)) errors.push(`keep: entry [${h.e.id}] cannot be both kept and dropped/replaced`);
      else pushVerbatim(h, "keep", (it) => tailItems.push(it));
    }
  }

  const finalizedReplace = new Map<number, CuratedItem>();
  let seq = 1;
  actions.rewriteDrafts.forEach((rw, idx) => {
    let id: string;
    if (rw.explicitId) {
      if (seen.has(rw.explicitId)) { errors.push(`rewrites/replaceUserItems: duplicate item id "${rw.explicitId}"`); return; }
      id = rw.explicitId;
    } else {
      do { id = `w${params.window}-item-${seq++}`; } while (seen.has(id));
    }
    seen.add(id);
    const finalized: CuratedItem = {
      id, kind: "rewrite", label: rw.label, body: rw.body, sources: rw.sources, window: rw.window,
      ...(rw.totalImgs > 0 ? { imageCount: rw.totalImgs } : {}), ...(rw.userCarry ? { userCarry: true } : {}),
    };
    if (rw.userCarry && placedReplace.has(idx)) finalizedReplace.set(idx, finalized);
    else tailItems.push(finalized);
  });

  const out: CuratedItem[] = [];
  for (const slot of userSlots) {
    if (slot.kind === "item") out.push(slot.item);
    else { const rep = finalizedReplace.get(slot.draftIdx); if (rep) out.push(rep); }
  }
  return [...out, ...tailItems];
}

export function buildHandoff(params: {
  window: number; reason: RolloverReason; context: readonly SessionEntry[]; branch?: readonly SessionEntry[];
  excludeTypes: readonly string[]; excludeEntryId?: string | null; maxHandoffTokens: number; maxKeepItemTokens?: number;
  codemodeVarsLine?: string | null; verifiedEffectsBlock?: string | null; activePagesBlock?: string | null; keepSections?: readonly string[]; sections?: Record<string, string>;
  keep?: readonly string[]; rewrites?: readonly { id?: string; label: string; body: string; anchors?: readonly string[] }[];
  replaceUserItems?: readonly { id?: string; label: string; body: string; targets?: readonly string[]; anchors?: readonly string[] }[];
  dropUserItems?: readonly string[];
}): { ok: true; sections: HandoffSection[]; items: CuratedItem[]; omittedUserIds: string[]; summary: string } | { ok: false; errors: string[] } {
  const rawBranch = params.branch ?? params.context;
  const edits = collectContextEdits(rawBranch);
  const effContext = applyContextEdits(params.context, edits);
  const effBranch = applyContextEdits(rawBranch, edits);
  const prev = params.context[0]?.type === "compaction" && isCurateDetails(params.context[0].details) ? params.context[0].details : null;
  const inhSec = new Map((prev?.sections ?? []).map((s) => [s.name, s]));
  const inhItems = (prev?.items ?? []).filter((it) => !it.sources.some((sid) => edits.get(sid) === null));
  const inhItem = new Map(inhItems.map((it) => [it.id, it]));
  const textOpts: TextOpts = { excludeCurateCalls: true, ...collectCodemodeCallSets(effBranch) };
  const indexed = effContext.filter((e) => e.id !== params.excludeEntryId && isReadableEvidence(e, params.excludeTypes, textOpts)).map((e) => indexEntry(e, textOpts));
  const readableBranchById = new Map<string, IndexedEntry>();
  for (const e of effBranch) {
    if (e.id !== params.excludeEntryId && isReadableEvidence(e, params.excludeTypes, textOpts)) readableBranchById.set(e.id, indexEntry(e, textOpts));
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
    if (!SECTION_RE.test(name)) { errors.push(`sections: invalid name "${rawName}"`); continue; }
    const body = String(rawBody ?? "").trim();
    if (body) secMap.set(name, { name, body, window: nextWin });
    else secMap.delete(name);
  }

  const userPool = collectUserPool(inhItems, indexed);
  const actions = resolveUserActions(params, userPool, inhItem, indexed, effContext, effBranch, readableBranchById, errors);
  const items = assembleItems({ ...params, context: effContext }, inhItems, inhItem, indexed, readableBranchById, actions, errors);
  if (errors.length > 0) return { ok: false, errors };

  const sections = [...secMap.values()];
  if (sections.length === 0 && items.length === 0) {
    return { ok: false, errors: ["new_context requires at least one surviving section or evidence item (v3 is single-step; no outline preview needed)"] };
  }
  const base = { window: nextWin, previousWindow: params.window, reason: params.reason, curated: true, sections, items, codemodeVarsLine: null, verifiedEffectsBlock: params.verifiedEffectsBlock ?? null, activePagesBlock: params.activePagesBlock ?? null };
  const totalToks = estimateTokens(renderSummary(base));
  if (totalToks > params.maxHandoffTokens && params.reason !== "fallback") {
    const parts = [
      ...(params.verifiedEffectsBlock ? [{ tag: "verified_effects", toks: estimateTokens(params.verifiedEffectsBlock) }] : []),
      ...(params.activePagesBlock ? [{ tag: "active_pages", toks: estimateTokens(params.activePagesBlock) }] : []),
      ...sections.map((s) => ({ tag: `section:${s.name}`, toks: estimateTokens(s.body) })),
      ...items.map((it) => ({ tag: `${it.userCarry ? "user-carry" : it.kind}:${it.id}`, toks: estimateTokens(it.body) })),
    ].sort((a, b) => b.toks - a.toks).slice(0, 12).map((p) => `${p.tag} ~${p.toks}t`).join(", ");
    return { ok: false, errors: [`handoff is ~${totalToks} tokens (budget ${params.maxHandoffTokens}); largest: ${parts} — trim sections, or condense/drop old user items via replaceUserItems / dropUserItems`] };
  }
  const fitted = fitItemsAndRender({ ...base, codemodeVarsLine: params.codemodeVarsLine ?? null }, params.maxHandoffTokens);
  return { ok: true, sections, items: fitted.items, omittedUserIds: fitted.omittedUserIds, summary: fitted.summary };
}

export function renderSummary(i: {
  window: number; previousWindow: number; reason: RolloverReason; curated: boolean;
  sections: readonly HandoffSection[]; items: readonly CuratedItem[]; codemodeVarsLine: string | null;
  omittedUserIds?: readonly string[];
  verifiedEffectsBlock?: string | null;
  activePagesBlock?: string | null;
}): string {
  const out = [
    `Context window #${i.window} started (previous #${i.previousWindow}, reason: ${i.reason}${i.curated ? "" : ", mechanical fallback"}).`,
    "Use history({ id }) to inspect any [history: ...] entry verbatim (including original images), or history({ query | list: true }) to search earlier entries.",
  ];
  if (i.omittedUserIds?.length) {
    out.push(`Notice: ${i.omittedUserIds.length} older user-carried item(s) omitted due to rollover budget (${i.omittedUserIds.join(", ")}); use history({ id }) to inspect if needed.`);
  }
  if (i.verifiedEffectsBlock) out.push("", i.verifiedEffectsBlock);
  if (i.activePagesBlock) out.push("", i.activePagesBlock);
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
      out.push(`### [item id=${it.id} kind=${it.kind}${carry} window=#${it.window}]${displayLabel ? ` ${displayLabel}` : ""}${refs}${img}`, it.body);
    }
  }
  if (i.codemodeVarsLine) out.push("", "## Codemode VM Snapshot", i.codemodeVarsLine);
  return out.join("\n");
}

export function fitItemsAndRender(input: Parameters<typeof renderSummary>[0], maxTokens: number) {
  const omittedUserIds = [...(input.omittedUserIds ?? [])];
  const full = renderSummary(input);
  if (estimateTokens(full) <= maxTokens) return { summary: full, items: [...input.items], omittedUserIds };
  let cur = renderSummary({ ...input, codemodeVarsLine: null });
  if (estimateTokens(cur) <= maxTokens) return { summary: cur, items: [...input.items], omittedUserIds };
  const items = [...input.items];
  while (items.length > 0 && estimateTokens(cur) > maxTokens) {
    const nonUserIdx = items.findIndex((it) => !it.userCarry);
    if (nonUserIdx >= 0) items.splice(nonUserIdx, 1);
    else omittedUserIds.push(items.shift()!.id);
    cur = renderSummary({ ...input, items, omittedUserIds, codemodeVarsLine: null });
  }
  return { summary: estimateTokens(cur) <= maxTokens ? cur : truncateTokens(cur, maxTokens), items, omittedUserIds };
}

export function queryHistory(
  branch: readonly SessionEntry[],
  params: { id?: string; query?: string; list?: boolean; limit?: number; offset?: number; window?: number; order?: "newest" | "oldest" },
  excludeTypes: readonly string[], maxChars: number,
): { text: string; images: ImageBlock[] } {
  const effBranch = applyContextEdits(branch, collectContextEdits(branch));
  const textOpts: TextOpts = { excludeCurateCalls: true, ...collectCodemodeCallSets(effBranch) };
  if (params.id) {
    const t = effBranch.find((e) => e.id === params.id);
    if (!t || !isReadableEvidence(t, excludeTypes, {})) return { text: `Entry "${params.id}" not found on this branch.`, images: [] };
    const full = entryText(t);
    const start = Math.max(0, Math.floor(params.offset ?? 0));
    const slice = full.slice(start, start + maxChars);
    const more = start + maxChars < full.length ? `\n… (${full.length - start - maxChars} more chars; pass offset: ${start + maxChars})` : "";
    return { text: `[${t.id}] (${entryRole(t)})\n${slice}${more}`, images: start === 0 ? entryImages(t) : [] };
  }

  let curWin = 1;
  const readable: Array<{ e: SessionEntry; win: number; role: string; text: string; displayText: string }> = [];
  for (const e of effBranch) {
    if (e.type === "compaction") { curWin = isCurateDetails(e.details) ? e.details.window : curWin + 1; continue; }
    if (!isReadableEvidence(e, excludeTypes, textOpts)) continue;
    const role = entryRole(e), text = entryText(e, textOpts);
    readable.push({ e, win: curWin, role, text, displayText: role === "user" ? foldSkillBlocks(text) : text });
  }

  const limit = Math.min(50, Math.max(1, Math.floor(params.limit ?? 20)));
  const offset = Math.max(0, Math.floor(params.offset ?? 0));
  const order = params.order ?? "newest";
  const winFilter = typeof params.window === "number" && Number.isFinite(params.window) ? Math.floor(params.window) : null;
  const q = params.query ? norm(params.query) : null;
  let matched = readable.filter((r) => (winFilter === null || r.win === winFilter) && (!q || norm(r.text).includes(q) || norm(r.displayText).includes(q)));
  if (order === "newest") matched = matched.reverse();
  const page = matched.slice(offset, offset + limit);
  const winTag = winFilter !== null ? ` [window #${winFilter}]` : "";
  const head = q ? `Search "${params.query}"${winTag}: ${matched.length} hit(s)` : `Branch entries${winTag}: ${matched.length} total`;
  const lines = page.map((r) => `- [${r.e.id}] (w${r.win} ${r.role}) ${params.query ? matchSnippet(r.displayText, params.query, 90) : firstLine(r.displayText, 90)}`);
  const hint = q && matched.length === 0 ? ["(Note: history() searches the active branch across rollover windows only; for folded/archived branches, use session.search(q, { scope: \"archive\" }) or acm_timeline({ view: \"search\", scope: \"archive\", query }).)"] : [];
  return { text: [`${head} (${order}, showing ${page.length ? offset + 1 : 0}–${offset + page.length})`, ...lines, ...hint].join("\n"), images: [] };
}
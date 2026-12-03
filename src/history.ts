import type { SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { collectContextEdits, cutAt, effectiveContextMessages } from "./gate.ts";

export const CURATE_DETAILS_KIND = "pi-curate/rollover";
export const LEGACY_NOTE_CONTEXT_KIND = "note-context/rollover";
export const LEGACY_NOTEBOOK_ENTRY_TYPE = "note-context/notebook";
export const NEW_CONTEXT_TOOL_NAME = "new_context";
export const HISTORY_TOOL_NAME = "history";

export type HistoryRole = "user" | "assistant" | "tool" | "compaction" | "branch_summary" | "notebook" | "bash" | "custom";
export type PiMessageKind = "heartbeat" | "protocol" | "rollover";

const PI_MESSAGE_KINDS: ReadonlySet<string> = new Set<PiMessageKind>(["heartbeat", "protocol", "rollover"]);

export function getPiMessageKind(entry: unknown): PiMessageKind | undefined {
  if (!entry || typeof entry !== "object") return undefined;
  const details = (entry as { details?: unknown }).details;
  if (!details || typeof details !== "object") return undefined;
  const kind = (details as { piKind?: unknown }).piKind;
  return typeof kind === "string" && PI_MESSAGE_KINDS.has(kind) ? (kind as PiMessageKind) : undefined;
}

export const PROTOCOL_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  "pi-curate/reminder",
  "pi-curate/maintenance",
  "pi-curate/idle-tidy",
  "pi-curate/continue",
  "pi-curate/tidy-continue",
  "note-context/reminder",
  "note-context/maintenance",
  "note-context/idle-tidy",
  "note-context/continue",
  "note-context/tidy-continue",
  "note-context/status",
]);

export interface ImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ToolCallMeta {
  toolCallId: string;
  assistantEntryId: string;
  toolName: string;
  summary: string;
  /** True when summary came from an explicit description field (e.g. codemode.description). */
  isExplicitDesc: boolean;
  /** Full untruncated description/command/path text for history search matching. */
  fullSearchText?: string;
  argsJson: string;
  skillPaths: string[];
}

export interface HistoryItem {
  id: string;
  role: HistoryRole;
  window: number;
  timestamp: string;
  /** Allowed display text for this entry (thinking excluded; non-text uses placeholders). */
  text: string;
  /** Short readable label; for toolResult includes linked call description when available. */
  label: string;
  /** Searchable linked metadata (e.g. tool call description) kept separate from raw output text. */
  metaSearchText?: string;
  toolCallId?: string;
  toolName?: string;
  callEntryId?: string;
  skillPaths?: string[];
  /** Allowed original image attachments when this entry is visible (not omitted by context_edit). */
  images?: ImageAttachment[];
  /** True when hidden by context_edit(null): excluded from search/list discovery. */
  omitted?: boolean;
}

export function isAnyRolloverDetails(details: unknown): boolean {
  if (!details || typeof details !== "object") return false;
  const kind = (details as Record<string, unknown>)["kind"];
  return kind === CURATE_DETAILS_KIND || kind === LEGACY_NOTE_CONTEXT_KIND;
}

export function currentWindow(branch: readonly SessionEntry[]): number {
  let w = 1;
  for (const e of branch) {
    if (e.type === "compaction" && isAnyRolloverDetails(e.details)) w++;
  }
  return w;
}

function firstLine(s: string, max = 120): string {
  const line = s.split("\n").find((l) => l.trim().length > 0) ?? "";
  const trimmed = line.trim();
  return trimmed.length > max ? `${trimmed.slice(0, cutAt(trimmed, max - 1))}…` : trimmed;
}

function fullJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return "[unserializable]";
  }
}

function shortPath(p: string): string {
  const home = process.env["HOME"];
  return home && p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

function isSkillPath(p: string): boolean {
  return /(^|\/)SKILL\.md$/i.test(p.trim());
}

export function summarizeToolCall(
  toolName: string,
  args: unknown,
): { summary: string; isExplicitDesc: boolean; skillPaths: string[]; fullSearchText?: string } {
  const rec = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const skillPaths: string[] = [];

  if (toolName === "codemode") {
    const desc = typeof rec["description"] === "string" ? rec["description"].trim() : "";
    if (desc) return { summary: firstLine(desc, 110), isExplicitDesc: true, skillPaths, fullSearchText: desc };
    const code = typeof rec["code"] === "string" ? rec["code"] : "";
    return { summary: firstLine(code, 110) || "codemode", isExplicitDesc: false, skillPaths };
  }
  if (toolName === "bash" || toolName === "bash_bg") {
    const rawCmd = typeof rec["command"] === "string" ? rec["command"].trim() : "";
    const cmd = rawCmd ? firstLine(rawCmd, 110) : "";
    return { summary: cmd || toolName, isExplicitDesc: Boolean(cmd), skillPaths, fullSearchText: rawCmd || undefined };
  }
  if (toolName === "read" || toolName === "edit" || toolName === "write") {
    const p = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    if (toolName === "read" && p && isSkillPath(p)) skillPaths.push(shortPath(p));
    return { summary: p ? shortPath(p) : toolName, isExplicitDesc: Boolean(p), skillPaths, fullSearchText: p || undefined };
  }
  for (const key of ["description", "query", "pattern", "path", "url", "task", "prompt", "name"]) {
    const v = rec[key];
    if (typeof v === "string" && v.trim()) {
      const trimmed = v.trim();
      return { summary: firstLine(trimmed, 110), isExplicitDesc: true, skillPaths, fullSearchText: trimmed };
    }
  }
  return { summary: toolName, isExplicitDesc: false, skillPaths };
}

export function extractCodemodeFactsSummary(details: unknown): { summary?: string; skillPaths: string[] } {
  const skillPaths: string[] = [];
  if (!details || typeof details !== "object" || Array.isArray(details)) return { skillPaths };
  const facts = (details as Record<string, unknown>)["facts"];
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) return { skillPaths };
  const rec = facts as Record<string, unknown>;
  const parts: string[] = [];
  if (Array.isArray(rec["skills"])) {
    for (const s of rec["skills"]) {
      if (typeof s === "string" && s.trim()) skillPaths.push(shortPath(s.trim()));
    }
  }
  if (Array.isArray(rec["files"]) && rec["files"].length > 0) {
    const files = rec["files"].filter((x): x is string => typeof x === "string" && x.length > 0).map(shortPath);
    if (files.length > 0) parts.push(`edited ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` +${files.length - 3}` : ""}`);
  }
  if (Array.isArray(rec["commits"]) && rec["commits"].length > 0) {
    parts.push(`commit ${String(rec["commits"][0]).slice(0, 50)}`);
  }
  return { summary: parts.length > 0 ? parts.join("; ") : undefined, skillPaths };
}

/**
 * Resolve toolResult -> nearest preceding matching toolCall in chronological order.
 * Handles imported sessions where toolCallId strings may repeat across turns without
 * later calls overwriting earlier pairings.
 * When `respectEdits` is supplied, omitted/replaced assistant entries never leak hidden call args.
 */
export function buildResultToCallMap(
  entries: readonly SessionEntry[],
  respectEdits?: ReadonlyMap<string, { content: unknown } | null>,
): Map<string, ToolCallMeta> {
  const latestCallById = new Map<string, ToolCallMeta>();
  const byResultEntryId = new Map<string, ToolCallMeta>();

  for (const e of entries) {
    if (e.type !== "message") continue;
    if (e.message.role === "assistant") {
      if (respectEdits) {
        // Clear any prior same-ID call before applying this assistant's effective calls so an omitted or replaced
        // assistant never causes a subsequent toolResult to borrow an older call with the same toolCallId.
        if (Array.isArray(e.message.content)) {
          for (const part of e.message.content) {
            if (part.type === "toolCall") latestCallById.delete(part.id);
          }
        }
        const eff = effectiveContextMessages(e, respectEdits);
        if (eff.length === 0) continue; // omitted assistant: never expose its toolCall args
        const content = (eff[0] as { content?: unknown }).content;
        if (!Array.isArray(content)) continue;
        for (const part of content) {
          if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "toolCall") continue;
          const tc = part as { id: string; name: string; arguments: unknown };
          const { summary, isExplicitDesc, skillPaths, fullSearchText } = summarizeToolCall(tc.name, tc.arguments);
          latestCallById.set(tc.id, {
            toolCallId: tc.id,
            assistantEntryId: e.id,
            toolName: tc.name,
            summary,
            isExplicitDesc,
            fullSearchText,
            argsJson: fullJson(tc.arguments),
            skillPaths,
          });
        }
      } else if (Array.isArray(e.message.content)) {
        for (const part of e.message.content) {
          if (part.type !== "toolCall") continue;
          const { summary, isExplicitDesc, skillPaths, fullSearchText } = summarizeToolCall(part.name, part.arguments);
          latestCallById.set(part.id, {
            toolCallId: part.id,
            assistantEntryId: e.id,
            toolName: part.name,
            summary,
            isExplicitDesc,
            fullSearchText,
            argsJson: fullJson(part.arguments),
            skillPaths,
          });
        }
      }
      continue;
    }
    if (e.message.role === "toolResult") {
      const meta = latestCallById.get(e.message.toolCallId);
      if (meta) byResultEntryId.set(e.id, meta);
    }
  }
  return byResultEntryId;
}

export function pickToolResultDescription(
  toolName: string,
  meta: ToolCallMeta | undefined,
  cmFactsSummary: string | undefined,
  fallbackText?: string,
): string {
  // Priority for codemode: explicit arguments.description -> details.facts summary -> code first line -> fallback
  if (toolName === "codemode") {
    if (meta?.isExplicitDesc && meta.summary) return meta.summary;
    if (cmFactsSummary) return cmFactsSummary;
    if (meta?.summary && meta.summary !== "codemode") return meta.summary;
    return fallbackText ?? "";
  }
  if (meta && meta.summary && meta.summary !== toolName) return meta.summary;
  if (cmFactsSummary) return cmFactsSummary;
  return fallbackText ?? "";
}

export function extractImages(content: unknown): ImageAttachment[] {
  if (!Array.isArray(content)) return [];
  const out: ImageAttachment[] = [];
  for (const part of content) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "image" &&
      typeof (part as { data?: unknown }).data === "string" &&
      typeof (part as { mimeType?: unknown }).mimeType === "string"
    ) {
      out.push({
        type: "image",
        data: (part as { data: string }).data,
        mimeType: (part as { mimeType: string }).mimeType,
      });
    }
  }
  return out;
}

export function contentText(content: string | readonly { type: string; text?: string }[] | null | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c.type === "text" ? (c.text ?? "") : `[${c.type}]`)).join("\n");
}

function renderLegacyNotebook(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const sections = (data as { sections?: unknown }).sections;
  if (!sections || typeof sections !== "object" || Array.isArray(sections)) return null;
  const entries = Object.entries(sections as Record<string, unknown>).filter(
    ([, v]) => typeof v === "string" && v.trim().length > 0,
  );
  if (entries.length === 0) return null;
  return entries.map(([k, v]) => `## ${k}\n${String(v).trim()}`).join("\n\n");
}

export function indexBranch(
  branch: readonly SessionEntry[],
  boundaryDrafts: readonly SessionBoundaryDraft[] = [],
): HistoryItem[] {
  const edits = collectContextEdits(branch, boundaryDrafts);
  // Respect context_edit(null) so hidden assistant toolCall args never leak via visible toolResult labels/search (fixes B6).
  const resultToCall = buildResultToCallMap(branch, edits);
  const items: HistoryItem[] = [];
  let window = 1;
  for (const e of branch) {
    const item = toItem(e, window, resultToCall, edits);
    if (item) items.push(item);
    if (e.type === "compaction" && isAnyRolloverDetails(e.details)) window++;
  }
  return items;
}

function toItem(
  e: SessionEntry,
  window: number,
  resultToCall: ReadonlyMap<string, ToolCallMeta>,
  edits: ReadonlyMap<string, { content: unknown } | null>,
): HistoryItem | null {
  const omitted = edits.get(e.id) === null;
  switch (e.type) {
    case "message": {
      const m = e.message;
      switch (m.role) {
        case "user": {
          const text = contentText(m.content);
          const images = omitted ? [] : extractImages(m.content);
          const imgSuffix = images.length > 0 ? ` [${images.length} image${images.length === 1 ? "" : "s"}]` : "";
          return {
            id: e.id,
            role: "user",
            window,
            timestamp: e.timestamp,
            text,
            label: `${firstLine(text) || "(image message)"}${imgSuffix}`,
            images: images.length > 0 ? images : undefined,
            omitted: omitted || undefined,
          };
        }
        case "assistant": {
          const parts: string[] = [];
          if (Array.isArray(m.content)) {
            for (const c of m.content) {
              if (c.type === "text") parts.push(c.text);
              else if (c.type === "toolCall" && c.name !== HISTORY_TOOL_NAME) parts.push(`${c.name}(${fullJson(c.arguments)})`);
            }
          }
          const text = parts.join("\n");
          return { id: e.id, role: "assistant", window, timestamp: e.timestamp, text, label: firstLine(text), omitted: omitted || undefined };
        }
        case "toolResult": {
          if (m.toolName === HISTORY_TOOL_NAME) return null;
          const text = contentText(m.content);
          const images = omitted ? [] : extractImages(m.content);
          const meta = resultToCall.get(e.id);
          const cmFacts = m.toolName === "codemode" ? extractCodemodeFactsSummary(m.details) : { skillPaths: [] };
          const skillPaths = [...new Set([...(meta?.skillPaths ?? []), ...cmFacts.skillPaths])];
          const desc = pickToolResultDescription(m.toolName, meta, cmFacts.summary);
          const label = desc ? `${m.toolName}: ${desc}` : `${m.toolName} result`;
          return {
            id: e.id,
            role: "tool",
            window,
            timestamp: e.timestamp,
            text,
            label,
            metaSearchText: !omitted && (desc || meta?.fullSearchText)
              ? `${m.toolName} ${desc} ${meta?.fullSearchText ?? ""} ${skillPaths.join(" ")}`.trim()
              : undefined,
            toolCallId: m.toolCallId,
            toolName: m.toolName,
            callEntryId: meta?.assistantEntryId,
            skillPaths: skillPaths.length > 0 ? skillPaths : undefined,
            images: images.length > 0 ? images : undefined,
            omitted: omitted || undefined,
          };
        }
        case "bashExecution": {
          if (m.excludeFromContext) return null;
          const text = `$ ${m.command}\n${m.output}`;
          return { id: e.id, role: "bash", window, timestamp: e.timestamp, text, label: `$ ${firstLine(m.command)}` };
        }
        default:
          return null;
      }
    }
    case "compaction":
      return {
        id: e.id,
        role: "compaction",
        window,
        timestamp: e.timestamp,
        text: e.summary,
        label: isAnyRolloverDetails(e.details) ? "rollover" : "compaction summary",
      };
    case "branch_summary":
      return { id: e.id, role: "branch_summary", window, timestamp: e.timestamp, text: e.summary, label: "branch summary" };
    case "custom_message": {
      const piKind = getPiMessageKind(e);
      if (PROTOCOL_CUSTOM_TYPES.has(e.customType) || piKind === "protocol" || piKind === "rollover") return null;
      let rawContent = e.content as string | readonly { type: string; text?: string }[];
      let text = contentText(rawContent);
      let images = omitted ? [] : extractImages(rawContent);
      if (!omitted && !text.trim() && images.length === 0) {
        const edit = edits.get(e.id);
        if (edit && edit.content !== undefined) {
          rawContent = edit.content as string | readonly { type: string; text?: string }[];
          text = contentText(rawContent);
          images = extractImages(rawContent);
        }
      }
      if (!text.trim() && images.length === 0) return null;
      return {
        id: e.id,
        role: "custom",
        window,
        timestamp: e.timestamp,
        text: text || "(image message)",
        label: `${e.customType}: ${firstLine(text) || "(image)"}`,
        images: images.length > 0 ? images : undefined,
        omitted: omitted || undefined,
      };
    }
    case "custom": {
      if (e.customType !== LEGACY_NOTEBOOK_ENTRY_TYPE) return null;
      const text = renderLegacyNotebook(e.data);
      if (!text) return null;
      const rev = typeof (e.data as { revision?: unknown })?.revision === "number" ? (e.data as { revision: number }).revision : "?";
      return { id: e.id, role: "notebook", window, timestamp: e.timestamp, text, label: `legacy notebook rev ${rev}` };
    }
    default:
      return null;
  }
}

export interface SearchOptions {
  query: string | string[];
  from?: "oldest" | "newest";
  window?: number;
  limit?: number;
  offset?: number;
  snippetChars?: number;
}

export interface SearchHit {
  id: string;
  role: HistoryRole;
  window: number;
  label: string;
  snippet: string;
  moreMatches: number;
  matchedIn: "body" | "label";
}

export interface SearchResult {
  hits: SearchHit[];
  scanned: number;
  truncated: boolean;
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || Math.floor(value) < 1) {
    throw new Error("history: limit must be an integer >= 1.");
  }
  return Math.floor(value);
}

function normalizeNonNegativeOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function normalizeReadStart(text: string, offset: number): number {
  const raw = Number.isFinite(offset) ? Math.floor(offset) : 0;
  return cutAt(text, Math.min(Math.max(0, raw), text.length));
}

export function searchHistory(items: readonly HistoryItem[], opts: SearchOptions): SearchResult {
  const limit = normalizePositiveLimit(opts.limit, 20);
  const snip = opts.snippetChars ?? 240;
  const queries = typeof opts.query === "string" ? [opts.query] : opts.query;
  if (queries.length === 0 || queries.some((q) => q.length === 0)) {
    throw new Error("history: query must be a non-empty string or an array of non-empty strings.");
  }
  const pattern = new RegExp(queries.map((q) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "giu");
  const groups: [HistoryItem[], HistoryItem[]] = [[], []];
  let scanned = 0;

  for (const it of items) {
    if (it.omitted) continue;
    if (opts.window !== undefined && it.window !== opts.window) continue;
    scanned++;
    pattern.lastIndex = 0;
    const bodyMatch = pattern.test(it.text);
    pattern.lastIndex = 0;
    const labelMatch = !bodyMatch && Boolean(it.metaSearchText && pattern.test(it.metaSearchText));
    if (!bodyMatch && !labelMatch) continue;
    const secondary = it.role === "notebook" || it.role === "compaction" || it.role === "branch_summary";
    groups[secondary ? 1 : 0].push(it);
  }
  if (opts.from === "newest") for (const g of groups) g.reverse();
  const ranked = groups.flat();
  const offset = normalizeNonNegativeOffset(opts.offset);
  const hits = ranked.slice(offset, offset + limit).map((it): SearchHit => {
    pattern.lastIndex = 0;
    const firstBody = pattern.exec(it.text);
    if (firstBody) {
      let more = 0;
      while (pattern.exec(it.text)) more++;
      return {
        id: it.id,
        role: it.role,
        window: it.window,
        label: it.label,
        snippet: snippetAround(it.text, firstBody.index, firstBody[0].length, snip),
        moreMatches: more,
        matchedIn: "body",
      };
    }
    return {
      id: it.id,
      role: it.role,
      window: it.window,
      label: it.label,
      snippet: `[matched call description] ${it.label}`,
      moreMatches: 0,
      matchedIn: "label",
    };
  });
  return { hits, scanned, truncated: offset + hits.length < ranked.length };
}

function snippetAround(text: string, idx: number, len: number, width: number): string {
  const half = Math.max(0, Math.floor((width - len) / 2));
  const start = cutAt(text, Math.max(0, idx - half));
  const end = cutAt(text, Math.min(text.length, idx + len + half));
  const core = text.slice(start, end).replace(/\s+/g, " ");
  return `${start > 0 ? "…" : ""}${core}${end < text.length ? "…" : ""}`;
}

export interface ReadResult {
  target: HistoryItem;
  before: HistoryItem[];
  after: HistoryItem[];
}

export function readHistory(items: readonly HistoryItem[], id: string, context = 1): ReadResult | null {
  const visible = items.filter((it) => !it.omitted);
  const i = visible.findIndex((it) => it.id === id);
  if (i < 0) return null;
  const ctxCount = Math.max(0, Math.floor(Number.isFinite(context) ? context : 1));
  return {
    target: visible[i]!,
    before: visible.slice(Math.max(0, i - ctxCount), i),
    after: visible.slice(i + 1, i + 1 + ctxCount),
  };
}

export function listHistory(
  items: readonly HistoryItem[],
  opts: { window?: number; limit?: number; offset?: number; from?: "oldest" | "newest" } = {},
): { items: HistoryItem[]; total: number; offset: number; from: "oldest" | "newest" } {
  const from = opts.from === "newest" ? "newest" : "oldest";
  const visible = items.filter((it) => !it.omitted);
  const filtered = opts.window === undefined ? visible : visible.filter((it) => it.window === opts.window);
  if (from === "newest") filtered.reverse();
  const offset = normalizeNonNegativeOffset(opts.offset);
  const limit = normalizePositiveLimit(opts.limit, 50);
  return { items: filtered.slice(offset, offset + limit), total: filtered.length, offset, from };
}

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = cutAt(s, max);
  return `${s.slice(0, cut)}\n…[${s.length - cut} more chars; read this entry by id]`;
}

export function renderSearch(r: SearchResult, opts: SearchOptions): string {
  const off = normalizeNonNegativeOffset(opts.offset);
  const head = `history search ${JSON.stringify(opts.query)}${opts.window !== undefined ? ` window #${opts.window}` : ""}: ${r.hits.length} hit${r.hits.length === 1 ? "" : "s"}${off ? ` (from #${off + 1})` : ""} in ${r.scanned} entries (${opts.from ?? "oldest"} first)${r.truncated ? ` — more hits: repeat with offset: ${off + r.hits.length}` : ""}`;
  if (r.hits.length === 0) return `${head}. No literal matches (case-insensitive, not regex/fuzzy). Try fewer words, an OR array, or omit window.`;
  const lines = r.hits.map(
    (h) => `- [history entry=${h.id}] w${h.window} ${h.role} · ${h.label}\n  ${h.snippet}${h.moreMatches ? ` (+${h.moreMatches} more)` : ""}`,
  );
  return `${head}\n${lines.join("\n")}`;
}

export function renderRead(r: ReadResult, page: { offset: number; maxChars: number }): string {
  const parts: string[] = [];
  const t = r.target.text;
  const start = normalizeReadStart(t, page.offset);
  const end = cutAt(t, Math.min(t.length, start + page.maxChars));
  const neighbourBudget = Math.floor(page.maxChars / 4);
  if (start === 0) {
    for (const b of r.before) {
      parts.push(`--- before: [history entry=${b.id}] ${b.role} · ${b.label}\n${clip(b.text, neighbourBudget)}`);
    }
  }
  const callLink = r.target.callEntryId ? ` · call=[history entry=${r.target.callEntryId}]` : "";
  const imgInfo =
    r.target.images && r.target.images.length > 0 && start === 0
      ? ` · ${r.target.images.length} image(s) attached`
      : "";
  const range = t.length > page.maxChars ? ` · chars ${start}–${end} of ${t.length}` : "";
  parts.push(
    `=== [history entry=${r.target.id}] window #${r.target.window} ${r.target.role} · ${r.target.label}${callLink}${imgInfo} · ${r.target.timestamp}${range}\n${t.slice(start, end)}`,
  );
  if (end < t.length) {
    parts.push(`…[${t.length - end} more chars — continue with history({ id: "${r.target.id}", offset: ${end} })]`);
  }
  if (end >= t.length) {
    for (const a of r.after) {
      parts.push(`--- after: [history entry=${a.id}] ${a.role} · ${a.label}\n${clip(a.text, neighbourBudget)}`);
    }
  }
  return parts.join("\n\n");
}

export function renderList(
  r: { items: HistoryItem[]; total: number; offset: number; from?: "oldest" | "newest" },
  window?: number,
): string {
  const dir = r.from === "newest" ? " (newest first)" : "";
  const shownRange = r.items.length === 0 ? "0" : `${r.offset + 1}–${r.offset + r.items.length}`;
  const more = r.offset + r.items.length < r.total ? ` — more: repeat with offset: ${r.offset + r.items.length}` : "";
  const head = `history list${window !== undefined ? ` window #${window}` : ""}${dir}: showing ${shownRange} of ${r.total}${more}`;
  const lines = r.items.map((it) => `- [history entry=${it.id}] w${it.window} ${it.role} · ${it.label}`);
  return [head, ...lines].join("\n");
}
import { createHash, randomBytes } from "node:crypto";
import type { SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  CANONICAL_SECTIONS,
  dedupeOrder,
  fitHandoffToBudget,
  readInheritedState,
  renderHandoffSummary,
  SECTION_NAME_RE,
  type CuratedItem,
  type HandoffSection,
  type RolloverReason,
} from "./blocks.ts";
import type { CurateConfig } from "./config.ts";
import {
  collectContextEdits,
  cutAt,
  effectiveContextMessages,
  entriesThroughCutoff,
  estimateTextTokens,
  truncateToTokenBudget,
  windowStartIndex,
} from "./gate.ts";
import {
  buildResultToCallMap,
  contentText,
  extractCodemodeFactsSummary,
  extractImages,
  HISTORY_TOOL_NAME,
  indexBranch,
  NEW_CONTEXT_TOOL_NAME,
  pickToolResultDescription,
  type ToolCallMeta,
} from "./history.ts";

export const CONSUMED_RECEIPT_TEXT = "[pi-curate] (curation outline/receipt consumed by rollover)";

export type DraftOrigin = "model" | "user" | "reminder" | "idle_tidy" | "maintenance";

export interface OutlineEntry {
  /** Selectable ID for keep[] or items[].sources[]. */
  id: string;
  section: "inherited_item" | "current";
  displayKind: string;
  sourceRole: string;
  label: string;
  /** Deterministic multi-script tokens (same ruler as submission validation). */
  tokens: number;
  /** Live-calibrated display estimate (tokens * calibrationFactor). */
  displayTokens: number;
  verbatimBody: string;
  /** Strictly computed with deterministic tokens > config.maxKeepItemTokens. */
  rewriteOnly: boolean;
  /** Flattened original history entry IDs backing this outline item. */
  rawSources: string[];
  inheritedItem?: CuratedItem;
  skillPaths?: string[];
  imageCount?: number;
}

export interface OutlineDraft {
  draftId: string;
  origin: DraftOrigin;
  sessionId: string;
  window: number;
  lastCompactionId: string | null;
  /** Last entry ID covered by this outline snapshot (inclusive). Null only if window had no current entries. */
  snapshotCutoffId: string | null;
  coveredFingerprint: string;
  inheritedSections: HandoffSection[];
  inheritedSectionByName: Map<string, HandoffSection>;
  items: OutlineEntry[];
  byId: Map<string, OutlineEntry>;
  pages: OutlineRow[][];
  /** Effective per-page token cap locked when this draft was built (may be dynamically capped below config). */
  maxOutlineTokens: number;
  /** Number of older entries omitted when forced maintenance had to fit a single page under tight budget. */
  maintenanceOmittedCount?: number;
  consumed: boolean;
  reason: RolloverReason;
  calibrationFactor: number;
  calibrated: boolean;
}

export type OutlineRow =
  | { kind: "inherited_section"; section: HandoffSection }
  | { kind: "entry"; entry: OutlineEntry };

function firstLine(s: string, max = 100): string {
  const line = s.split("\n").find((l) => l.trim().length > 0) ?? "";
  const trimmed = line.trim();
  return trimmed.length > max ? `${trimmed.slice(0, cutAt(trimmed, max - 1))}…` : trimmed;
}

export function latestCompactionEntry(
  context: readonly SessionEntry[],
): Extract<SessionEntry, { type: "compaction" }> | undefined {
  return context[0]?.type === "compaction" ? context[0] : undefined;
}

/**
 * Fingerprint covering the exact outline snapshot window `[windowStart, snapshotCutoffId]`
 * plus the latest compaction ID and effective context_edits (including any edits proposed
 * earlier in the same Pi boundary batch via `boundaryDrafts`).
 * Appending new entries AFTER `snapshotCutoffId` does NOT mutate this fingerprint.
 */
export function computeCoveredFingerprint(
  context: readonly SessionEntry[],
  snapshotCutoffId: string | null,
  boundaryDrafts: readonly SessionBoundaryDraft[] = [],
  branch?: readonly SessionEntry[],
): string {
  const fullBranch = branch ?? context;
  const edits = collectContextEdits(fullBranch, boundaryDrafts);
  const covered = entriesThroughCutoff(context, snapshotCutoffId);
  const coveredIds = new Set(covered.map((e) => e.id));
  const lastComp = latestCompactionEntry(context);
  const hash = createHash("sha256");
  hash.update(lastComp?.id ?? "<none>");
  hash.update("|");
  hash.update(snapshotCutoffId ?? "<null>");
  hash.update("\n");
  for (const e of covered) {
    hash.update(e.id);
    hash.update("|");
    hash.update(e.type);
    hash.update("|");
    if (edits.has(e.id)) {
      const rep = edits.get(e.id);
      hash.update(rep == null ? "OMIT" : `EDIT:${JSON.stringify(rep.content)}`);
    } else {
      hash.update("RAW");
    }
    hash.update("\n");
  }
  // Include edit state of out-of-window assistant owners referenced by in-window toolResults
  // (e.g. when a prior compaction cut directly onto a toolResult whose calling assistant lies earlier on the branch).
  if (fullBranch.length > 0 && covered.some((e) => e.type === "message" && e.message.role === "toolResult")) {
    const rawMap = buildResultToCallMap(fullBranch);
    const effMap = buildResultToCallMap(fullBranch, edits);
    const externalOwnerIds: string[] = [];
    const seenExt = new Set<string>();
    for (const e of covered) {
      if (e.type !== "message" || e.message.role !== "toolResult") continue;
      for (const meta of [rawMap.get(e.id), effMap.get(e.id)]) {
        if (!meta || coveredIds.has(meta.assistantEntryId) || seenExt.has(meta.assistantEntryId)) continue;
        seenExt.add(meta.assistantEntryId);
        externalOwnerIds.push(meta.assistantEntryId);
      }
    }
    for (const ownerId of externalOwnerIds) {
      hash.update("EXT|");
      hash.update(ownerId);
      hash.update("|");
      if (edits.has(ownerId)) {
        const rep = edits.get(ownerId);
        hash.update(rep == null ? "OMIT" : `EDIT:${JSON.stringify(rep.content)}`);
      } else {
        hash.update("RAW");
      }
      hash.update("\n");
    }
  }
  return hash.digest("hex").slice(0, 16);
}

function formatSingleToolCallVerbatim(meta: ToolCallMeta | undefined, resultText: string, toolName: string): string {
  const parts: string[] = [];
  if (meta) {
    parts.push(`[tool call ${meta.toolName}] ${meta.argsJson}`);
  } else {
    parts.push(`[tool call ${toolName}] (call metadata unavailable or omitted)`);
  }
  parts.push(`[tool result ${toolName}]\n${resultText}`);
  return parts.join("\n");
}

function buildOutlineData(
  branch: readonly SessionEntry[],
  context: readonly SessionEntry[],
  snapshotCutoffId: string | null,
  config: CurateConfig,
  calibrationFactor: number,
  excludedEntryIds: ReadonlySet<string>,
  excludedCallKeys: ReadonlySet<string>,
  boundaryDrafts: readonly SessionBoundaryDraft[] = [],
): { inheritedSections: HandoffSection[]; items: OutlineEntry[] } {
  const edits = collectContextEdits(branch, boundaryDrafts);
  const latestComp = latestCompactionEntry(context);
  const inherited = readInheritedState(latestComp);
  const readableIds = new Set(indexBranch(branch, boundaryDrafts).filter((it) => !it.omitted).map((it) => it.id));
  const items: OutlineEntry[] = [];

  for (const it of inherited.items) {
    const detTokens = estimateTextTokens(`${it.label}\n${it.body}`);
    const validSources = dedupeOrder(it.sources.filter((s) => readableIds.has(s)));
    items.push({
      id: it.id,
      section: "inherited_item",
      displayKind: `${it.kind} w#${it.window}`,
      sourceRole: it.sourceRole ?? "evidence",
      label: it.label,
      tokens: detTokens,
      displayTokens: Math.round(detTokens * calibrationFactor),
      verbatimBody: it.body,
      rewriteOnly: detTokens > config.maxKeepItemTokens,
      rawSources: validSources,
      inheritedItem: it,
      imageCount: it.imageCount,
    });
  }

  const covered = entriesThroughCutoff(context, snapshotCutoffId);
  // Build effective call lookup respecting context_edits AND sequential order (fixes B4/A4 and B6).
  const resultToCall = buildResultToCallMap(branch, edits);
  const pairedCallKeys = new Set<string>();

  for (const e of covered) {
    if (excludedEntryIds.has(e.id)) continue;
    const effective = effectiveContextMessages(e, edits);
    if (effective.length === 0) continue;

    if (e.type === "message") {
      const m = effective[0]!;
      if (m.role === "user") {
        const text = contentText(m.content as string | readonly { type: string; text?: string }[]);
        const imgs = extractImages(m.content);
        if (!text.trim() && imgs.length === 0) continue;
        const body = text.trim() || "(image attachment)";
        const tokens = estimateTextTokens(body);
        items.push({
          id: e.id,
          section: "current",
          displayKind: "user",
          sourceRole: "user",
          label: firstLine(body),
          tokens,
          displayTokens: Math.round(tokens * calibrationFactor),
          verbatimBody: body,
          rewriteOnly: tokens > config.maxKeepItemTokens,
          rawSources: [e.id],
          imageCount: imgs.length > 0 ? imgs.length : undefined,
        });
      } else if (m.role === "assistant") {
        const textParts: string[] = [];
        const rawContent = Array.isArray(m.content) ? m.content : [];
        for (const p of rawContent) {
          if (p && typeof p === "object" && (p as { type?: unknown }).type === "text") {
            const t = (p as { text?: unknown }).text;
            if (typeof t === "string" && t.trim()) textParts.push(t.trim());
          }
        }
        const text = textParts.join("\n");
        if (!text) continue;
        const tokens = estimateTextTokens(text);
        items.push({
          id: e.id,
          section: "current",
          displayKind: "assistant",
          sourceRole: "assistant",
          label: firstLine(text),
          tokens,
          displayTokens: Math.round(tokens * calibrationFactor),
          verbatimBody: text,
          rewriteOnly: tokens > config.maxKeepItemTokens,
          rawSources: [e.id],
        });
      } else if (m.role === "toolResult") {
        const tr = m as {
          toolName: string;
          toolCallId: string;
          content: string | readonly { type: string; text?: string }[];
          details?: unknown;
        };
        const meta = resultToCall.get(e.id);
        const callKey = meta ? `${meta.assistantEntryId}:${meta.toolCallId}` : null;
        if (callKey) pairedCallKeys.add(callKey);
        const resultText = contentText(tr.content);
        const isConsumedReceipt = edits.has(e.id) && resultText.trim() === CONSUMED_RECEIPT_TEXT;
        if (
          tr.toolName === HISTORY_TOOL_NAME ||
          tr.toolName === NEW_CONTEXT_TOOL_NAME ||
          (callKey !== null && excludedCallKeys.has(callKey)) ||
          isConsumedReceipt
        ) {
          continue;
        }
        const imgs = extractImages(tr.content);
        const cmFacts = tr.toolName === "codemode" ? extractCodemodeFactsSummary(tr.details) : { skillPaths: [] };
        const skillPaths = dedupeOrder([...(meta?.skillPaths ?? []), ...cmFacts.skillPaths]);
        const desc = pickToolResultDescription(tr.toolName, meta, cmFacts.summary, firstLine(resultText, 90));
        const label = `${tr.toolName}: ${desc || "result"}`;
        const verbatimBody = formatSingleToolCallVerbatim(meta, resultText, tr.toolName);
        const tokens = estimateTextTokens(verbatimBody);
        const rawSources = dedupeOrder([...(meta ? [meta.assistantEntryId] : []), e.id]);
        items.push({
          id: e.id,
          section: "current",
          displayKind: tr.toolName,
          sourceRole: `tool:${tr.toolName}`,
          label,
          tokens,
          displayTokens: Math.round(tokens * calibrationFactor),
          verbatimBody,
          rewriteOnly: tokens > config.maxKeepItemTokens,
          rawSources,
          skillPaths: skillPaths.length > 0 ? skillPaths : undefined,
          imageCount: imgs.length > 0 ? imgs.length : undefined,
        });
      } else if (m.role === "bashExecution") {
        const be = m as { command: string; output: string };
        const text = `$ ${be.command}\n${be.output}`;
        const tokens = estimateTextTokens(text);
        items.push({
          id: e.id,
          section: "current",
          displayKind: "bash",
          sourceRole: "bash",
          label: `$ ${firstLine(be.command)}`,
          tokens,
          displayTokens: Math.round(tokens * calibrationFactor),
          verbatimBody: text,
          rewriteOnly: tokens > config.maxKeepItemTokens,
          rawSources: [e.id],
        });
      }
    } else if (e.type === "custom_message") {
      // Non-protocol visible custom_message from another extension (fixes INC1)
      const m = effective[0] as { content?: unknown } | undefined;
      const content = (m?.content ?? e.content) as string | readonly { type: string; text?: string }[];
      const text = contentText(content);
      const imgs = extractImages(content);
      if (!text.trim() && imgs.length === 0) continue;
      const body = text.trim() || "(image attachment)";
      const tokens = estimateTextTokens(body);
      items.push({
        id: e.id,
        section: "current",
        displayKind: `custom:${e.customType}`,
        sourceRole: `custom:${e.customType}`,
        label: `${e.customType}: ${firstLine(body)}`,
        tokens,
        displayTokens: Math.round(tokens * calibrationFactor),
        verbatimBody: body,
        rewriteOnly: tokens > config.maxKeepItemTokens,
        rawSources: [e.id],
        imageCount: imgs.length > 0 ? imgs.length : undefined,
      });
    }
  }

  // Unpaired toolCalls whose result was not inside the covered snapshot
  for (const e of covered) {
    if (excludedEntryIds.has(e.id) || e.type !== "message" || e.message.role !== "assistant") continue;
    const eff = effectiveContextMessages(e, edits);
    if (eff.length === 0) continue;
    const content = (eff[0] as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "toolCall") continue;
      const tc = part as { id: string; name: string; arguments: unknown };
      const callKey = `${e.id}:${tc.id}`;
      if (
        tc.name === HISTORY_TOOL_NAME ||
        tc.name === NEW_CONTEXT_TOOL_NAME ||
        excludedCallKeys.has(callKey) ||
        pairedCallKeys.has(callKey)
      ) {
        continue;
      }
      let argsJson = "{}";
      try {
        argsJson = JSON.stringify(tc.arguments);
      } catch {
        argsJson = "[unserializable]";
      }
      const verbatimBody = `[tool call ${tc.name}] ${argsJson}\n(result not in covered range)`;
      const tokens = estimateTextTokens(verbatimBody);
      items.push({
        id: `call:${e.id}:${tc.id}`,
        section: "current",
        displayKind: `${tc.name} (call)`,
        sourceRole: `tool:${tc.name}`,
        label: `${tc.name}: ${firstLine(argsJson, 90)}`,
        tokens,
        displayTokens: Math.round(tokens * calibrationFactor),
        verbatimBody,
        rewriteOnly: tokens > config.maxKeepItemTokens,
        rawSources: [e.id],
      });
    }
  }

  return { inheritedSections: inherited.sections, items };
}

function formatSectionRow(s: HandoffSection, maxRowTokens?: number): string {
  const preview = firstLine(s.body, 85);
  const raw = `- [sec:${s.name}] (section w#${s.window}, ~${s.tokens}t) ${preview}`;
  if (maxRowTokens === undefined || estimateTextTokens(raw) <= maxRowTokens) return raw;
  return truncateToTokenBudget(raw, Math.max(8, maxRowTokens), "…");
}

function formatEntryRow(it: OutlineEntry, maxRowTokens?: number): string {
  const flags: string[] = [];
  if (it.skillPaths && it.skillPaths.length > 0) flags.push(`[skill: ${it.skillPaths.join(", ")}]`);
  if (it.imageCount && it.imageCount > 0) flags.push(`[${it.imageCount} image${it.imageCount === 1 ? "" : "s"}]`);
  if (it.rewriteOnly) flags.push("[rewrite only]");
  const flagStr = flags.length > 0 ? ` ${flags.join(" ")}` : "";
  const raw = `- [${it.id}] (${it.displayKind}, ~${it.displayTokens}t)${flagStr} ${it.label}`;
  if (maxRowTokens === undefined || estimateTextTokens(raw) <= maxRowTokens) return raw;

  // Prefer keeping the selector [id] intact while truncating verbose skillPaths/label first.
  const prefix = `- [${it.id}] (${it.displayKind}, ~${it.displayTokens}t)`;
  const compactFlags: string[] = [];
  if (it.skillPaths && it.skillPaths.length > 0) {
    compactFlags.push(`[skill: ${truncateToTokenBudget(it.skillPaths.join(", "), 24, "…")}]`);
  }
  if (it.imageCount && it.imageCount > 0) compactFlags.push(`[${it.imageCount} image${it.imageCount === 1 ? "" : "s"}]`);
  if (it.rewriteOnly) compactFlags.push("[rewrite only]");
  const base = compactFlags.length > 0 ? `${prefix} ${compactFlags.join(" ")}` : prefix;
  const baseTok = estimateTextTokens(base);
  if (baseTok + 6 <= maxRowTokens) {
    const labelBudget = Math.max(4, maxRowTokens - baseTok - 2);
    const trimmedLabel = truncateToTokenBudget(it.label, labelBudget, "…");
    const candidate = `${base} ${trimmedLabel}`;
    if (estimateTextTokens(candidate) <= maxRowTokens) return candidate;
  }
  return truncateToTokenBudget(raw, Math.max(8, maxRowTokens), "…");
}

interface OutlineRenderMeta {
  draftId: string;
  origin: DraftOrigin;
  window: number;
  totalCount: number;
  calibrationFactor: number;
  calibrated: boolean;
  maintenanceOmittedCount?: number;
}

function renderOutlinePageRows(
  meta: OutlineRenderMeta,
  clamped: number,
  totalPages: number,
  rows: readonly OutlineRow[],
  config: CurateConfig,
  maxOutlineTokens: number,
  enforceBudget: boolean,
): string {
  const effectiveMaxOutlineTokens = Math.max(512, maxOutlineTokens);
  const compact = effectiveMaxOutlineTokens < 900;
  const secRows = rows.filter((r): r is Extract<OutlineRow, { kind: "inherited_section" }> => r.kind === "inherited_section");
  const inhItems = rows.filter(
    (r): r is Extract<OutlineRow, { kind: "entry" }> => r.kind === "entry" && r.entry.section === "inherited_item",
  );
  const curItems = rows.filter(
    (r): r is Extract<OutlineRow, { kind: "entry" }> => r.kind === "entry" && r.entry.section === "current",
  );

  const calNote = meta.calibrated ? ` · live scale ${meta.calibrationFactor.toFixed(2)}x` : "";
  const lines: string[] = compact
    ? [
        `[pi-curate outline] draftId=${meta.draftId} · window #${meta.window} → #${meta.window + 1} · page ${clamped}/${totalPages} (${meta.totalCount} items${calNote})`,
        `Limits: total <= ${config.maxHandoffTokens}t; sections <= ${config.maxSectionsTokens}t (${config.maxSectionTokens}t/sec, max ${config.maxSections}); keep <= ${config.maxKeepItemTokens}t; rewrite <= ${config.maxRewriteItemTokens}t. Submit draft "${meta.draftId}" via standalone new_context.`,
      ]
    : [
        `[pi-curate outline] draftId=${meta.draftId} · window #${meta.window} → #${meta.window + 1} · page ${clamped}/${totalPages} (${meta.totalCount} items${calNote})`,
        `Limits (total handoff <= ${config.maxHandoffTokens}t): Summary sections <= ${config.maxSectionsTokens}t total (${config.maxSectionTokens}t/section, max ${config.maxSections} sections); keep <= ${config.maxKeepItemTokens}t each; rewrite <= ${config.maxRewriteItemTokens}t each.`,
        `Use sections (${CANONICAL_SECTIONS.join(", ")}; custom names allowed) for current goal, decisions, verified state (including running background job IDs from jobs() if any), and unfinished user requests; if nothing is pending, state "Task complete; nothing pending" in State and omit Next. Use keep/items for exact wording, constraints, errors, or condensed results. Only listed sections/items survive; omit superseded steps and do not invent a next task.`,
        `To submit draft "${meta.draftId}", call new_context in a standalone call (or standalone codemode cell) with draftId and keepSections/sections/keep/items.`,
      ];

  const omitted = meta.maintenanceOmittedCount ?? 0;
  if (omitted > 0) {
    const scopeLabel =
      curItems.length > 0 && (secRows.length > 0 || inhItems.length > 0)
        ? "inherited + latest current"
        : curItems.length > 0
          ? "latest current"
          : "partial inherited";
    lines.push(
      compact
        ? `Showing ${rows.length}/${meta.totalCount} (${scopeLabel}; ${omitted} omitted). Do not paginate; cite only IDs below.`
        : `Budget cap: showing ${rows.length}/${meta.totalCount} items (${scopeLabel}; ${omitted} entries omitted to fit forced maintenance headroom). Do not paginate; cite only IDs shown on this page.`,
    );
  } else if (totalPages > 1) {
    if (meta.origin === "maintenance") {
      lines.push(
        compact
          ? `Pagination: ${totalPages} pages. Do not paginate; cite only IDs on this page.`
          : `Pagination: ${meta.totalCount} items across ${totalPages} pages. Do not paginate during forced maintenance; cite only IDs shown on this page.`,
      );
    } else if (clamped >= totalPages) {
      const earlierRange = totalPages === 2 ? "page 1" : `pages 1–${totalPages - 1}`;
      lines.push(
        compact
          ? `Pagination: latest page (${clamped}/${totalPages}); earlier on ${earlierRange}.`
          : `Pagination: viewing latest page (${clamped}/${totalPages}, oldest-first); earlier entries are on ${earlierRange} if you need an earlier ID.`,
      );
    } else if (compact) {
      lines.push(
        `Pagination: page ${clamped}/${totalPages} (oldest-first; latest on page ${totalPages}). Open via new_context({ draftId: "${meta.draftId}", page: ${totalPages} }).`,
      );
    } else if (clamped === 1) {
      const middleHint =
        totalPages === 3
          ? " Page 2 holds older entries—open it only if you need an ID from it."
          : totalPages > 3
            ? ` Pages 2–${totalPages - 1} hold older entries—open them only if you need an ID from them.`
            : "";
      lines.push(
        `Pagination: ${meta.totalCount} items across ${totalPages} pages (oldest-first: inherited material and older entries start on page 1; latest work is on page ${totalPages}).${middleHint} Inspect page ${totalPages} via new_context({ draftId: "${meta.draftId}", page: ${totalPages} }) before submitting.`,
      );
    } else {
      lines.push(
        `Pagination: viewing page ${clamped}/${totalPages} (oldest-first; latest work is on page ${totalPages}). Inspect page ${totalPages} via new_context({ draftId: "${meta.draftId}", page: ${totalPages} }) before submitting.`,
      );
    }
  }

  const entryRows = rows.filter((r): r is Extract<OutlineRow, { kind: "entry" }> => r.kind === "entry");
  const flagHints: string[] = [];
  if (entryRows.some((r) => (r.entry.skillPaths?.length ?? 0) > 0)) {
    flagHints.push(
      compact
        ? "[skill: path] record in Refs"
        : "[skill: path] skill file was read—record the path in Refs and re-read after rollover instead of keeping full text",
    );
  }
  if (entryRows.some((r) => (r.entry.imageCount ?? 0) > 0)) {
    flagHints.push(compact ? "[N images] via history({ id })" : "[N images] originals stay reachable via history({ id })");
  }
  if (entryRows.some((r) => r.entry.rewriteOnly)) {
    flagHints.push(compact ? "[rewrite only] condense via items[]" : "[rewrite only] too large for keep; condense via items[]");
  }
  if (flagHints.length > 0) {
    lines.push(`Flags: ${flagHints.join(" | ")}.`);
  }

  const secHeading = compact
    ? "### Zone 1 — Inherited sections"
    : "### Zone 1 — Inherited Handoff Summary sections (pass bare names like \"Task\" in keepSections or rewrite in sections; unlisted sections are dropped)";
  const inhHeading = compact
    ? "### Zone 2 — Inherited evidence (keep if still constraining current work; drop or merge superseded)"
    : "### Zone 2 — Inherited Curated Evidence items (carry with keep or cite in items[].sources; unlisted items are dropped — keep only if it still constrains current work or needs later verification; omit or merge superseded summaries, citing old IDs as sources)";
  const curHeading = compact ? "### Current window entries" : "### Current window entries leaving the window";

  const zoneHeadingTokens =
    (secRows.length > 0 ? estimateTextTokens(secHeading) + 2 : 0) +
    (inhItems.length > 0 ? estimateTextTokens(inhHeading) + 2 : 0) +
    (curItems.length > 0 ? estimateTextTokens(curHeading) + 2 : 0);
  const headerTokens = estimateTextTokens(lines.join("\n")) + zoneHeadingTokens + 4;
  const maxSingleRowTokens = enforceBudget ? Math.max(16, effectiveMaxOutlineTokens - headerTokens) : undefined;

  if (secRows.length > 0) {
    lines.push("", secHeading);
    for (const r of secRows) lines.push(formatSectionRow(r.section, maxSingleRowTokens));
  }
  if (inhItems.length > 0) {
    lines.push("", inhHeading);
    for (const r of inhItems) lines.push(formatEntryRow(r.entry, maxSingleRowTokens));
  }
  if (curItems.length > 0) {
    lines.push("", curHeading);
    for (const r of curItems) lines.push(formatEntryRow(r.entry, maxSingleRowTokens));
  }
  if (rows.length === 0) {
    lines.push("", "(No items on this page.)");
  }
  const rendered = lines.join("\n");
  if (!enforceBudget || estimateTextTokens(rendered) <= effectiveMaxOutlineTokens) return rendered;
  return truncateToTokenBudget(rendered, effectiveMaxOutlineTokens, "…");
}

function fitsSinglePage(
  rows: readonly OutlineRow[],
  meta: OutlineRenderMeta,
  config: CurateConfig,
  maxOutlineTokens: number,
): boolean {
  const probe = renderOutlinePageRows(meta, 1, 1, rows, config, maxOutlineTokens, false);
  return estimateTextTokens(probe) <= maxOutlineTokens;
}

function buildMaintenanceSinglePage(
  rows: readonly OutlineRow[],
  meta: OutlineRenderMeta,
  config: CurateConfig,
  maxOutlineTokens: number,
): { rows: OutlineRow[]; omittedCount: number } {
  if (rows.length === 0) return { rows: [], omittedCount: 0 };
  if (fitsSinglePage(rows, meta, config, maxOutlineTokens)) {
    return { rows: [...rows], omittedCount: 0 };
  }

  // Maintenance has a 2-attempt hard limit and cannot paginate: pack inherited items first,
  // then as many of the latest current-window entries as fit (rendered in chronological order).
  const inheritedRows = rows.filter((r) => r.kind === "inherited_section" || r.entry.section === "inherited_item");
  const currentRows = rows.filter((r) => r.kind === "entry" && r.entry.section === "current");

  const fitsWithNotice = (candidate: readonly OutlineRow[]): boolean => {
    const omittedCount = Math.max(1, rows.length - candidate.length);
    return fitsSinglePage(candidate, { ...meta, maintenanceOmittedCount: omittedCount }, config, maxOutlineTokens);
  };

  // Find largest prefix of inheritedRows that fits (binary search, O(log n))
  let keptInherited: OutlineRow[] = [];
  if (inheritedRows.length > 0) {
    if (fitsWithNotice(inheritedRows)) {
      keptInherited = inheritedRows;
    } else {
      let lo = 0;
      let hi = inheritedRows.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (fitsWithNotice(inheritedRows.slice(0, mid))) lo = mid;
        else hi = mid - 1;
      }
      keptInherited = inheritedRows.slice(0, lo);
    }
  }

  // Binary-search largest suffix of latest currentRows that fits in any remaining budget (even if inherited only partially fit)
  let keptCurrent: OutlineRow[] = [];
  if (currentRows.length > 0) {
    let lo = 0;
    let hi = currentRows.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = [...keptInherited, ...currentRows.slice(currentRows.length - mid)];
      if (fitsWithNotice(candidate)) lo = mid;
      else hi = mid - 1;
    }
    keptCurrent = currentRows.slice(currentRows.length - lo);
  }

  let selected = [...keptInherited, ...keptCurrent];
  // Never return an empty page when rows exist: keep the newest current entry (or first inherited) and let enforceBudget trim it.
  if (selected.length === 0) {
    selected = [currentRows[currentRows.length - 1] ?? inheritedRows[0]!];
  }
  return { rows: selected, omittedCount: Math.max(0, rows.length - selected.length) };
}

function paginateRows(
  rows: readonly OutlineRow[],
  meta: OutlineRenderMeta,
  config: CurateConfig,
  maxOutlineTokens: number,
): OutlineRow[][] {
  if (rows.length === 0) return [[]];
  // Fast path: render once as a 1/1 page first (avoids O(n^2) probing on the common single-page case).
  if (fitsSinglePage(rows, meta, config, maxOutlineTokens)) {
    return [[...rows]];
  }
  const pages: OutlineRow[][] = [];
  // Conservative placeholder page count so actual rendered page numbers are always <= this token width.
  const estTotalPages = Math.max(99, rows.length);
  let current: OutlineRow[] = [];

  for (const row of rows) {
    if (current.length === 0) {
      current.push(row);
      continue;
    }
    const candidate = [...current, row];
    // Probe with page 1 header for the first page (longest pagination hint) and middle-page header for subsequent pages so render never clips tail rows.
    const probePage = pages.length === 0 ? 1 : 2;
    const probe = renderOutlinePageRows(meta, probePage, estTotalPages, candidate, config, maxOutlineTokens, false);
    if (estimateTextTokens(probe) > maxOutlineTokens) {
      pages.push(current);
      current = [row];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) pages.push(current);
  return pages;
}

export function buildOutlineDraft(params: {
  origin: DraftOrigin;
  sessionId: string;
  window: number;
  branch: readonly SessionEntry[];
  context: readonly SessionEntry[];
  snapshotCutoffId: string | null;
  config: CurateConfig;
  /** Optional dynamically capped outline token budget for this draft (defaults to config.maxOutlineTokens). */
  maxOutlineTokens?: number;
  reason: RolloverReason;
  calibrationFactor?: number;
  calibrated?: boolean;
  excludedEntryIds?: ReadonlySet<string>;
  excludedCallKeys?: ReadonlySet<string>;
  boundaryDrafts?: readonly SessionBoundaryDraft[];
}): OutlineDraft {
  const factor = params.calibrationFactor ?? 1;
  const excluded = params.excludedEntryIds ?? new Set<string>();
  const excludedKeys = params.excludedCallKeys ?? new Set<string>();
  const boundaryDrafts = params.boundaryDrafts ?? [];
  const { inheritedSections, items } = buildOutlineData(
    params.branch,
    params.context,
    params.snapshotCutoffId,
    params.config,
    factor,
    excluded,
    excludedKeys,
    boundaryDrafts,
  );
  const inheritedSectionByName = new Map<string, HandoffSection>();
  for (const s of inheritedSections) inheritedSectionByName.set(s.name, s);
  const byId = new Map<string, OutlineEntry>();
  for (const it of items) byId.set(it.id, it);

  const draftId = `d-${randomBytes(4).toString("hex")}`;
  const rawCap = params.maxOutlineTokens;
  const effectiveMaxOutlineTokens =
    rawCap !== undefined && Number.isFinite(rawCap)
      ? Math.max(512, Math.floor(rawCap))
      : Math.max(512, Math.floor(params.config.maxOutlineTokens));
  const rows: OutlineRow[] = [
    ...inheritedSections.map((section): OutlineRow => ({ kind: "inherited_section", section })),
    ...items.map((entry): OutlineRow => ({ kind: "entry", entry })),
  ];
  const renderMeta: OutlineRenderMeta = {
    draftId,
    origin: params.origin,
    window: params.window,
    totalCount: inheritedSections.length + items.length,
    calibrationFactor: factor,
    calibrated: Boolean(params.calibrated),
  };
  let pages: OutlineRow[][];
  let maintenanceOmittedCount: number | undefined;
  if (params.origin === "maintenance") {
    const packed = buildMaintenanceSinglePage(rows, renderMeta, params.config, effectiveMaxOutlineTokens);
    pages = [packed.rows];
    if (packed.omittedCount > 0) maintenanceOmittedCount = packed.omittedCount;
  } else {
    pages = paginateRows(rows, renderMeta, params.config, effectiveMaxOutlineTokens);
  }
  const lastComp = latestCompactionEntry(params.context);

  return {
    draftId,
    origin: params.origin,
    sessionId: params.sessionId,
    window: params.window,
    lastCompactionId: lastComp?.id ?? null,
    snapshotCutoffId: params.snapshotCutoffId,
    coveredFingerprint: computeCoveredFingerprint(params.context, params.snapshotCutoffId, boundaryDrafts, params.branch),
    inheritedSections,
    inheritedSectionByName,
    items,
    byId,
    pages,
    maxOutlineTokens: effectiveMaxOutlineTokens,
    ...(maintenanceOmittedCount !== undefined ? { maintenanceOmittedCount } : {}),
    consumed: false,
    reason: params.reason,
    calibrationFactor: factor,
    calibrated: Boolean(params.calibrated),
  };
}

export function renderOutlinePage(draft: OutlineDraft, pageNum: number, config: CurateConfig): string {
  const totalPages = draft.pages.length;
  const safePage = Number.isFinite(pageNum) ? Math.floor(pageNum) : 1;
  const clamped = Math.min(Math.max(1, safePage), totalPages);
  const rows = draft.pages[clamped - 1] ?? [];
  return renderOutlinePageRows(
    {
      draftId: draft.draftId,
      origin: draft.origin,
      window: draft.window,
      totalCount: draft.inheritedSections.length + draft.items.length,
      calibrationFactor: draft.calibrationFactor,
      calibrated: draft.calibrated,
      maintenanceOmittedCount: draft.maintenanceOmittedCount,
    },
    clamped,
    totalPages,
    rows,
    config,
    draft.maxOutlineTokens,
    true,
  );
}

export interface RewriteItemInput {
  id?: string;
  label: string;
  body: string;
  sources: string[];
}

export interface SubmissionPayload {
  draftId: string;
  keepSections?: string[];
  sections?: Record<string, string>;
  keep?: string[];
  items?: RewriteItemInput[];
}

export type ValidationResult =
  | { ok: true; sections: HandoffSection[]; items: CuratedItem[]; summary: string; totalTokens: number }
  | { ok: false; errors: string[] };

export function validateAndMaterialize(params: {
  draft: OutlineDraft;
  submission: SubmissionPayload;
  config: CurateConfig;
  codemodeVarsLine?: string | null;
  reason?: RolloverReason;
}): ValidationResult {
  const { draft, submission, config } = params;
  const effectiveReason = params.reason ?? draft.reason;
  const errors: string[] = [];
  const targetWindow = draft.window + 1;

  // --- Zone 1: Handoff Summary sections ---
  const finalSections: HandoffSection[] = [];
  const seenSectionNames = new Set<string>();
  const keepSections = submission.keepSections ?? [];
  const writtenSections = submission.sections ?? {};

  for (const rawName of keepSections) {
    const name = rawName.trim();
    if (seenSectionNames.has(name)) {
      errors.push(`keepSections contains duplicate section "${name}".`);
      continue;
    }
    const inherited = draft.inheritedSectionByName.get(name);
    if (!inherited) {
      const avail = [...draft.inheritedSectionByName.keys()];
      errors.push(`keepSections cites unknown inherited section "${name}". Available: ${avail.length > 0 ? avail.join(", ") : "(none)"} (use bare name without "sec:").`);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(writtenSections, name) && writtenSections[name]!.trim().length > 0) {
      errors.push(`section "${name}" appears in both keepSections and sections; either keep it or overwrite it.`);
      continue;
    }
    const tokens = estimateTextTokens(`${inherited.name}\n${inherited.body}`);
    if (tokens > config.maxSectionTokens) {
      errors.push(
        `inherited section "${name}" is ~${tokens} tokens (limit ${config.maxSectionTokens}); tighten or rewrite it in sections instead of keepSections.`,
      );
      continue;
    }
    seenSectionNames.add(name);
    finalSections.push({ ...inherited, tokens });
  }

  for (const [rawName, rawBody] of Object.entries(writtenSections)) {
    const name = rawName.trim();
    const body = typeof rawBody === "string" ? rawBody.trim() : "";
    if (!body) continue; // empty string explicitly omits/deletes section
    if (!SECTION_NAME_RE.test(name)) {
      errors.push(`invalid section name "${name}" (letters, digits, spaces, _ or - only; must start with a letter; max 32 chars).`);
      continue;
    }
    if (seenSectionNames.has(name)) {
      errors.push(`duplicate section "${name}".`);
      continue;
    }
    const tokens = estimateTextTokens(`${name}\n${body}`);
    if (tokens > config.maxSectionTokens) {
      errors.push(`section "${name}" is ~${tokens} tokens (limit ${config.maxSectionTokens}); tighten or split it.`);
    }
    seenSectionNames.add(name);
    finalSections.push({ name, body, window: targetWindow, tokens });
  }

  if (finalSections.length > config.maxSections) {
    errors.push(`too many sections (${finalSections.length} > max ${config.maxSections}); merge or drop sections.`);
  }
  const sectionsTokens = finalSections.reduce((acc, s) => acc + s.tokens, 0);
  if (sectionsTokens > config.maxSectionsTokens) {
    const topSecs = [...finalSections].sort((a, b) => b.tokens - a.tokens).slice(0, 3).map((s) => `${s.name} ~${s.tokens}t`).join(", ");
    errors.push(`Handoff Summary sections total ~${sectionsTokens} tokens (limit ${config.maxSectionsTokens}); cut >= ${sectionsTokens - config.maxSectionsTokens}t. Largest: ${topSecs}.`);
  }

  // --- Zone 2: Curated Evidence items ---
  const finalItems: CuratedItem[] = [];
  const keepList = submission.keep ?? [];
  const rewriteInputs = submission.items ?? [];
  const keepSet = new Set<string>();
  const usedItemIds = new Set<string>();

  for (const id of keepList) {
    if (keepSet.has(id)) {
      errors.push(`keep contains duplicate id "${id}".`);
      continue;
    }
    keepSet.add(id);
    const entry = draft.byId.get(id);
    if (!entry) {
      errors.push(`keep id "${id}" is not in draft ${draft.draftId}. Copy IDs from the outline [brackets]; section names go in keepSections, not keep.`);
      continue;
    }
    if (entry.tokens > config.maxKeepItemTokens) {
      errors.push(
        `keep id "${id}" is ~${entry.tokens} tokens (limit ${config.maxKeepItemTokens}); condense it in items[] with sources: ["${id}"] instead.`,
      );
      continue;
    }
    if (entry.inheritedItem) {
      if (entry.rawSources.length === 0) {
        errors.push(`keep id "${id}" has no readable transcript sources on this branch; drop it or rewrite it citing valid outline IDs.`);
        continue;
      }
      finalItems.push({ ...entry.inheritedItem, sources: [...entry.rawSources] });
      usedItemIds.add(entry.inheritedItem.id);
    } else {
      finalItems.push({
        id: entry.id,
        kind: "verbatim",
        label: entry.label,
        body: entry.verbatimBody,
        sources: [...entry.rawSources],
        window: draft.window,
        tokens: entry.tokens,
        sourceRole: entry.sourceRole,
        imageCount: entry.imageCount,
      });
      usedItemIds.add(entry.id);
    }
  }

  let seq = 1;
  const rawEntryIdsInDraft = new Set(draft.items.filter((it) => it.section === "current").map((it) => it.id));

  for (let i = 0; i < rewriteInputs.length; i++) {
    const inp = rewriteInputs[i]!;
    const label = inp.label.trim();
    const body = inp.body.trim();
    if (!label) errors.push(`items[${i}].label must be non-empty.`);
    if (!body) errors.push(`items[${i}].body must be non-empty.`);

    let itemId = inp.id?.trim() || "";
    if (!itemId) {
      do {
        itemId = `r${targetWindow}-${seq++}`;
      } while (usedItemIds.has(itemId) || rawEntryIdsInDraft.has(itemId));
    } else {
      if (itemId.length > 80 || /[\r\n\[\]]/.test(itemId)) {
        errors.push(`items[${i}].id must be <= 80 chars without brackets or newlines.`);
      }
      if (itemId.startsWith("sec:")) {
        errors.push(`items[${i}].id "${itemId}" uses reserved section prefix "sec:".`);
      }
      if (keepSet.has(itemId)) {
        errors.push(`item id "${itemId}" conflicts with keep[]; either keep it or replace it.`);
      }
      if (usedItemIds.has(itemId)) {
        errors.push(`duplicate item id "${itemId}".`);
      }
      if (rawEntryIdsInDraft.has(itemId)) {
        errors.push(`item id "${itemId}" collides with a raw entry id in this draft; use a distinct id (e.g. "r${targetWindow}-${i + 1}").`);
      }
    }
    usedItemIds.add(itemId);

    const tokens = estimateTextTokens(`${label}\n${body}`);
    if (tokens > config.maxRewriteItemTokens) {
      errors.push(`items[${i}] ("${itemId}") is ~${tokens} tokens (limit ${config.maxRewriteItemTokens}); tighten or split it.`);
    }

    const flattened: string[] = [];
    let imageCount = 0;
    for (const src of inp.sources ?? []) {
      if (src.startsWith("sec:") || draft.inheritedSectionByName.has(src)) {
        errors.push(
          `items[${i}] ("${itemId}") cannot cite model summary section "${src}" as a history source; update sections instead or cite real transcript/evidence IDs.`,
        );
        continue;
      }
      const entry = draft.byId.get(src);
      if (!entry) {
        errors.push(`items[${i}] ("${itemId}") cites unknown source "${src}" not in draft ${draft.draftId} (use outline IDs from this draft; earlier-window history entry IDs are not accepted).`);
        continue;
      }
      if (entry.rawSources.length === 0) {
        errors.push(`items[${i}] ("${itemId}") cites "${src}" which has no underlying transcript entry IDs.`);
        continue;
      }
      flattened.push(...entry.rawSources);
      if (entry.imageCount) imageCount += entry.imageCount;
    }
    const sources = dedupeOrder(flattened);
    if (sources.length === 0) {
      errors.push(`items[${i}] ("${itemId}") must cite at least one valid transcript/evidence source id.`);
    }

    finalItems.push({
      id: itemId,
      kind: "rewrite",
      label,
      body,
      sources,
      window: targetWindow,
      tokens,
      imageCount: imageCount > 0 ? imageCount : undefined,
    });
  }

  if (errors.length > 0) return { ok: false, errors };

  // Validate pure curated handoff (without volatile VM vars snapshot) against maxHandoffTokens first;
  // an oversized live VM vars snapshot should be truncated/omitted rather than rejecting a valid curation (fixes A7).
  const baseSummary = renderHandoffSummary({
    window: targetWindow,
    previousWindow: draft.window,
    reason: effectiveReason,
    curated: true,
    sections: finalSections,
    items: finalItems,
    codemodeVarsLine: null,
  });
  const baseTokens = estimateTextTokens(baseSummary);
  if (baseTokens > config.maxHandoffTokens) {
    return {
      ok: false,
      errors: [
        (() => {
          const parts = [
            ...finalSections.map((s) => ({ name: `section:${s.name}`, tokens: s.tokens })),
            ...finalItems.map((it) => ({ name: `item:${it.id}`, tokens: it.tokens })),
          ].sort((a, b) => b.tokens - a.tokens).slice(0, 4).map((p) => `${p.name} ~${p.tokens}t`).join(", ");
          return `Total rendered handoff is ~${baseTokens} tokens (limit ${config.maxHandoffTokens}, including headers and citations); cut >= ${baseTokens - config.maxHandoffTokens}t.${parts ? ` Largest: ${parts}.` : ""}`;
        })(),
      ],
    };
  }

  const fitted = fitHandoffToBudget(
    {
      window: targetWindow,
      previousWindow: draft.window,
      reason: effectiveReason,
      curated: true,
      sections: finalSections,
      items: finalItems,
      codemodeVarsLine: params.codemodeVarsLine ?? null,
    },
    config.maxHandoffTokens,
  );
  const totalTokens = estimateTextTokens(fitted.summary);
  return { ok: true, sections: fitted.sections, items: fitted.items, summary: fitted.summary, totalTokens };
}
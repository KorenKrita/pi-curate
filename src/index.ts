import type {
  ContextEditEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  CANONICAL_SECTIONS,
  fitHandoffToBudget,
  isCurateDetails,
  readInheritedState,
  type CuratedItem,
  type CurateCompactionDetails,
  type HandoffSection,
  type RolloverReason,
} from "./blocks.ts";
import { loadConfig, readPiCompactionSettings, type CurateConfig } from "./config.ts";
import {
  collectContextEdits,
  computeSameModelCalibration,
  effectiveContextMessages,
  estimateRangeMultiScript,
  estimateTextTokens,
  hasDroppableContext,
  projectCut,
  windowStartIndex,
} from "./gate.ts";
import {
  buildResultToCallMap,
  CURATE_DETAILS_KIND,
  currentWindow,
  HISTORY_TOOL_NAME,
  NEW_CONTEXT_TOOL_NAME,
  PROTOCOL_CUSTOM_TYPES,
  getPiMessageKind,
  indexBranch,
  listHistory,
  normalizeReadStart,
  readHistory,
  renderList,
  renderRead,
  renderSearch,
  searchHistory,
} from "./history.ts";
import { IDLE_TIDY_CUSTOM_TYPE, IdleTidy, idleTidyText, type ScheduleIdle } from "./idle-tidy.ts";
import {
  maintenanceRequestText,
  MAX_MAINTENANCE_ATTEMPTS,
  reminderText,
  resolveOutlineBudgetTokens,
  resolveThresholds,
  zoneFor,
  type MaintenanceState,
  type Thresholds,
} from "./maintenance.ts";
import {
  buildOutlineDraft,
  computeCoveredFingerprint,
  CONSUMED_RECEIPT_TEXT,
  latestCompactionEntry,
  renderOutlinePage,
  validateAndMaterialize,
  type DraftOrigin,
  type OutlineDraft,
} from "./outline.ts";

export { NEW_CONTEXT_TOOL_NAME };
export const CONTINUE_CUSTOM_TYPE = "pi-curate/continue";
export const TIDY_CONTINUE_CUSTOM_TYPE = "pi-curate/tidy-continue";
export const REMINDER_CUSTOM_TYPE = "pi-curate/reminder";
export const MAINTENANCE_CUSTOM_TYPE = "pi-curate/maintenance";

const SCHEDULED_CONTINUE =
  "[pi-curate] New context window started. Continue from the Handoff Summary above and resume only user-requested work it lists as unfinished. If nothing is pending, stop without tool calls.";
const FALLBACK_CONTINUE =
  "[pi-curate] New context window started after an automatic fallback rollover. Verify the prior context above and resume only unfinished work already requested by the user; if nothing is pending, stop.";
const TIDY_CONTINUE =
  "[pi-curate] New context window started. Idle context tidy is complete. Do not resume any work. End this run now.";

const REWRITE_ITEM_SCHEMA = Type.Object({
  id: Type.Optional(Type.String({ description: "Optional stable short item id (e.g. r2-1, diag-1)." })),
  label: Type.String({ description: "Short one-line title shown in the next window's outline." }),
  body: Type.String({ description: "Condensed evidence/findings extracted from the cited sources." }),
  sources: Type.Array(Type.String(), {
    description: "Required outline IDs (current entries or inherited evidence items, not section names) backing this rewrite.",
  }),
});

const NEW_CONTEXT_PARAMS = Type.Object({
  draftId: Type.Optional(
    Type.String({ description: "Draft ID returned by an outline call; pass with page (to paginate) or curation fields (to submit)." }),
  ),
  page: Type.Optional(Type.Integer({ minimum: 1, description: "1-based integer outline page to view for an active draftId." })),
  keepSections: Type.Optional(
    Type.Array(Type.String(), {
      description: "Inherited section names to carry forward unchanged (bare name without 'sec:', e.g. ['Task', 'Decisions']).",
    }),
  ),
  sections: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: `Handoff Summary sections for the next window (canonical: ${CANONICAL_SECTIONS.join(", ")}; custom names allowed). Only sections listed here or in keepSections survive; unlisted inherited sections are dropped. Empty strings are ignored.`,
    }),
  ),
  keep: Type.Optional(
    Type.Array(Type.String(), {
      description: "Outline IDs (inherited evidence items or short current entries, not section names) to carry forward as-is (inherited rewrites remain rewrites).",
    }),
  ),
  items: Type.Optional(
    Type.Array(REWRITE_ITEM_SCHEMA, {
      description: "Condensed rewrites of large tool outputs or multi-step explorations, each citing its source outline IDs.",
    }),
  ),
  userRequested: Type.Optional(Type.Boolean({ description: "Set true only when the user explicitly asked for a fresh context window; pass on the first preview call to skip the minimum-reclaim check." })),
});

const HISTORY_PARAMS = Type.Object({
  query: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "Literal phrase or OR array of phrases." })),
  id: Type.Optional(Type.String({ description: "Exact entry ID to read (re-attaches original images if present)." })),
  list: Type.Optional(Type.Boolean({ description: "List entries on this branch." })),
  window: Type.Optional(Type.Number({ description: "Filter by 1-based window number (search/list)." })),
  limit: Type.Optional(Type.Number({ description: "Max hits (search, default 20) or items (list, default 50)." })),
  offset: Type.Optional(Type.Number({ description: "Pagination offset (hits for search/list, chars for id read)." })),
  from: Type.Optional(
    Type.Union([Type.Literal("oldest"), Type.Literal("newest")], {
      description: "Sort order for search/list: 'oldest' (default) or 'newest' (use 'newest' to find recent work).",
    }),
  ),
  context: Type.Optional(Type.Number({ description: "Neighboring entries around id (default 1)." })),
});

const SYSTEM_PROMPT_SECTION = `## Context rollover and history

You have two context tools: \`new_context\` and \`history\`.
- \`new_context()\` (no draftId): previews a paginated outline of inherited sections/evidence and current-window entries, returning a \`draftId\` and token limits.
- \`new_context({ draftId, page })\`: views another page of that outline.
- \`new_context({ draftId, keepSections?, sections?, keep?, items? })\`: submits your two-zone handoff (Zone 1: Handoff Summary sections; Zone 2: Curated Evidence via \`keep\` and condensed \`items\` citing outline \`sources\`) and schedules a clean rollover at the end of this turn. Submit in a standalone call (or standalone codemode cell) without unrelated prose or other tools.
- \`history({ id } | { query } | { list: true })\`: reads or searches readable entries on this branch across windows; \`history({ id })\` re-attaches original images when present.
- An outline is a snapshot, not a request to roll over. Follow the notice that supplied it. If you choose or are required to roll over now, submit its \`draftId\` directly without a second preview. During idle tidy, never resume prior work.`;

interface ScheduledRollover {
  draft: OutlineDraft;
  sections: HandoffSection[];
  items: CuratedItem[];
  reason: RolloverReason;
  curated: boolean;
  protocolCallKeys: Set<string>;
  scheduledAtLeafId: string | null;
}

interface BoundaryProposal {
  reason: RolloverReason;
  afterLeaf: string | null;
  tidyContinuation: TidyContinuationScope | null;
}

interface TidyContinuationScope {
  requestId: string;
  window: number;
  seen: boolean;
}

export interface CreatePiCurateOptions {
  config?: Partial<CurateConfig>;
  scheduleIdle?: ScheduleIdle;
}

function queryCodemodeVars(pi: ExtensionAPI): string | null {
  const holder: { value?: string | null } = {};
  pi.events?.emit?.("pi-codemode:query-vars-sync", holder);
  return typeof holder.value === "string" && holder.value.trim() ? holder.value.trim() : null;
}

function estimateSystemOverheadTokens(ctx: ExtensionContext, pi: ExtensionAPI): number | null {
  const getPrompt = (ctx as unknown as { getSystemPrompt?: () => string | undefined }).getSystemPrompt;
  const sys = typeof getPrompt === "function" ? getPrompt() : undefined;
  if (!sys) return null;
  let total = estimateTextTokens(sys);
  // Include active tool declarations in fixed overhead when available; otherwise return null to avoid inflating calibration (fixes A8).
  const allTools = typeof pi.getAllTools === "function" ? pi.getAllTools() : null;
  if (!allTools) return null;
  const activeNames = typeof pi.getActiveTools === "function" ? new Set(pi.getActiveTools()) : null;
  const activeTools = activeNames ? allTools.filter((t) => activeNames.has(t.name)) : allTools;
  try {
    total += estimateTextTokens(JSON.stringify(activeTools));
  } catch {
    return null;
  }
  return total;
}

export function createPiCurateExtension(optionsOrConfig?: CreatePiCurateOptions | Partial<CurateConfig>) {
  const opts: CreatePiCurateOptions =
    optionsOrConfig && ("config" in optionsOrConfig || "scheduleIdle" in optionsOrConfig)
      ? (optionsOrConfig as CreatePiCurateOptions)
      : { config: optionsOrConfig as Partial<CurateConfig> | undefined };

  return function piCurateExtension(pi: ExtensionAPI) {
    const config: CurateConfig = { ...loadConfig(), ...opts.config };
    if (!config.enabled) return;

    const excludedCustomTypes = new Set<string>([...PROTOCOL_CUSTOM_TYPES, ...config.excludeCustomTypes]);
    const isExcludedCustomMessage = (entry: { type: string; customType?: string; details?: unknown }): boolean =>
      entry.type === "custom_message" &&
      ((typeof entry.customType === "string" && excludedCustomTypes.has(entry.customType)) || getPiMessageKind(entry) !== undefined);
    const drafts = new Map<string, OutlineDraft>();
    const protocolCallKeys = new Set<string>();
    const activeOuterCalls = new Map<string, { toolName: string; assistantEntryId: string | null; innerNonCurate: boolean; invokedCurate: boolean }>();
    const idleTidy = new IdleTidy(config.idleTidyEnabled, config.idleTidyAfterMinutes * 60_000, opts.scheduleIdle);

    let scheduled: ScheduledRollover | null = null;
    let proposal: BoundaryProposal | null = null;
    let maintenance: MaintenanceState = { kind: "idle" };
    let maintenanceExhaustedForWindow: number | null = null;
    let reminderShownForWindow: number | null = null;
    let tidyContinuation: TidyContinuationScope | null = null;
    let runAborted = false;
    let lastBusy = false;
    let sawUnpersistedSystemAugment = false;
    let previewedThisRun = false;

    /** Locate the nearest assistant entry on the branch owning a given toolCallId. */
    function findOwningAssistantId(branch: readonly SessionEntry[], toolCallId: string): string | null {
      for (let i = branch.length - 1; i >= 0; i--) {
        const e = branch[i]!;
        if (e.type !== "message" || e.message.role !== "assistant") continue;
        for (const p of e.message.content) {
          if (p.type === "toolCall" && p.id === toolCallId) return e.id;
        }
      }
      return null;
    }

    function recordProtocolCall(branch: readonly SessionEntry[], toolCallId: string, assistantEntryId?: string | null): void {
      const owner = assistantEntryId ?? findOwningAssistantId(branch, toolCallId);
      if (owner) protocolCallKeys.add(`${owner}:${toolCallId}`);
    }

    /** All protocol call keys (`assistantEntryId:toolCallId`) including currently-running pure new_context codemode wrappers. */
    function effectiveProtocolCallKeys(branch: readonly SessionEntry[]): Set<string> {
      const keys = new Set(protocolCallKeys);
      for (const [id, outer] of activeOuterCalls) {
        if (outer.invokedCurate && !outer.innerNonCurate) {
          const owner = outer.assistantEntryId ?? findOwningAssistantId(branch, id);
          if (owner) keys.add(`${owner}:${id}`);
        }
      }
      return keys;
    }

    const sessionIdOf = (ctx: ExtensionContext): string => ctx.sessionManager.getSessionId?.() ?? "session";
    const branchOf = (ctx: ExtensionContext): readonly SessionEntry[] => ctx.sessionManager.getBranch();
    const contextOf = (ctx: ExtensionContext): readonly SessionEntry[] => ctx.sessionManager.buildContextEntries();

    function syncBusy(): void {
      const busy =
        scheduled !== null ||
        proposal !== null ||
        idleTidy.activeRequest !== null ||
        tidyContinuation !== null ||
        maintenance.kind === "requested";
      if (busy === lastBusy) return;
      lastBusy = busy;
      pi.events?.emit?.(busy ? "pi-curate:busy" : "pi-curate:idle", undefined);
    }

    function dropDraftsByOrigin(origin: DraftOrigin): void {
      for (const [id, d] of drafts) {
        if (d.origin === origin) drafts.delete(id);
      }
    }

    function clearWindowTransientState(keepTidyContinuation: TidyContinuationScope | null = null): void {
      drafts.clear();
      protocolCallKeys.clear();
      scheduled = null;
      proposal = null;
      maintenance = { kind: "idle" };
      tidyContinuation = keepTidyContinuation;
      previewedThisRun = false;
      syncBusy();
    }

    function compactionSettings(ctx: ExtensionContext): { keepRecentTokens: number; reserveTokens: number } {
      const disk = readPiCompactionSettings();
      const s = (ctx as unknown as { compactionSettings?: { keepRecentTokens?: number; reserveTokens?: number } }).compactionSettings;
      return {
        keepRecentTokens: disk.keepRecentTokens ?? (typeof s?.keepRecentTokens === "number" ? s.keepRecentTokens : 20_000),
        reserveTokens: disk.reserveTokens ?? (typeof s?.reserveTokens === "number" ? s.reserveTokens : 16_384),
      };
    }

    function physicalWindowOf(ctx: ExtensionContext, usage?: { contextWindow?: number } | null): number {
      const uw = usage?.contextWindow;
      if (typeof uw === "number" && Number.isFinite(uw) && uw > 0) return uw;
      return ctx.model?.contextWindow ?? 0;
    }

    function thresholdsOf(ctx: ExtensionContext, usage?: { contextWindow?: number } | null): Thresholds {
      const physical = physicalWindowOf(ctx, usage);
      const { reserveTokens } = compactionSettings(ctx);
      return resolveThresholds({
        physicalWindow: physical,
        reserveTokens,
        reminderThresholdTokens: config.reminderThresholdTokens,
        fallbackThresholdTokens: config.fallbackThresholdTokens,
      });
    }

    function externalOwner(ctx: ExtensionContext): boolean {
      const id = ctx.model?.id;
      return Boolean(id && config.externalCompactionModels.includes(id));
    }

    function isProtocolCall(assistantEntryId: string, tc: { id: string; name: string }, callKeys: ReadonlySet<string>): boolean {
      return tc.name === NEW_CONTEXT_TOOL_NAME || callKeys.has(`${assistantEntryId}:${tc.id}`);
    }

    function isPureProtocolAssistant(e: SessionEntry, callKeys: ReadonlySet<string>): boolean {
      if (e.type !== "message" || e.message.role !== "assistant") return false;
      const toolCalls = e.message.content.filter(
        (p): p is Extract<(typeof e.message.content)[number], { type: "toolCall" }> => p.type === "toolCall",
      );
      if (toolCalls.length === 0) return false;
      const allProtocol = toolCalls.every((tc) => isProtocolCall(e.id, tc, callKeys));
      const hasText = e.message.content.some((p) => p.type === "text" && p.text.trim().length > 0);
      return allProtocol && !hasText;
    }

    /** Collect IDs of protocol-only entries already in context so the outline does not list its own housekeeping turns. */
    function collectProtocolEntryIds(
      branch: readonly SessionEntry[],
      context: readonly SessionEntry[],
      callKeys: ReadonlySet<string>,
      existingEdits?: ReadonlyMap<string, { content: unknown } | null>,
    ): Set<string> {
      const edits = existingEdits ?? collectContextEdits(context);
      const resultToCall = buildResultToCallMap(branch, edits);
      const excluded = new Set<string>();
      const pureAssistantIds = new Set<string>();
      for (const e of context) {
        if (isExcludedCustomMessage(e)) {
          excluded.add(e.id);
          continue;
        }
        if (isPureProtocolAssistant(e, callKeys)) {
          excluded.add(e.id);
          pureAssistantIds.add(e.id);
          continue;
        }
        if (e.type === "message" && e.message.role === "toolResult") {
          const meta = resultToCall.get(e.id);
          if (meta) {
            if (
              pureAssistantIds.has(meta.assistantEntryId) ||
              meta.toolName === NEW_CONTEXT_TOOL_NAME ||
              callKeys.has(`${meta.assistantEntryId}:${meta.toolCallId}`)
            ) {
              excluded.add(e.id);
            }
          } else if (e.message.toolName === NEW_CONTEXT_TOOL_NAME) {
            excluded.add(e.id);
          }
        }
      }
      return excluded;
    }

    /** Find the last effective non-protocol entry in the current window to serve as the outline's inclusive cutoff. */
    function findSnapshotCutoffId(context: readonly SessionEntry[], excluded: ReadonlySet<string>): string | null {
      const start = windowStartIndex(context);
      const edits = collectContextEdits(context);
      for (let i = context.length - 1; i >= start; i--) {
        const e = context[i]!;
        if (excluded.has(e.id)) continue;
        if (effectiveContextMessages(e, edits).length > 0) return e.id;
      }
      return null;
    }

    /**
     * Resolve Option 1B dynamic cut at boundary commit time:
     * - If NO new non-protocol entries arrived after `snapshotCutoffId`: return `firstKeptEntryId = null` (zero tail, zero cleanup edits!).
     * - If new business entries (user messages, late tool results, or mixed-turn prose/tools) arrived after `snapshotCutoffId`:
     *   set `firstKeptEntryId` to the earliest new business entry (walking back to its owning assistant if the first new item is a late toolResult
     *   so no orphan toolResult is ever produced), and emit cleanup edits only for protocol turns inside that retained suffix.
     */
    function resolveDynamicCut(
      branch: readonly SessionEntry[],
      context: readonly SessionEntry[],
      snapshotCutoffId: string | null,
      callKeys: ReadonlySet<string>,
      boundaryDrafts: readonly SessionBoundaryDraft[],
      scheduledAtLeafId: string | null,
    ): { firstKeptEntryId: string | null; cleanupEdits: ContextEditEntryDraft[] } {
      const start = windowStartIndex(context);
      const cutoffIdx = snapshotCutoffId === null ? start - 1 : context.findIndex((e) => e.id === snapshotCutoffId);
      const afterStart = cutoffIdx >= start ? cutoffIdx + 1 : start;
      if (afterStart >= context.length) {
        return { firstKeptEntryId: null, cleanupEdits: [] };
      }

      const edits = collectContextEdits(context, boundaryDrafts);
      const pureProtocolEntryIds = collectProtocolEntryIds(branch, context.slice(afterStart), callKeys, edits);
      const schedIdx = scheduledAtLeafId ? context.findIndex((e) => e.id === scheduledAtLeafId) : -1;

      let firstNewBizIdx = -1;
      for (let i = afterStart; i < context.length; i++) {
        const e = context[i]!;
        if (pureProtocolEntryIds.has(e.id)) continue;
        // A prose-only assistant closing message emitted right after scheduling rollover (no toolCalls)
        // is part of ending the curation turn, not new post-cutoff user/tool work.
        if (
          schedIdx >= 0 &&
          i > schedIdx &&
          e.type === "message" &&
          e.message.role === "assistant" &&
          !e.message.content.some((p) => p.type === "toolCall")
        ) {
          continue;
        }
        if (effectiveContextMessages(e, edits).length === 0) continue;
        firstNewBizIdx = i;
        break;
      }

      if (firstNewBizIdx < 0) {
        return { firstKeptEntryId: null, cleanupEdits: [] };
      }

      // Pull the cut back to the earliest in-window owning assistant for any visible late business toolResult
      // in the kept tail (even when an external user message was appended before the late toolResult).
      let cutIdx = firstNewBizIdx;
      let callLookup: Map<string, ReturnType<typeof buildResultToCallMap> extends Map<string, infer V> ? V : never> | null = null;
      for (let i = firstNewBizIdx; i < context.length; i++) {
        const e = context[i]!;
        if (pureProtocolEntryIds.has(e.id)) continue;
        if (e.type !== "message" || e.message.role !== "toolResult") continue;
        if (e.message.toolName === HISTORY_TOOL_NAME || e.message.toolName === NEW_CONTEXT_TOOL_NAME) continue;
        if (effectiveContextMessages(e, edits).length === 0) continue;
        callLookup ??= buildResultToCallMap(branch, edits);
        const meta = callLookup.get(e.id);
        if (meta) {
          const callIdx = context.findIndex((entry) => entry.id === meta.assistantEntryId);
          if (callIdx >= start && callIdx < cutIdx) cutIdx = callIdx;
        }
      }

      const firstKeptEntryId = context[cutIdx]!.id;
      const cleanupEdits = buildProtocolCleanupEdits(branch, context, cutIdx, callKeys, edits);
      return { firstKeptEntryId, cleanupEdits };
    }

    function buildProtocolCleanupEdits(
      branch: readonly SessionEntry[],
      context: readonly SessionEntry[],
      cutIdx: number,
      callKeys: ReadonlySet<string>,
      existingEdits: ReadonlyMap<string, { content: unknown } | null>,
    ): ContextEditEntryDraft[] {
      const tail = context.slice(cutIdx);
      const out: ContextEditEntryDraft[] = [];
      // Map each tail toolResult by exact owning (assistantEntryId, toolCallId) so aborted/unexecuted calls
      // can never steal or corrupt a later turn's toolResult that reuses the same toolCallId.
      const resultToCall = buildResultToCallMap(branch, existingEdits);
      const resultsByOwnerKey = new Map<string, SessionEntry[]>();
      for (const e of tail) {
        if (e.type === "message" && e.message.role === "toolResult") {
          const meta = resultToCall.get(e.id);
          if (!meta) continue;
          const key = `${meta.assistantEntryId}:${meta.toolCallId}`;
          const list = resultsByOwnerKey.get(key) ?? [];
          list.push(e);
          resultsByOwnerKey.set(key, list);
        }
      }

      for (const e of tail) {
        if (existingEdits.get(e.id) === null) continue;
        if (
          e.type === "custom_message" &&
          (e.customType === REMINDER_CUSTOM_TYPE ||
            e.customType === MAINTENANCE_CUSTOM_TYPE ||
            e.customType === IDLE_TIDY_CUSTOM_TYPE)
        ) {
          out.push({ type: "context_edit", targetId: e.id, replacement: null });
          continue;
        }
        if (e.type !== "message" || e.message.role !== "assistant") continue;
        const toolCalls = e.message.content.filter(
          (p): p is Extract<(typeof e.message.content)[number], { type: "toolCall" }> => p.type === "toolCall",
        );
        if (toolCalls.length === 0) continue;
        const matched = toolCalls.filter((tc) => isProtocolCall(e.id, tc, callKeys));
        if (matched.length === 0) continue;

        const allProtocol = matched.length === toolCalls.length;
        const hasText = e.message.content.some((p) => p.type === "text" && p.text.trim().length > 0);

        if (allProtocol && !hasText) {
          out.push({ type: "context_edit", targetId: e.id, replacement: null });
          for (const tc of toolCalls) {
            const tr = resultsByOwnerKey.get(`${e.id}:${tc.id}`)?.shift();
            if (tr && existingEdits.get(tr.id) !== null) {
              out.push({ type: "context_edit", targetId: tr.id, replacement: null });
            }
          }
        } else {
          // Mixed turn (Option 11A): leave signed assistant message intact; shrink only its own protocol toolResult.
          for (const tc of matched) {
            const tr = resultsByOwnerKey.get(`${e.id}:${tc.id}`)?.shift();
            if (tr && existingEdits.get(tr.id) !== null) {
              out.push({
                type: "context_edit",
                targetId: tr.id,
                replacement: { content: CONSUMED_RECEIPT_TEXT },
              });
            }
          }
        }
      }
      return out;
    }

    function isDraftStillValid(
      draft: OutlineDraft,
      ctx: ExtensionContext,
      boundaryDrafts: readonly SessionBoundaryDraft[] = [],
    ): string | null {
      if (draft.consumed) return `draft ${draft.draftId} was already consumed`;
      if (draft.sessionId !== sessionIdOf(ctx)) return `draft ${draft.draftId} belongs to a different session`;
      const context = contextOf(ctx);
      const lastComp = latestCompactionEntry(context);
      if ((lastComp?.id ?? null) !== draft.lastCompactionId) {
        return `draft ${draft.draftId} expired after another compaction`;
      }
      if (draft.snapshotCutoffId !== null && !context.some((e) => e.id === draft.snapshotCutoffId)) {
        return `draft ${draft.draftId} expired after branch change (snapshot cutoff no longer on active branch)`;
      }
      const fp = computeCoveredFingerprint(context, draft.snapshotCutoffId, boundaryDrafts, branchOf(ctx));
      if (fp !== draft.coveredFingerprint) {
        return `draft ${draft.draftId} expired because the covered range changed (e.g. context_edit or branch switch)`;
      }
      return null;
    }

    /** Compute net reclaimable tokens (droppable window content minus conservative expected handoff size). */
    function estimateNetReclaim(
      context: readonly SessionEntry[],
      cutoffId: string | null,
      calibrationFactor: number,
    ): { droppableTokens: number; netReclaimTokens: number } {
      const start = windowStartIndex(context);
      const end = cutoffId === null ? start : context.findIndex((e) => e.id === cutoffId) + 1;
      if (end <= start) return { droppableTokens: 0, netReclaimTokens: 0 };
      const droppableTokens = estimateRangeMultiScript(context, start, end, calibrationFactor);
      const lastComp = latestCompactionEntry(context);
      const inheritedEstimate = lastComp ? estimateTextTokens(lastComp.summary) : 0;
      // Conservative expected handoff cost: existing inherited summary or at least 1,000t baseline (capped at maxHandoffTokens)
      const expectedHandoff = Math.min(config.maxHandoffTokens, Math.max(inheritedEstimate, Math.min(2_000, Math.floor(droppableTokens * 0.15))));
      return { droppableTokens, netReclaimTokens: Math.max(0, droppableTokens - expectedHandoff) };
    }

    function createLockedDraft(
      ctx: ExtensionContext,
      origin: DraftOrigin,
      reason: RolloverReason,
      minNetReclaim: number,
      boundaryDrafts: readonly SessionBoundaryDraft[] = [],
    ): { ok: true; draft: OutlineDraft } | { ok: false; message: string } {
      const branch = branchOf(ctx);
      const context = contextOf(ctx);
      const activeProtocolCalls = effectiveProtocolCallKeys(branch);
      const edits = boundaryDrafts.length > 0 ? collectContextEdits(branch, boundaryDrafts) : undefined;
      const excluded = collectProtocolEntryIds(branch, context, activeProtocolCalls, edits);
      const cutoffId = findSnapshotCutoffId(context, excluded);
      const inherited = readInheritedState(latestCompactionEntry(context));

      if (cutoffId === null && inherited.sections.length === 0 && inherited.items.length === 0) {
        return { ok: false, message: "nothing in this window to curate or roll over." };
      }

      const cal = computeSameModelCalibration({
        context,
        activeProvider: ctx.model?.provider,
        activeModelId: ctx.model?.id,
        systemOverheadTokens: estimateSystemOverheadTokens(ctx, pi),
        hasUnpersistedSystemAugment: sawUnpersistedSystemAugment,
      });

      const { netReclaimTokens } = estimateNetReclaim(context, cutoffId, cal.factor);
      if (minNetReclaim > 0 && netReclaimTokens < minNetReclaim) {
        return {
          ok: false,
          message: `rolling over now would reclaim only ~${netReclaimTokens} tokens (minimum ${minNetReclaim}), so none is needed; continue the task. Only if the user explicitly asked for a fresh window, call new_context({ userRequested: true }).`,
        };
      }

      const usage = ctx.getContextUsage();
      const { reserveTokens } = compactionSettings(ctx);
      const effectiveMaxOutlineTokens = resolveOutlineBudgetTokens({
        configuredMaxOutlineTokens: config.maxOutlineTokens,
        physicalWindow: physicalWindowOf(ctx, usage),
        currentUsageTokens: usage?.tokens ?? null,
        reserveTokens,
      });

      const draft = buildOutlineDraft({
        origin,
        sessionId: sessionIdOf(ctx),
        window: currentWindow(branch),
        branch,
        context,
        snapshotCutoffId: cutoffId,
        config,
        maxOutlineTokens: effectiveMaxOutlineTokens,
        reason,
        calibrationFactor: cal.factor,
        calibrated: cal.calibrated,
        excludedEntryIds: excluded,
        excludedCallKeys: activeProtocolCalls,
        boundaryDrafts,
      });

      if (drafts.size >= 4) {
        const oldest = drafts.keys().next().value;
        if (oldest) drafts.delete(oldest);
      }
      drafts.set(draft.draftId, draft);
      return { ok: true, draft };
    }

    function buildBoundaryDrafts(
      ctx: ExtensionContext,
      target: {
        window: number;
        firstKeptEntryId: string | null;
        cleanupEdits: ContextEditEntryDraft[];
        reason: RolloverReason;
        curated: boolean;
        sections: HandoffSection[];
        items: CuratedItem[];
      },
      continueText: string,
    ): SessionBoundaryDraft[] {
      const nextWindow = target.window + 1;
      const varsLine = queryCodemodeVars(pi);
      const fitted = fitHandoffToBudget(
        {
          window: nextWindow,
          previousWindow: target.window,
          reason: target.reason,
          curated: target.curated,
          sections: target.sections,
          items: target.items,
          codemodeVarsLine: varsLine,
        },
        config.maxHandoffTokens,
      );

      const details: CurateCompactionDetails = {
        kind: CURATE_DETAILS_KIND,
        version: 1,
        window: nextWindow,
        reason: target.reason,
        curated: target.curated,
        sections: fitted.sections,
        items: fitted.items,
      };

      const isTidy = continueText === TIDY_CONTINUE;
      const nextTidyScope: TidyContinuationScope | null =
        isTidy && idleTidy.activeRequest !== null
          ? { requestId: idleTidy.activeRequest, window: nextWindow, seen: false }
          : null;

      proposal = {
        reason: target.reason,
        afterLeaf: ctx.sessionManager.getLeafId(),
        tidyContinuation: nextTidyScope,
      };
      if (nextTidyScope) tidyContinuation = nextTidyScope;

      return [
        {
          type: "compaction",
          summary: fitted.summary,
          firstKeptEntryId: target.firstKeptEntryId,
          details,
        },
        ...target.cleanupEdits,
        {
          type: "custom_message",
          customType: isTidy ? TIDY_CONTINUE_CUSTOM_TYPE : CONTINUE_CUSTOM_TYPE,
          content: continueText,
          display: true,
          details: nextTidyScope
            ? { piKind: "rollover", requestId: nextTidyScope.requestId, window: nextWindow }
            : { piKind: "rollover", window: nextWindow },
        },
      ];
    }

    function reconcileProposal(ctx: ExtensionContext): void {
      if (!proposal) return;
      const p = proposal;
      proposal = null;
      const branch = branchOf(ctx);
      const from = p.afterLeaf === null ? -1 : branch.findIndex((e) => e.id === p.afterLeaf);
      const committed =
        (p.afterLeaf === null || from >= 0) &&
        branch.slice(from + 1).some((e) => e.type === "compaction" && isCurateDetails(e.details));
      if (committed) {
        const keepTidy =
          tidyContinuation !== null &&
          tidyContinuation === p.tidyContinuation &&
          tidyContinuation.window === currentWindow(branch)
            ? tidyContinuation
            : null;
        clearWindowTransientState(keepTidy);
        return;
      }
      if (tidyContinuation === p.tidyContinuation) tidyContinuation = null;
      if (p.reason === "fallback") {
        maintenance = { kind: "idle" };
        maintenanceExhaustedForWindow = currentWindow(branch);
      }
      syncBusy();
    }

    /** Extreme fallback after 2 missed hard-limit maintenance turns: keep recent tail + inherited handoff (strictly <= 32K). */
    function buildMechanicalFallbackBoundary(
      ctx: ExtensionContext,
      continueText: string,
      boundaryDrafts: readonly SessionBoundaryDraft[],
    ): SessionBoundaryDraft[] | null {
      const branch = branchOf(ctx);
      const context = contextOf(ctx);
      const { keepRecentTokens } = compactionSettings(ctx);
      const edits = collectContextEdits(context, boundaryDrafts);
      const cut = projectCut(context, keepRecentTokens, boundaryDrafts);
      if (
        !cut.firstKeptEntryId ||
        cut.firstKeptIndex <= cut.start ||
        !hasDroppableContext(context, cut.start, cut.firstKeptIndex, edits)
      ) {
        return null;
      }
      const inherited = readInheritedState(latestCompactionEntry(context));
      const readableIds = new Set(indexBranch(branch, boundaryDrafts).filter((it) => !it.omitted).map((it) => it.id));
      const sanitizedItems = inherited.items.map((it) => ({
        ...it,
        sources: it.sources.filter((s) => readableIds.has(s)),
      }));
      const cleanupEdits = buildProtocolCleanupEdits(branch, context, cut.firstKeptIndex, protocolCallKeys, edits);
      return buildBoundaryDrafts(
        ctx,
        {
          window: currentWindow(branch),
          firstKeptEntryId: cut.firstKeptEntryId,
          cleanupEdits,
          reason: "fallback",
          curated: false,
          sections: inherited.sections,
          items: sanitizedItems,
        },
        continueText,
      );
    }

    // Track outer codemode calls wrapping new_context
    pi.on("tool_execution_start", (event, ctx) => {
      const parent = (event as { parentToolCallId?: string }).parentToolCallId;
      if (!parent) {
        activeOuterCalls.set(event.toolCallId, {
          toolName: event.toolName,
          assistantEntryId: findOwningAssistantId(branchOf(ctx), event.toolCallId),
          innerNonCurate: false,
          invokedCurate: event.toolName === NEW_CONTEXT_TOOL_NAME,
        });
      } else {
        const outer = activeOuterCalls.get(parent);
        if (outer) {
          if (event.toolName === NEW_CONTEXT_TOOL_NAME) outer.invokedCurate = true;
          else outer.innerNonCurate = true;
        }
      }
    });

    pi.on("tool_execution_end", (event, ctx) => {
      const parent = (event as { parentToolCallId?: string }).parentToolCallId;
      if (!parent) {
        const outer = activeOuterCalls.get(event.toolCallId);
        activeOuterCalls.delete(event.toolCallId);
        if (outer?.invokedCurate && !outer.innerNonCurate) {
          recordProtocolCall(branchOf(ctx), event.toolCallId, outer.assistantEntryId);
        }
      }
    });

    // ------------------------------------------------------------- new_context
    pi.registerTool({
      name: NEW_CONTEXT_TOOL_NAME,
      label: "New Context",
      description:
        "Preview/paginate a context outline or submit a two-zone handoff to schedule a fresh context window. Call with no draftId to preview; pass draftId + page to paginate; pass draftId + keepSections/sections/keep/items in a standalone call (or standalone codemode cell) to submit.",
      parameters: NEW_CONTEXT_PARAMS,
      async execute(toolCallId, params, _signal, _onUpdate, ctx) {
        recordProtocolCall(branchOf(ctx), toolCallId);
        const fail = (msg: string, recoveryHint?: string) => {
          // Store only the core reason in maintenance.lastError so attempt #2 never contradicts itself with stale preview advice (H2).
          if (maintenance.kind === "requested") maintenance.lastError = msg;
          const full = recoveryHint ? `${msg} ${recoveryHint}` : msg;
          return {
            content: [{ type: "text" as const, text: `new_context refused: ${full}` }],
            details: { status: "refused" as const, reason: full },
            isError: false,
          };
        };

        if (scheduled) return fail("rollover already scheduled for the end of this turn. End the turn now without calling new_context again.");

        const hasSubmission =
          params.keepSections !== undefined ||
          params.sections !== undefined ||
          params.keep !== undefined ||
          params.items !== undefined;

        // Mode A: Paginate an existing draft
        if (params.draftId && !hasSubmission && params.page !== undefined) {
          const draft = drafts.get(params.draftId);
          if (!draft) return fail(`unknown draftId "${params.draftId}".`, "Call new_context() to generate a fresh outline.");
          const err = isDraftStillValid(draft, ctx);
          if (err) {
            drafts.delete(params.draftId);
            return fail(`${err}.`, "Call new_context() to generate a fresh outline.");
          }
          previewedThisRun = true;
          const totalPages = draft.pages.length;
          const clampedPage = Math.min(Math.max(1, Number.isFinite(params.page) ? Math.floor(params.page) : 1), totalPages);
          return {
            content: [{ type: "text" as const, text: renderOutlinePage(draft, clampedPage, config) }],
            details: { status: "outline" as const, draftId: draft.draftId, page: clampedPage, totalPages },
          };
        }

        // Mode B: Submit two-zone curation for a locked draftId
        if (hasSubmission) {
          if (!params.draftId) {
            return fail("missing draftId.", "Call new_context() first to inspect the outline and obtain a draftId.");
          }
          const draft = drafts.get(params.draftId);
          if (!draft) {
            return fail(`unknown or expired draftId "${params.draftId}".`, "Call new_context() to obtain a fresh outline.");
          }
          const validityErr = isDraftStillValid(draft, ctx);
          if (validityErr) {
            drafts.delete(params.draftId);
            return fail(`${validityErr}.`, "Call new_context() to obtain a fresh outline.");
          }
          const varsLine = queryCodemodeVars(pi);
          const isFallback = maintenance.kind === "requested";
          const effectiveReason: RolloverReason = isFallback ? "fallback" : params.userRequested ? "user" : draft.reason;
          const validated = validateAndMaterialize({
            draft,
            submission: {
              draftId: params.draftId,
              keepSections: params.keepSections,
              sections: params.sections,
              keep: params.keep,
              items: params.items,
            },
            config,
            codemodeVarsLine: varsLine,
            reason: effectiveReason,
          });
          if (!validated.ok) {
            return fail(validated.errors.join("\n"));
          }

          draft.consumed = true;
          scheduled = {
            draft,
            sections: validated.sections,
            items: validated.items,
            reason: effectiveReason,
            curated: true,
            protocolCallKeys: effectiveProtocolCallKeys(branchOf(ctx)),
            scheduledAtLeafId: ctx.sessionManager.getLeafId(),
          };
          syncBusy();
          return {
            content: [
              {
                type: "text" as const,
                text: `rollover scheduled: window #${draft.window} → #${draft.window + 1} (${validated.sections.length} section(s), ${validated.items.length} evidence item(s), ~${validated.totalTokens} tokens). End the turn now without further tool calls.`,
              },
            ],
            details: {
              status: "scheduled" as const,
              draftId: draft.draftId,
              fromWindow: draft.window,
              toWindow: draft.window + 1,
              sections: validated.sections.length,
              items: validated.items.length,
              totalTokens: validated.totalTokens,
            },
          };
        }

        // Guard against stray draftId-only or page-only calls silently opening a new draft (M7)
        if (params.draftId !== undefined || params.page !== undefined) {
          return fail(
            "draftId alone or page alone does nothing.",
            "Pass { draftId, page } to view a page, or pass draftId with keepSections/sections/keep/items to submit.",
          );
        }

        // Mode C: Preview outline (does NOT set busy)
        const origin: DraftOrigin = params.userRequested ? "user" : "model";
        const created = createLockedDraft(
          ctx,
          origin,
          params.userRequested ? "user" : "model",
          params.userRequested ? 0 : config.minReclaimTokens,
        );
        if (!created.ok) return fail(created.message);
        previewedThisRun = true;

        return {
          content: [{ type: "text" as const, text: renderOutlinePage(created.draft, 1, config) }],
          details: {
            status: "outline" as const,
            draftId: created.draft.draftId,
            page: 1,
            totalPages: created.draft.pages.length,
            sectionCount: created.draft.inheritedSections.length,
            itemCount: created.draft.items.length,
          },
        };
      },
    });

    // ---------------------------------------------------------------- history
    pi.registerTool({
      name: HISTORY_TOOL_NAME,
      label: "History",
      description:
        "Search, list, or read readable earlier entries on the current session branch across windows. Pass exactly one of query, id, or list: true. Reading by id re-attaches original images when present.",
      parameters: HISTORY_PARAMS,
      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const modes = [params.query !== undefined, params.id !== undefined, params.list === true].filter(Boolean).length;
        if (modes !== 1) {
          return {
            content: [{ type: "text" as const, text: "history: pass exactly one of query, id, or list: true." }],
            details: {},
            isError: true,
          };
        }
        const items = indexBranch(branchOf(ctx));
        if (params.list) {
          try {
            const r = listHistory(items, { window: params.window, limit: params.limit, offset: params.offset, from: params.from });
            return { content: [{ type: "text" as const, text: renderList(r, params.window) }], details: { total: r.total } };
          } catch (err) {
            return {
              content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
              details: {},
              isError: true,
            };
          }
        }
        if (params.id !== undefined) {
          const r = readHistory(items, params.id, params.context ?? 1);
          if (!r) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `history: entry "${params.id}" not found on this branch. Use an ID from a [history: ...] footer or history({ query }) / history({ list: true, from: "newest" }).`,
                },
              ],
              details: {},
              isError: false,
            };
          }
          const offset = params.offset ?? 0;
          const start = normalizeReadStart(r.target.text, offset);
          const text = renderRead(r, { offset, maxChars: config.historyReadMaxChars });
          const content: Array<
            { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
          > = [{ type: "text", text }];
          const attachImages = start === 0 && Boolean(r.target.images && r.target.images.length > 0);
          if (attachImages) {
            for (const img of r.target.images!) {
              content.push({ type: "image", data: img.data, mimeType: img.mimeType });
            }
          }
          return {
            content,
            details: { id: params.id, imageCount: attachImages ? (r.target.images?.length ?? 0) : 0 },
          };
        }
        try {
          const r = searchHistory(items, {
            query: params.query!,
            window: params.window,
            limit: params.limit,
            offset: params.offset,
            from: params.from,
          });
          return {
            content: [{ type: "text" as const, text: renderSearch(r, { query: params.query!, window: params.window, offset: params.offset, from: params.from }) }],
            details: { hits: r.hits.length },
          };
        } catch (err) {
          return {
            content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
            details: {},
            isError: true,
          };
        }
      },
    });

    // --------------------------------------------------------------- /context
    pi.registerCommand("context", {
      description: "Show current pi-curate window, pressure thresholds, and inherited handoff summary/evidence",
      handler: async (_args, ctx) => {
        const branch = branchOf(ctx);
        const context = contextOf(ctx);
        const win = currentWindow(branch);
        const inherited = readInheritedState(latestCompactionEntry(context));
        const usage = ctx.getContextUsage();
        const t = thresholdsOf(ctx, usage);
        const lines: string[] = [
          `pi-curate · window #${win} · usage=${usage?.tokens ?? "?"} tokens · reminder@${t.reminderTokens} · fallback@${t.fallbackTokens} · activeDrafts=${drafts.size}`,
        ];
        if (inherited.sections.length > 0) {
          lines.push(`Handoff Summary sections (${inherited.sections.length}):`);
          for (const s of inherited.sections) lines.push(`- [${s.name}] (w#${s.window}, ~${s.tokens}t)`);
        }
        if (inherited.items.length > 0) {
          lines.push(`Curated Evidence items (${inherited.items.length}):`);
          for (const it of inherited.items) {
            lines.push(`- [${it.id}] (${it.kind}, w#${it.window}, ~${it.tokens}t, ${it.sources.length} src) ${it.label}`);
          }
        }
        if (inherited.sections.length === 0 && inherited.items.length === 0) {
          lines.push("Inherited handoff: (none)");
        }
        if (ctx.hasUI) ctx.ui.notify(lines.join("\n"), "info");
      },
    });

    // -------------------------------------------------------- lifecycle hooks
    pi.on("input", async (event) => {
      const genuine = event.source === "interactive" || event.source === "rpc";
      idleTidy.input(genuine);
      if (genuine) {
        tidyContinuation = null;
        // Always expire any idle_tidy drafts on genuine user input (fixes B12 even if idleTidy already settled without submitting)
        dropDraftsByOrigin("idle_tidy");
      }
      syncBusy();
      return undefined;
    });

    pi.on("user_bash", async () => {
      idleTidy.cancel();
      syncBusy();
    });

    pi.on("agent_start", async () => {
      idleTidy.agentStarted();
      runAborted = false;
      previewedThisRun = false;
      syncBusy();
    });

    pi.on("turn_start", async (_event, ctx) => {
      reconcileProposal(ctx);
    });

    function idleTidyEligible(ctx: ExtensionContext): boolean {
      const usage = ctx.getContextUsage();
      if (config.idleTidyMinContextTokens > 0) {
        if (usage?.tokens == null || usage.tokens < config.idleTidyMinContextTokens) return false;
      }
      const branch = branchOf(ctx);
      const context = contextOf(ctx);
      const excluded = collectProtocolEntryIds(branch, context, effectiveProtocolCallKeys(branch));
      const cutoffId = findSnapshotCutoffId(context, excluded);
      if (cutoffId === null) return false;
      const cal = computeSameModelCalibration({
        context,
        activeProvider: ctx.model?.provider,
        activeModelId: ctx.model?.id,
        systemOverheadTokens: estimateSystemOverheadTokens(ctx, pi),
        hasUnpersistedSystemAugment: sawUnpersistedSystemAugment,
      });
      const { netReclaimTokens } = estimateNetReclaim(context, cutoffId, cal.factor);
      return netReclaimTokens >= config.idleTidyMinReclaimTokens;
    }

    pi.on("agent_end", async (_event, ctx) => {
      if (ctx.signal?.aborted) runAborted = true;
      idleTidy.agentEnded(
        ctx.mode === "tui" || ctx.mode === "rpc",
        () =>
          ctx.isIdle() &&
          !ctx.hasPendingMessages() &&
          !runAborted &&
          ctx.model !== undefined &&
          !externalOwner(ctx) &&
          !scheduled &&
          !proposal &&
          maintenance.kind === "idle" &&
          idleTidyEligible(ctx),
        (requestId) => {
          const created = createLockedDraft(ctx, "idle_tidy", "host", 0);
          if (!created.ok) {
            idleTidy.abortPending(requestId);
            syncBusy();
            return;
          }
          syncBusy();
          const outline = renderOutlinePage(created.draft, 1, config);
          try {
            pi.sendMessage(
              {
                customType: IDLE_TIDY_CUSTOM_TYPE,
                content: idleTidyText(outline),
                display: true,
                details: { piKind: "protocol", requestId, window: created.draft.window, draftId: created.draft.draftId },
              },
              { triggerTurn: true, deliverAs: "followUp" },
            );
          } catch (err) {
            drafts.delete(created.draft.draftId);
            idleTidy.abortPending(requestId);
            syncBusy();
            throw err;
          }
        },
      );
    });

    pi.on("turn_end", async (event, ctx) => {
      if (ctx.signal?.aborted) runAborted = true;

      // 1. Model submitted during forced maintenance: commit inside turn_end without aborting
      if (scheduled?.reason === "fallback") {
        const pending = scheduled;
        scheduled = null;
        for (const key of protocolCallKeys) pending.protocolCallKeys.add(key);

        if (runAborted || event.outcome !== "completed" || event.entries.some((e) => e.type === "compaction")) {
          maintenance = { kind: "idle" };
          syncBusy();
          return undefined;
        }
        // Check fingerprint INCLUDING any context_edit drafts proposed earlier in this boundary batch (fixes A3/B3)
        const validityErr = isDraftStillValid(pending.draft, ctx, event.entries);
        const context = contextOf(ctx);
        const lastComp = latestCompactionEntry(context);
        const cutStillOnBranch =
          pending.draft.snapshotCutoffId === null || context.some((e) => e.id === pending.draft.snapshotCutoffId);
        const fpMatches =
          (!validityErr || validityErr.includes("already consumed")) &&
          (lastComp?.id ?? null) === pending.draft.lastCompactionId &&
          cutStillOnBranch &&
          computeCoveredFingerprint(context, pending.draft.snapshotCutoffId, event.entries, branchOf(ctx)) === pending.draft.coveredFingerprint;

        if (fpMatches) {
          const { firstKeptEntryId, cleanupEdits } = resolveDynamicCut(
            branchOf(ctx),
            context,
            pending.draft.snapshotCutoffId,
            pending.protocolCallKeys,
            event.entries,
            pending.scheduledAtLeafId,
          );
          // Model successfully submitted curation under maintenance pressure -> use curated continuation, not mechanical-fallback warning
          const continueText = idleTidy.activeRequest !== null ? TIDY_CONTINUE : SCHEDULED_CONTINUE;
          const entries = buildBoundaryDrafts(
            ctx,
            {
              window: pending.draft.window,
              firstKeptEntryId,
              cleanupEdits,
              reason: "fallback",
              curated: true,
              sections: pending.sections,
              items: pending.items,
            },
            continueText,
          );
          return { entries: mergeBoundaryEntries(event.entries, entries), continue: true };
        }
        // Draft was invalidated by concurrent boundary edits: count this attempt as spent and fall through
        // to the maintenance state machine below so MAX_MAINTENANCE_ATTEMPTS stays a hard cap.
        if (maintenance.kind === "requested") {
          maintenance = {
            ...maintenance,
            lastError: validityErr ?? "previous submission draft expired due to concurrent context edits",
          };
        } else {
          syncBusy();
          return undefined;
        }
      }

      if (event.entries.some((e) => e.type === "compaction")) {
        if (maintenance.kind === "requested") {
          maintenance = { kind: "idle" };
          syncBusy();
        }
        return undefined;
      }

      if (runAborted || scheduled || proposal || externalOwner(ctx)) return undefined;
      if (event.message.role !== "assistant") return undefined;

      const branch = branchOf(ctx);
      const win = currentWindow(branch);

      // 2. Ongoing forced maintenance checkpoint: model did not successfully submit on previous attempt
      if (maintenance.kind === "requested") {
        if (maintenance.attempt < MAX_MAINTENANCE_ATTEMPTS) {
          const nextAttempt = maintenance.attempt + 1;
          const priorError = maintenance.lastError;
          const created = createLockedDraft(ctx, "maintenance", "fallback", 0, event.entries);
          if (created.ok) {
            maintenance = { kind: "requested", attempt: nextAttempt, window: win, draftId: created.draft.draftId };
            syncBusy();
            pi.sendMessage(
              {
                customType: MAINTENANCE_CUSTOM_TYPE,
                content: maintenanceRequestText(nextAttempt, renderOutlinePage(created.draft, 1, config), priorError, created.draft.draftId),
                display: true,
                details: { piKind: "protocol", attempt: nextAttempt, window: win, draftId: created.draft.draftId },
              },
              { deliverAs: "steer" },
            );
            return undefined;
          }
        }
        // Exhausted 2 maintenance attempts -> honest mechanical fallback
        maintenance = { kind: "idle" };
        maintenanceExhaustedForWindow = win;
        const continueText = idleTidy.activeRequest !== null ? TIDY_CONTINUE : FALLBACK_CONTINUE;
        const fallbackEntries = buildMechanicalFallbackBoundary(ctx, continueText, event.entries);
        if (fallbackEntries) {
          return { entries: mergeBoundaryEntries(event.entries, fallbackEntries), continue: true };
        }
        syncBusy();
        return undefined;
      }

      // 3. Pressure watch
      const usage = ctx.getContextUsage();
      const zone = zoneFor(usage?.tokens ?? null, thresholdsOf(ctx, usage));
      if (zone === "normal") return undefined;

      if (zone === "fallback") {
        if (maintenanceExhaustedForWindow === win) {
          const continueText = idleTidy.activeRequest !== null ? TIDY_CONTINUE : FALLBACK_CONTINUE;
          const fallbackEntries = buildMechanicalFallbackBoundary(ctx, continueText, event.entries);
          if (fallbackEntries) {
            return { entries: mergeBoundaryEntries(event.entries, fallbackEntries), continue: true };
          }
          return undefined;
        }
        const created = createLockedDraft(ctx, "maintenance", "fallback", 0, event.entries);
        if (!created.ok) return undefined;
        maintenance = { kind: "requested", attempt: 1, window: win, draftId: created.draft.draftId };
        syncBusy();
        pi.sendMessage(
          {
            customType: MAINTENANCE_CUSTOM_TYPE,
            content: maintenanceRequestText(1, renderOutlinePage(created.draft, 1, config), undefined, created.draft.draftId),
            display: true,
            details: { piKind: "protocol", attempt: 1, window: win, draftId: created.draft.draftId },
          },
          { deliverAs: "steer" },
        );
        return undefined;
      }

      // Soft reminder zone (also check persisted current-window visible reminder so restarts never re-fire in the same window)
      if (idleTidy.activeRequest !== null || reminderShownForWindow === win || previewedThisRun) return undefined;
      const ctxEntries = contextOf(ctx);
      const ctxEdits = collectContextEdits(ctxEntries, event.entries);
      if (
        ctxEntries.some((e) => {
          if (e.type !== "custom_message" || e.customType !== REMINDER_CUSTOM_TYPE) return false;
          if (effectiveContextMessages(e, ctxEdits).length === 0) return false;
          const scopeWin = (e.details as { window?: number } | undefined)?.window;
          return scopeWin === undefined || scopeWin === win;
        })
      ) {
        reminderShownForWindow = win;
        return undefined;
      }
      const created = createLockedDraft(ctx, "reminder", "host", 0, event.entries);
      if (!created.ok) return undefined;
      reminderShownForWindow = win;
      pi.sendMessage(
        {
          customType: REMINDER_CUSTOM_TYPE,
          content: reminderText(renderOutlinePage(created.draft, 1, config)),
          display: true,
          details: { piKind: "protocol", window: win, draftId: created.draft.draftId },
        },
        { deliverAs: "steer" },
      );
      return undefined;
    });

    // Scheduled model/user/host rollover at agent_before_settle
    pi.on("agent_before_settle", async (event, ctx) => {
      reconcileProposal(ctx);
      if (!scheduled) return undefined;
      const pending = scheduled;
      scheduled = null;

      for (const key of protocolCallKeys) pending.protocolCallKeys.add(key);

      if ((runAborted || event.outcome === "aborted") && pending.reason !== "user") {
        syncBusy();
        return undefined;
      }
      if (externalOwner(ctx) || event.entries.some((e) => e.type === "compaction")) {
        syncBusy();
        return undefined;
      }

      const context = contextOf(ctx);
      const lastComp = latestCompactionEntry(context);
      const cutStillOnBranch =
        pending.draft.snapshotCutoffId === null || context.some((e) => e.id === pending.draft.snapshotCutoffId);
      const fpStillValid =
        (lastComp?.id ?? null) === pending.draft.lastCompactionId &&
        cutStillOnBranch &&
        computeCoveredFingerprint(context, pending.draft.snapshotCutoffId, event.entries, branchOf(ctx)) === pending.draft.coveredFingerprint;

      if (!fpStillValid) {
        syncBusy();
        return undefined;
      }

      const { firstKeptEntryId, cleanupEdits } = resolveDynamicCut(
        branchOf(ctx),
        context,
        pending.draft.snapshotCutoffId,
        pending.protocolCallKeys,
        event.entries,
        pending.scheduledAtLeafId,
      );

      const continueText = idleTidy.activeRequest !== null ? TIDY_CONTINUE : SCHEDULED_CONTINUE;
      const entries = buildBoundaryDrafts(
        ctx,
        {
          window: pending.draft.window,
          firstKeptEntryId,
          cleanupEdits,
          reason: pending.reason,
          curated: pending.curated,
          sections: pending.sections,
          items: pending.items,
        },
        continueText,
      );
      return { entries: mergeBoundaryEntries(event.entries, entries), continue: true };
    });

    pi.on("agent_settled", async (event, ctx) => {
      const wasIdleTidy = idleTidy.activeRequest !== null;
      idleTidy.settled();
      reconcileProposal(ctx);
      // If an idle tidy run ended without rolling over, immediately expire its draft(s) (fixes B12)
      if (wasIdleTidy && !scheduled && !proposal) {
        dropDraftsByOrigin("idle_tidy");
      }
      // On abort, Pi skips agent_before_settle or cancels continuation: clear all pending rollover/tidy state so busy converges to idle.
      if (event.aborted || runAborted) {
        scheduled = null;
        tidyContinuation = null;
        dropDraftsByOrigin("idle_tidy");
        if (maintenance.kind === "requested") maintenance = { kind: "idle" };
        runAborted = false;
      }
      if (tidyContinuation?.seen) tidyContinuation = null;
      syncBusy();
    });

    // Never silently hijack user /compact (especially with customInstructions) or other extensions' compactions.
    pi.on("session_compact", () => {
      clearWindowTransientState();
    });
    pi.on("session_tree", () => {
      idleTidy.reset();
      reminderShownForWindow = null;
      maintenanceExhaustedForWindow = null;
      clearWindowTransientState();
    });
    pi.on("session_start", () => {
      idleTidy.reset();
      reminderShownForWindow = null;
      maintenanceExhaustedForWindow = null;
      sawUnpersistedSystemAugment = false;
      clearWindowTransientState();
    });

    function mergeBoundaryEntries(
      eventEntries: readonly SessionBoundaryDraft[],
      boundaryEntries: readonly SessionBoundaryDraft[],
    ): SessionBoundaryDraft[] {
      const [compDraft, ...restDrafts] = boundaryEntries;
      const hasTail = compDraft?.type === "compaction" && compDraft.firstKeptEntryId !== null;
      const bizBefore: SessionBoundaryDraft[] = [];
      const otherBefore: SessionBoundaryDraft[] = [];
      for (const d of eventEntries) {
        if (d.type === "custom_message") {
          if (!isExcludedCustomMessage(d)) bizBefore.push(d);
          else if (!hasTail) otherBefore.push(d);
        } else {
          otherBefore.push(d);
        }
      }
      return [...otherBefore, compDraft!, ...bizBefore, ...restDrafts];
    }

    function checkUnpersistedSystemAugment(messages: readonly unknown[] | undefined, ctx: ExtensionContext): void {
      if (!Array.isArray(messages)) return;
      const liveSys = messages.filter(
        (m): m is { role: "system"; content?: unknown; sections?: Record<string, string> } =>
          Boolean(m && typeof m === "object" && (m as { role?: string }).role === "system"),
      );
      if (liveSys.length === 0) return;
      let persistedSys: Array<{ content?: unknown; sections?: Record<string, string> }> = [];
      try {
        const sm = ctx.sessionManager as unknown as { buildSessionContext?: () => { messages: unknown[] } };
        const built = typeof sm.buildSessionContext === "function" ? sm.buildSessionContext().messages : [];
        persistedSys = built.filter(
          (m): m is { content?: unknown; sections?: Record<string, string> } =>
            Boolean(m && typeof m === "object" && (m as { role?: string }).role === "system"),
        );
      } catch {
        persistedSys = branchOf(ctx)
          .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message" && e.message.role === "system")
          .map((e) => e.message as unknown as { content?: unknown; sections?: Record<string, string> });
      }
      if (persistedSys.length === 0) return;
      if (liveSys.length !== persistedSys.length) {
        sawUnpersistedSystemAugment = true;
        return;
      }
      for (let i = 0; i < liveSys.length; i++) {
        const liveLen = JSON.stringify(liveSys[i]!.content ?? "").length + JSON.stringify(liveSys[i]!.sections ?? {}).length;
        const storedLen =
          JSON.stringify(persistedSys[i]!.content ?? "").length + JSON.stringify(persistedSys[i]!.sections ?? {}).length;
        if (Math.abs(liveLen - storedLen) > 64) {
          sawUnpersistedSystemAugment = true;
          return;
        }
      }
    }

    // Detect request-local system prompt augmentation (context_with_system) so calibration safely falls back to 1.0 (fixes B7).
    pi.on("context_with_system" as any, (event: any, ctx: ExtensionContext) => {
      checkUnpersistedSystemAugment(event?.messages, ctx);
      const persisted = estimateSystemOverheadTokens(ctx, pi);
      const liveSys = typeof event?.systemPrompt === "string" ? estimateTextTokens(event.systemPrompt) : null;
      const getPrompt = (ctx as unknown as { getSystemPrompt?: () => string | undefined }).getSystemPrompt;
      const baseSys = typeof getPrompt === "function" ? getPrompt() : undefined;
      if (liveSys !== null && baseSys !== undefined && Math.abs(liveSys - estimateTextTokens(baseSys)) > 20) {
        sawUnpersistedSystemAugment = true;
      } else if (persisted === null) {
        sawUnpersistedSystemAugment = true;
      }
      return undefined;
    });

    // Expire stale housekeeping messages in model context without altering array membership or identities.
    pi.on("context", async (event, ctx) => {
      const branch = branchOf(ctx);
      const win = currentWindow(branch);
      checkUnpersistedSystemAugment(event.messages, ctx);
      const activeAttempt = maintenance.kind === "requested" ? maintenance.attempt : null;
      for (const m of event.messages) {
        if (m.role !== "custom") continue;
        if (m.customType === IDLE_TIDY_CUSTOM_TYPE) {
          const scope = m.details as { requestId?: string; window?: number } | undefined;
          if (idleTidy.activeRequest !== null && scope?.requestId === idleTidy.activeRequest && scope.window === win) continue;
          m.content = "[pi-curate] (earlier idle context tidy — expired; no action required)";
        } else if (m.customType === TIDY_CONTINUE_CUSTOM_TYPE) {
          const scope = m.details as { requestId?: string; window?: number } | undefined;
          if (tidyContinuation !== null && scope?.requestId === tidyContinuation.requestId && scope.window === win && tidyContinuation.window === win) {
            tidyContinuation.seen = true;
            continue;
          }
          m.content = "[pi-curate] (earlier idle tidy continuation — expired; no action required)";
        } else if (m.customType === REMINDER_CUSTOM_TYPE) {
          const scope = m.details as { window?: number; draftId?: string } | undefined;
          if (scope?.window === win && activeAttempt === null) {
            if (!scope.draftId || drafts.has(scope.draftId)) continue;
            m.content =
              "[pi-curate] (earlier rollover reminder — supplied draftId expired after restart; optional: call new_context() for a fresh outline if you want to roll over)";
            continue;
          }
          m.content = "[pi-curate] (earlier rollover reminder — expired; no action required)";
        } else if (m.customType === MAINTENANCE_CUSTOM_TYPE) {
          const scope = m.details as { attempt?: number; window?: number } | undefined;
          if (activeAttempt !== null && scope?.attempt === activeAttempt && scope.window === win) continue;
          m.content = `[pi-curate] (earlier maintenance request #${scope?.attempt ?? "?"} — inactive; no action required)`;
        }
      }
      return undefined;
    });

    pi.on("before_agent_start", async (event) => {
      idleTidy.cancel();
      const forced = event.systemPromptOptions.forceSystemPrompt;
      if (forced !== undefined) {
        return forced.includes(SYSTEM_PROMPT_SECTION) ? undefined : { systemPrompt: `${forced}\n\n${SYSTEM_PROMPT_SECTION}` };
      }
      event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, pi_curate: SYSTEM_PROMPT_SECTION };
      return undefined;
    });
  };
}

export default createPiCurateExtension();
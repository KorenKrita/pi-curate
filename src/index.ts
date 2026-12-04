import { findCutPoint, type ContextEditEntry, type ExtensionAPI, type ExtensionContext, type SessionBoundaryDraft, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  applyContextEdits, buildHandoff, buildUserRoster, collectContextEdits, CURATE_KIND, entryImages, entryText,
  estimateTokens, findToolOwner, firstLine, fitItemsAndRender, foldSkillBlocks, isCodemodeCurateResult,
  isCurateDetails, isExcludedCustom, isHumanUserEntry, loadConfig, normalizeInheritedItem, queryHistory,
  readCompactionSettings, resolveThresholds, trimBlankEdgeLines, truncateTokens, windowOfBranch, type CurateConfig, type CuratedItem,
  type CurateDetails, type HandoffSection, type RolloverReason,
} from "./handoff.ts";

const CT = {
  reminder: "pi-curate/reminder",
  maint: "pi-curate/maintenance",
  idle: "pi-curate/idle-tidy",
  cont: "pi-curate/continue",
  tidyCont: "pi-curate/tidy-continue",
} as const;

const GUIDANCE_BODY = `## Context rollover and history
- \`new_context(...)\`: single-step zero-tail rollover into a fresh window — submit your full handoff directly in one call (no preview/outline step). Anything not carried below leaves the window and stays readable via \`history()\`. After scheduling, end the turn briefly and write your full reply/continuation in the new window (this turn's closing reply is dropped on rollover).
- **Default retention rule**:
  - **Human \`user\` messages**: auto-kept verbatim (with \`<skill>\` folded) and snowballed across windows (\`carry=user\`), unless replaced via \`replaceUserItems\` or removed via \`dropUserItems\`.
  - **Everything else** (assistant replies, tool calls/results, machine callbacks, non-\`carry=user\` inherited items/sections): dropped by default and never snowballs unless explicitly kept or rewritten.
- **How to use on a normal rollover**:
  - Write \`sections\` (\`Task\`, \`State\`, \`Decisions\`, \`Next\`, \`Refs\`; no direct history IDs) for the big picture, plus \`rewrites\` for key work/tool/decision evidence you want backed by \`[history: id]\`.
  - Leave normal human user messages alone — they carry forward automatically. Do not drop tiny routine confirmations (like "ok" / "可以") just to save a few tokens.
  - Use \`replaceUserItems\` when: (1) a user message is oversized or noisy (big log, bloated citation metadata), (2) a short user reply depends on assistant context that will drop (e.g. user replied "3" to a numbered options list — condense into a self-contained decision and cite the options turn in \`anchors\`), or (3) a reminder/refusal flags budget pressure. Replacements stay in place chronologically (\`kind=rewrite carry=user note=model\`) and keep snowballing.
  - Use \`dropUserItems\` only for obsolete, superseded, or noisy carried user items (raw history stays intact).
- **Complete fields** (no need to call \`describeTool\` / \`help\`):
  - \`sections\` / \`keepSections\`: new/updated summary sections, or inherited section names to keep verbatim.
  - \`keep\`: unique 15–35 char verbatim phrases (from this window) or inherited IDs for assistant/tool/machine entries to preserve verbatim (human \`user\` messages are auto-kept and never needed here).
  - \`rewrites\`: \`[{ id?, label, body, anchors }]\` — distill work/tool/assistant evidence and attach \`[history: id]\`. Never removes cited user messages and does NOT snowball.
  - \`replaceUserItems\`: \`[{ id?, label, body, targets, anchors? }]\` — \`targets\` (required; matched strictly against carried/human user text by ID -> exact full-message text -> unique substring, excluding separate system tags like \`<day_pulse_tick>\`, so short replies like \`"1"\` or \`"3"\` match directly without looking up IDs) are replaced in place; optional \`anchors\` cite extra non-replaced context.
  - \`dropUserItems\`: \`["<id, exact text, or unique quote>", ...]\` — remove obsolete or noisy user items from future rollovers (same exact-before-substring matching).
  - \`userRequested\`: optional boolean — set \`true\` only when the user explicitly asked to roll over now.
  - **Anchor tip** (\`keep\` / \`anchors\`): copy a unique 15–35 char verbatim phrase from the target reply/tool output, or use an inherited/history ID; avoid bare paths, commit hashes, or repeated terms (\`anchors\` matching >5 entries and ambiguous \`keep\` quotes are refused).
- \`history({ id, offset? } | { query, window?, order? } | { list: true, window?, order? })\`: inspect earlier windows (newest-first; page-1 images). During idle tidy, never resume prior work.`;
const GUIDANCE_TAGGED = `<pi_curate>\n${GUIDANCE_BODY}\n</pi_curate>`;

const CHEAT_SHEET = [
  "Default rule: human user messages auto-keep & snowball (carry=user); everything else (assistant/tools/callbacks/non-user inherited items) drops unless passed.",
  "Normal rollover (one step): pass sections for overview + rewrites for key work/tool evidence (anchors: copy a unique 15-35 char verbatim phrase or ID; avoid bare paths/hashes repeating >5x).",
  'Only touch user items when needed: use replaceUserItems ({ targets, anchors?, label, body }) for oversized/noisy messages, context-dependent short replies (e.g. "3" -> full decision + options turn in anchors), or budget warnings; use dropUserItems only for obsolete/noisy items (skip tiny routine acks).',
  'Minimal example: new_context({ sections: { Task: "...", State: "...", Decisions: "...", Next: "...", Refs: "..." } })',
].join("\n");

const NEW_CTX_PARAMS = Type.Object(
  {
    keepSections: Type.Optional(Type.Array(Type.String(), { description: "Inherited section names from the prior window to keep verbatim." })),
    sections: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "High-level summary sections (Task, State, Decisions, Next, Refs). Empty string omits a section." })),
    keep: Type.Optional(Type.Array(Type.String(), { description: "Unique 15–35 char verbatim phrases (from this window) or inherited IDs for assistant/tool/machine entries to preserve verbatim. Human user messages are auto-kept and never needed here." })),
    rewrites: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.Optional(Type.String({ description: "Optional explicit ID." })),
            label: Type.String({ description: "Short title (required)." }),
            body: Type.String({ description: "Distilled work/tool summary (required, non-empty). Never removes cited user items and does not snowball." }),
            anchors: Type.Array(Type.String(), { description: "Required backing anchors: copy a unique 15–35 char verbatim phrase from the target reply/tool output, or use an inherited/history ID; avoid bare paths, commit hashes, or repeated terms (>5 matches are refused)." }),
          },
        ),
        { description: "Distill work/tool/assistant evidence and attach [history: id]. Never removes cited user messages and does not snowball." },
      ),
    ),
    replaceUserItems: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.Optional(Type.String({ description: "Optional explicit ID." })),
            label: Type.String({ description: "Short title (required)." }),
            body: Type.String({ description: "Self-contained model note replacing the targeted user item(s) in place; carries across windows as kind=rewrite carry=user note=model." }),
            targets: Type.Array(Type.String(), { description: "Required list of carried/human user items to replace (matched by ID -> exact full user text -> unique substring; separate system messages like <day_pulse_tick> are excluded, so short replies like \"1\" or \"3\" match directly without needing an ID; automatically added to sources)." }),
            anchors: Type.Optional(Type.Array(Type.String(), { description: "Optional extra non-replaced context to cite in [history: ...] (e.g. a unique 15–35 char verbatim phrase from the assistant options turn for a short reply like \"3\"; avoid repeated terms >5x)." })),
          },
        ),
        { description: "Replace/condense carried human user items in place with a self-contained snowballed note. Use for oversized/noisy messages, short replies depending on dropped assistant context (e.g. \"3\"), or budget warnings." },
      ),
    ),
    dropUserItems: Type.Optional(Type.Array(Type.String(), { description: "Remove obsolete or noisy carried human user items from future rollovers (matched by ID -> exact full user text -> unique substring; skip tiny routine confirmations like \"ok\" on normal rollovers; raw history stays intact)." })),
    userRequested: Type.Optional(Type.Boolean({ description: "Set true only when the user explicitly asked to roll over now." })),
  },
);

const HISTORY_PARAMS = Type.Object({
  id: Type.Optional(Type.String()),
  query: Type.Optional(Type.String()),
  list: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Number()),
  offset: Type.Optional(Type.Number()),
  window: Type.Optional(Type.Number()),
  order: Type.Optional(Type.Union([Type.Literal("newest"), Type.Literal("oldest")])),
});

const ALLOWED_TOP_KEYS = new Set(["keepSections", "sections", "keep", "rewrites", "replaceUserItems", "dropUserItems", "userRequested"]);
const ALLOWED_RW_KEYS = new Set(["id", "label", "body", "anchors"]);
const ALLOWED_REP_KEYS = new Set(["id", "label", "body", "targets", "anchors"]);

function validateRawParams(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["new_context expects an object argument"];
  const obj = raw as Record<string, unknown>;
  const errs: string[] = [];
  for (const k of Object.keys(obj)) {
    if (!ALLOWED_TOP_KEYS.has(k)) errs.push(`unknown parameter "${k}"`);
  }
  if (Array.isArray(obj["rewrites"])) {
    obj["rewrites"].forEach((item, idx) => {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        for (const k of Object.keys(item as Record<string, unknown>)) {
          if (!ALLOWED_RW_KEYS.has(k)) errs.push(`rewrites[${idx}]: unknown field "${k}"`);
        }
      }
    });
  }
  if (Array.isArray(obj["replaceUserItems"])) {
    obj["replaceUserItems"].forEach((item, idx) => {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        for (const k of Object.keys(item as Record<string, unknown>)) {
          if (!ALLOWED_REP_KEYS.has(k)) errs.push(`replaceUserItems[${idx}]: unknown field "${k}"`);
        }
      }
    });
  }
  return errs;
}

export type ScheduleIdle = (cb: () => void, ms: number) => () => void;
const defaultSchedule: ScheduleIdle = (cb, ms) => {
  const t = setTimeout(cb, ms);
  t.unref();
  return () => clearTimeout(t);
};

const windowOf = windowOfBranch;

/** Rewind cutIdx to a fixed point so every visible toolResult (business or protocol) in [cutIdx..end) has its owning assistant inside the kept suffix (B6/A2). */
function rewindCutForAllToolResults(entries: readonly SessionEntry[], start: number, initialCutIdx: number): number {
  let cutIdx = initialCutIdx;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = cutIdx; i < entries.length; i++) {
      const e = entries[i]!;
      if (e.type !== "message" || e.message.role !== "toolResult") continue;
      const owner = findToolOwner(entries, e);
      if (owner) {
        const oi = entries.indexOf(owner);
        if (oi >= start && oi < cutIdx) {
          cutIdx = oi;
          changed = true;
        }
      }
    }
  }
  return cutIdx;
}

/** Reconstruct the SDK-visible current window: compaction + kept tail + post-compaction entries, with context_edits applied (A4). */
function contextSlice(
  branch: readonly SessionEntry[],
  extraDrafts?: readonly { type?: string; targetId?: string; replacement?: ContextEditEntry["replacement"] }[],
): SessionEntry[] {
  let raw: SessionEntry[] = [...branch];
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "compaction") {
      const keptId = e.firstKeptEntryId;
      if (keptId && keptId !== e.id) {
        const kIdx = branch.findIndex((x) => x.id === keptId);
        if (kIdx >= 0 && kIdx < i) { raw = [e, ...branch.slice(kIdx, i), ...branch.slice(i + 1)]; break; }
      }
      raw = branch.slice(i);
      break;
    }
  }
  return applyContextEdits(raw, collectContextEdits(branch, extraDrafts));
}

function lastAssistantId(branch: readonly SessionEntry[]): string | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "message" && e.message.role === "assistant") return e.id;
  }
  return null;
}

function queryVars(pi: ExtensionAPI): string | null {
  const holder: { value?: string | null } = {};
  (pi.events as { emit?: (ev: string, data: unknown) => void })?.emit?.("pi-codemode:query-vars-sync", holder);
  return typeof holder.value === "string" && holder.value.trim() ? holder.value.trim() : null;
}

export function createPiCurateExtension(opts?: { config?: Partial<CurateConfig>; scheduleIdle?: ScheduleIdle }) {
  return function piCurateV3(pi: ExtensionAPI): void {
    const cfg: CurateConfig = { ...loadConfig(), ...opts?.config };
    if (!cfg.enabled) return;
    const scheduleIdle = opts?.scheduleIdle ?? defaultSchedule;

    let scheduled: {
      window: number;
      reason: RolloverReason;
      leafId: string | null;
      branchLen: number;
      sections: HandoffSection[];
      items: CuratedItem[];
      omittedUserCarryIds: string[];
      sourceIds: Set<string>;
      summary: string;
    } | null = null;
    let pendingCommit = false;
    let maintAttempt = 0;
    let maintExhaustedWin: number | null = null;
    let remindedWin: number | null = null;
    let cancelIdleTimer: (() => void) | null = null;
    let idleEligible = false;
    let idleActive = false;
    let idleReqId = 0;
    let lastBusy = false;

    const activeCodemodeCalls = new Set<string>();
    const curateInvokedInCodemode = new Set<string>();
    const pureCurateCodemodeIds = new Set<string>();
    const mixedBusinessCodemodeIds = new Set<string>();

    const emit = (ev: string) => (pi.events as { emit?: (e: string, d: unknown) => void })?.emit?.(ev, undefined);
    const setBusy = () => {
      const busy = Boolean(scheduled || pendingCommit || maintAttempt > 0 || idleActive);
      if (busy !== lastBusy) {
        lastBusy = busy;
        emit(busy ? "pi-curate:busy" : "pi-curate:idle");
      }
    };
    const cancelIdle = () => {
      cancelIdleTimer?.();
      cancelIdleTimer = null;
    };
    const resetWindow = () => {
      scheduled = null;
      pendingCommit = false;
      maintAttempt = 0;
      idleActive = false;
      setBusy();
    };
    const resetSession = () => {
      cancelIdle();
      remindedWin = null;
      maintExhaustedWin = null;
      activeCodemodeCalls.clear();
      curateInvokedInCodemode.clear();
      pureCurateCodemodeIds.clear();
      mixedBusinessCodemodeIds.clear();
      resetWindow();
    };
    const physWindow = (ctx: ExtensionContext, u: { contextWindow?: number } | null | undefined) =>
      (u?.contextWindow && u.contextWindow > 0 ? u.contextWindow : ctx.model?.contextWindow) ?? 0;
    const isExternal = (ctx: ExtensionContext) => Boolean(ctx.model?.id && cfg.externalCompactionModels.includes(ctx.model.id));

    const preflightBlock = (branch: readonly SessionEntry[]): string => {
      const roster = buildUserRoster(contextSlice(branch), branch, cfg.maxKeepItemTokens, cfg.maxHandoffTokens);
      const notes = [`User snowball: ${roster.count} item(s) (~${roster.totalTokens}t / ${cfg.maxHandoffTokens}t budget).`];
      const shownIds = new Set<string>();
      if (roster.oversized.length > 0) {
        notes.push(
          "Oversized user items (> limit; handle with replaceUserItems or dropUserItems):",
          ...roster.oversized.slice(0, 5).map((o) => {
            shownIds.add(o.id);
            return `  - [${o.id}] (~${o.tokens}t) ${o.preview}`;
          }),
        );
      }
      if (cfg.maxHandoffTokens > 0 && roster.totalTokens * 2 >= cfg.maxHandoffTokens) {
        const topExtra = roster.largest.filter((x) => !shownIds.has(x.id)).slice(0, 5);
        if (topExtra.length > 0) {
          notes.push(
            "Largest carried user items (snowball >= 50% budget; condense/drop if stale):",
            ...topExtra.map((o) => `  - [${o.id}] (~${o.tokens}t) ${o.preview}`),
          );
        }
      }
      return `${CHEAT_SHEET}\n${notes.join("\n")}`;
    };

    pi.on("tool_execution_start", (event) => {
      if (event.toolName === "codemode") activeCodemodeCalls.add(event.toolCallId);
    });
    pi.on("tool_execution_end", (event) => {
      if (event.toolName !== "codemode") return;
      activeCodemodeCalls.delete(event.toolCallId);
      if (!curateInvokedInCodemode.has(event.toolCallId)) return;
      const details = (event.result as { details?: { touchedPaths?: unknown[]; ledger?: Array<{ tool?: string; op?: string }> } } | undefined)?.details;
      const hasTouched = Array.isArray(details?.touchedPaths) && details.touchedPaths.length > 0;
      const hasOtherLedger = Array.isArray(details?.ledger) && details.ledger.some((l) => l.tool !== "new_context" && l.tool !== "history");
      if (hasTouched || hasOtherLedger) mixedBusinessCodemodeIds.add(event.toolCallId);
      else pureCurateCodemodeIds.add(event.toolCallId);
    });

    const isVisibleLateBizToolResult = (ctxEntries: readonly SessionEntry[], e: SessionEntry): boolean => {
      if (e.type !== "message") return false;
      const m = e.message as { role: string; toolName?: string };
      return (
        m.role === "toolResult" &&
        m.toolName !== "new_context" &&
        m.toolName !== "history" &&
        !isCodemodeCurateResult(ctxEntries, e, pureCurateCodemodeIds, mixedBusinessCodemodeIds)
      );
    };

    const resolveCutId = (ctx: ExtensionContext, leafId: string | null, eventEntries: readonly SessionBoundaryDraft[]): string | null => {
      const ctxEntries = contextSlice(ctx.sessionManager.getBranch(), eventEntries as readonly { type?: string; targetId?: string; replacement?: ContextEditEntry["replacement"] }[]);
      const start = ctxEntries[0]?.type === "compaction" ? 1 : 0;
      const from = leafId ? ctxEntries.findIndex((e) => e.id === leafId) : start - 1;
      let firstBizIdx = -1;
      for (let i = Math.max(start, from + 1); i < ctxEntries.length; i++) {
        const e = ctxEntries[i]!;
        if (e.type === "custom_message") {
          if (!isExcludedCustom(e, cfg.excludeCustomTypes)) { firstBizIdx = i; break; }
          continue;
        }
        if (e.type !== "message") continue;
        const m = e.message as { role: string };
        if (m.role === "user" || m.role === "bashExecution" || isVisibleLateBizToolResult(ctxEntries, e)) {
          firstBizIdx = i;
          break;
        }
      }
      if (firstBizIdx < 0) return null;
      const cutIdx = rewindCutForAllToolResults(ctxEntries, start, firstBizIdx);
      return ctxEntries[cutIdx]!.id;
    };

    const makeBoundary = (win: number, reason: RolloverReason, curated: boolean, sections: HandoffSection[], items: CuratedItem[], firstKeptEntryId: string | null, isTidy: boolean, omittedUserCarryIds?: readonly string[]): SessionBoundaryDraft[] => {
      const nextWin = win + 1;
      let persistedSections = sections;
      if (!curated) {
        const hasNext = sections.some((s) => s.name.toLowerCase() === "next");
        persistedSections = sections
          .filter((s) => !(hasNext && s.name.toLowerCase() === "prior next"))
          .map((s) => (s.name.toLowerCase() === "next" ? { ...s, name: "Prior Next" } : s));
      }
      const fitted = fitItemsAndRender({ window: nextWin, previousWindow: win, reason, curated, sections: persistedSections, items, codemodeVarsLine: queryVars(pi), omittedUserCarryIds }, cfg.maxHandoffTokens);
      const details: CurateDetails = { kind: CURATE_KIND, version: 1, carryVersion: 2, window: nextWin, reason, curated, sections: persistedSections, items: fitted.items };
      return [
        { type: "compaction", summary: fitted.summary, firstKeptEntryId, details },
        {
          type: "custom_message",
          customType: isTidy ? CT.tidyCont : CT.cont,
          content: isTidy
            ? "Idle context tidy complete. Stop here and wait for the user."
            : "Context rollover complete. Resume only unfinished user-requested work from this handoff; if the user's request is already complete or only rollover was requested, stop and wait for the user.",
          display: true,
          details: { piKind: "rollover", window: nextWin },
        },
      ];
    };

    const mergeBoundary = (eventEntries: readonly SessionBoundaryDraft[], boundary: readonly SessionBoundaryDraft[]): SessionBoundaryDraft[] => {
      const pre: SessionBoundaryDraft[] = [];
      const postBiz: SessionBoundaryDraft[] = [];
      for (const e of eventEntries) {
        if (e.type === "custom_message" && !isExcludedCustom(e as unknown as SessionEntry, cfg.excludeCustomTypes)) postBiz.push(e);
        else pre.push(e);
      }
      return [...pre, ...boundary, ...postBiz];
    };

    const commitScheduled = (ctx: ExtensionContext, event: { outcome?: string; entries: readonly SessionBoundaryDraft[] }, onlyFallback: boolean) => {
      if (!scheduled || (onlyFallback && scheduled.reason !== "fallback")) return undefined;
      const p = scheduled;
      const wasTidy = idleActive;
      scheduled = null;
      maintAttempt = 0;
      idleActive = false;
      const branch = ctx.sessionManager.getBranch();
      if (isExternal(ctx) || event.entries.some((e) => e.type === "compaction") || windowOf(branch) !== p.window) { setBusy(); return undefined; }
      const postScheduleEdits = branch.slice(p.branchLen);
      const invalidated =
        postScheduleEdits.some((e) => e.type === "context_edit" && p.sourceIds.has(e.targetId)) ||
        event.entries.some(
          (e) => e.type === "context_edit" && typeof (e as { targetId?: unknown }).targetId === "string" && p.sourceIds.has((e as { targetId: string }).targetId),
        );
      if (invalidated) { setBusy(); return undefined; }
      const aborted = Boolean(ctx.signal?.aborted) || event.outcome === "aborted";
      if (onlyFallback ? (aborted || event.outcome !== "completed") : (aborted && p.reason !== "user")) { setBusy(); return undefined; }
      pendingCommit = true;
      setBusy();
      return { entries: mergeBoundary(event.entries, makeBoundary(p.window, p.reason, true, p.sections, p.items, resolveCutId(ctx, p.leafId, event.entries), wasTidy, p.omittedUserCarryIds)), continue: true };
    };

    pi.registerTool({
      name: "new_context",
      label: "New Context",
      description:
        "Single-step zero-tail rollover into a fresh window (submit directly in one call; no preview/outline). Human user messages auto-keep and snowball across windows (carry=user) unless replaced via replaceUserItems or removed via dropUserItems; assistant replies, tool calls/results, machine callbacks, and non-carry=user inherited items drop by default unless passed in sections/keep/rewrites.",
      parameters: NEW_CTX_PARAMS,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        for (const cmId of activeCodemodeCalls) curateInvokedInCodemode.add(cmId);
        if (isExternal(ctx)) {
          const msg = `new_context refused: model "${ctx.model?.id}" is managed by externalCompactionModels.`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        const keyErrs = validateRawParams(params);
        if (keyErrs.length > 0) {
          const msg = `new_context refused:\n- ${keyErrs.join("\n- ")}\n${CHEAT_SHEET}`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        const branch = ctx.sessionManager.getBranch();
        const win = windowOf(branch);
        if (scheduled && scheduled.window === win) {
          const msg = `new_context refused: a rollover for window #${win + 1} is already scheduled; finish this turn to commit it.`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        // Reject bare/empty calls (e.g. legacy v2 outline-preview habit) so auto-kept human user messages never trigger an accidental blank rollover.
        const hasExplicitPayload =
          Boolean(params.keepSections?.length) ||
          Boolean(params.sections && Object.keys(params.sections).length > 0) ||
          Boolean(params.keep?.length) ||
          Boolean(params.rewrites?.length) ||
          Boolean(params.replaceUserItems?.length) ||
          Boolean(params.dropUserItems?.length);
        if (!hasExplicitPayload) {
          const msg = `new_context refused: empty call (v3 is single-step — pass sections/rewrites directly; nothing was scheduled).\n${preflightBlock(branch)}`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        const u = ctx.getContextUsage();
        const reason: RolloverReason = maintAttempt > 0 ? "fallback" : params.userRequested ? "user" : idleActive ? "host" : "model";
        if (reason === "model" && u?.tokens != null && u.tokens < cfg.minReclaimTokens) {
          const msg = `new_context refused: current context is ~${u.tokens} tokens (minimum ${cfg.minReclaimTokens}); pass userRequested: true only if the user explicitly asked.`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        const submitAssistantId = lastAssistantId(branch);
        const built = buildHandoff({
          window: win,
          reason,
          context: contextSlice(branch),
          branch,
          excludeTypes: cfg.excludeCustomTypes,
          excludeEntryId: submitAssistantId,
          pureCurateCallIds: pureCurateCodemodeIds,
          mixedBusinessCallIds: mixedBusinessCodemodeIds,
          maxHandoffTokens: cfg.maxHandoffTokens,
          maxKeepItemTokens: cfg.maxKeepItemTokens,
          codemodeVarsLine: queryVars(pi),
          keepSections: params.keepSections,
          sections: params.sections,
          keep: params.keep,
          rewrites: params.rewrites,
          replaceUserItems: params.replaceUserItems,
          dropUserItems: params.dropUserItems,
        });
        if (!built.ok) {
          const msg = `new_context refused (nothing was scheduled; resubmit full call):\n- ${built.errors.join("\n- ")}`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        const sourceIds = new Set<string>(built.omittedUserCarryIds);
        for (const it of built.items) {
          sourceIds.add(it.id);
          for (const s of it.sources) sourceIds.add(s);
        }
        scheduled = { window: win, reason, leafId: ctx.sessionManager.getLeafId(), branchLen: branch.length, sections: built.sections, items: built.items, omittedUserCarryIds: built.omittedUserCarryIds, sourceIds, summary: built.summary };
        setBusy();
        const userCarryCount = built.items.filter((it) => it.userCarry).length;
        const omittedNote = built.omittedUserCarryIds.length > 0 ? `, omittedUserCarry=${built.omittedUserCarryIds.length}` : "";
        return {
          content: [{ type: "text", text: `Rollover scheduled for window #${win + 1} (${built.sections.length} sections, ${built.items.length} evidence items [userCarry=${userCarryCount}${omittedNote}], ~${estimateTokens(built.summary)} tokens). End this turn briefly without writing a full user reply — the rollover commits on turn end and wakes you in window #${win + 1} (where this turn's closing reply is dropped, so reply or resume there instead).` }],
          details: { status: "scheduled", window: win + 1 },
        };
      },
    });

    pi.registerTool({
      name: "history",
      label: "History",
      description: "Search, list, or read earlier entries on this branch across windows (newest-first by default); id reads re-attach original images on page 1.",
      parameters: HISTORY_PARAMS,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        for (const cmId of activeCodemodeCalls) curateInvokedInCodemode.add(cmId);
        const res = queryHistory(
          ctx.sessionManager.getBranch(),
          params,
          cfg.excludeCustomTypes,
          cfg.historyReadMaxChars,
          pureCurateCodemodeIds,
          mixedBusinessCodemodeIds,
        );
        return { content: [{ type: "text", text: res.text }, ...res.images], details: { imageCount: res.images.length } };
      },
    });

    pi.registerCommand("context", {
      description: "Show pi-curate v3 window status",
      handler: async (_args, ctx) => {
        const u = ctx.getContextUsage();
        const t = resolveThresholds(physWindow(ctx, u), readCompactionSettings().reserveTokens, cfg);
        ctx.ui.notify(`pi-curate v3 · window #${windowOf(ctx.sessionManager.getBranch())} · usage=${u?.tokens ?? "?"} · reminder@${t.reminder} · fallback@${t.fallback}`, "info");
      },
    });

    pi.on("before_agent_start", (event) => {
      cancelIdle();
      const opts = (event as { systemPromptOptions?: { forceSystemPrompt?: string; sections?: Record<string, string> } }).systemPromptOptions;
      if (opts) {
        if (opts.forceSystemPrompt !== undefined) {
          return opts.forceSystemPrompt.includes(GUIDANCE_TAGGED) ? undefined : { systemPrompt: `${opts.forceSystemPrompt}\n\n${GUIDANCE_TAGGED}` };
        }
        opts.sections = { ...opts.sections, pi_curate: GUIDANCE_BODY };
        return undefined;
      }
      return { systemPrompt: `${event.systemPrompt}\n\n${GUIDANCE_TAGGED}` };
    });

    pi.on("input", () => {
      cancelIdle();
      idleEligible = true;
      idleActive = false;
      if (scheduled?.reason === "host") scheduled = null;
      setBusy();
    });
    pi.on("agent_start", cancelIdle);

    pi.on("turn_end", async (event, ctx) => {
      const committed = commitScheduled(ctx, event, true);
      if (committed) return committed;
      if (isExternal(ctx) || ctx.signal?.aborted || event.outcome === "aborted" || event.entries.some((e) => e.type === "compaction")) {
        resetWindow();
        return undefined;
      }

      const branch = ctx.sessionManager.getBranch();
      const win = windowOf(branch);
      if (scheduled && scheduled.window === win) return undefined;

      const u = ctx.getContextUsage();
      const { reserveTokens, keepRecentTokens } = readCompactionSettings();
      const pw = physWindow(ctx, u);
      const t = resolveThresholds(pw, reserveTokens, cfg);
      if (u?.tokens == null || t.fallback <= 0) return undefined;

      if (u.tokens >= t.fallback && maintExhaustedWin !== win) {
        if (maintAttempt < 2) {
          maintAttempt++;
          setBusy();
          return {
            entries: [
              ...event.entries,
              {
                type: "custom_message",
                customType: CT.maint,
                content: `[pi-curate maintenance #${maintAttempt}/2] Forced rollover limit reached. Call new_context(...) as your ONLY action now.\n${preflightBlock(branch)}`,
                display: true,
                details: { piKind: "protocol", window: win, attempt: maintAttempt },
              },
            ],
            continue: true,
          };
        }
        const wasTidy = idleActive;
        maintExhaustedWin = win;
        maintAttempt = 0;
        idleActive = false;
        const edits = collectContextEdits(branch, event.entries as readonly { type?: string; targetId?: string; replacement?: ContextEditEntry["replacement"] }[]);
        const context = contextSlice(branch, event.entries as readonly { type?: string; targetId?: string; replacement?: ContextEditEntry["replacement"] }[]);
        const start = context[0]?.type === "compaction" ? 1 : 0;
        const last = context[0]?.type === "compaction" && isCurateDetails(context[0].details) ? context[0].details : null;
        const legacyCarry = last !== null && last.carryVersion === undefined;
        // Under mechanical fallback, carry only surviving inherited userCarry items (plus legacy [user] verbatim items) and dropped human user turns.
        const fallbackItems: CuratedItem[] = (last?.items ?? [])
          .map((it) => normalizeInheritedItem(it, legacyCarry))
          .filter((it) => it.userCarry && !it.sources.some((sid) => edits.get(sid) === null));
        const effKeepRecent = pw > 0 ? Math.min(keepRecentTokens, Math.floor(pw * 0.25)) : keepRecentTokens;
        const cut = start < context.length ? findCutPoint(context, start, context.length, effKeepRecent) : null;
        let cutIdx = cut ? cut.firstKeptEntryIndex : -1;
        if (cutIdx <= start || cutIdx >= context.length) { setBusy(); return undefined; }
        cutIdx = rewindCutForAllToolResults(context, start, cutIdx);
        if (cutIdx <= start) { setBusy(); return undefined; }
        const fallbackSeen = new Set(fallbackItems.map((it) => it.id));
        const fbCap = cfg.maxKeepItemTokens > 0 ? cfg.maxKeepItemTokens : 6_000;
        for (let i = start; i < cutIdx; i++) {
          const e = context[i]!;
          if (!isHumanUserEntry(e) || fallbackSeen.has(e.id)) continue;
          fallbackSeen.add(e.id);
          const folded = trimBlankEdgeLines(foldSkillBlocks(entryText(e)));
          const imgs = entryImages(e).length;
          fallbackItems.push({
            id: e.id,
            kind: "verbatim",
            label: "[user]",
            body: truncateTokens(folded, fbCap, "\n… (truncated under mechanical fallback; use history({ id }) for full text)"),
            sources: [e.id],
            window: win,
            ...(imgs > 0 ? { imageCount: imgs } : {}),
            userCarry: true,
          });
        }
        const cutId = context[cutIdx]!.id;
        scheduled = null;
        pendingCommit = true;
        setBusy();
        return { entries: mergeBoundary(event.entries, makeBoundary(win, "fallback", false, last?.sections ?? [], fallbackItems, cutId, wasTidy)), continue: true };
      }

      if (t.reminder > 0 && u.tokens >= t.reminder && remindedWin !== win && !idleActive) {
        remindedWin = win;
        return {
          entries: [
            ...event.entries,
            {
              type: "custom_message",
              customType: CT.reminder,
              content: `[pi-curate] Soft rollover reminder (not forced): finish the current topic, then call new_context(...) in one step.\n${preflightBlock(branch)}`,
              display: true,
              details: { piKind: "protocol", window: win },
            },
          ],
        };
      }
      return undefined;
    });

    pi.on("agent_before_settle", async (event, ctx) => commitScheduled(ctx, event, false));

    pi.on("agent_end", (_event, ctx) => {
      cancelIdle();
      if (!cfg.idleTidyEnabled || !idleEligible || idleActive || maintAttempt > 0 || scheduled || pendingCommit || isExternal(ctx)) return;
      cancelIdleTimer = scheduleIdle(() => {
        cancelIdleTimer = null;
        if (scheduled || pendingCommit || idleActive || maintAttempt > 0 || isExternal(ctx) || !ctx.isIdle()) return;
        const u = ctx.getContextUsage();
        if (!u?.tokens || u.tokens < cfg.idleTidyMinContextTokens || u.tokens - 2_000 < cfg.idleTidyMinReclaimTokens) return;
        idleEligible = false;
        idleActive = true;
        const reqId = ++idleReqId;
        const branch = ctx.sessionManager.getBranch();
        setBusy();
        pi.sendMessage(
          {
            customType: CT.idle,
            content: `[pi-curate] Idle context tidy: no user is waiting. Call new_context(...) in one step, or reply briefly to decline. Do not resume prior work.\n${preflightBlock(branch)}`,
            display: true,
            details: { piKind: "protocol", window: windowOf(branch), reqId },
          },
          { triggerTurn: true },
        );
      }, cfg.idleTidyAfterMinutes * 60_000);
    });

    pi.on("agent_settled", () => resetWindow());
    pi.on("session_compact", () => {
      pendingCommit = false;
      resetWindow();
    });
    pi.on("session_tree", resetSession);
    pi.on("session_start", resetSession);
    pi.on("session_shutdown", resetSession);
    pi.on("context", (event, ctx) => {
      const win = windowOf(ctx.sessionManager.getBranch());
      for (const m of event.messages) {
        if ((m as { role?: string }).role !== "custom") continue;
        const cm = m as { customType?: string; content?: unknown; details?: { window?: number; attempt?: number; reqId?: number } };
        if (cm.customType === CT.maint) {
          if (maintAttempt > 0 && cm.details?.window === win && cm.details?.attempt === maintAttempt) continue;
          cm.content = `[pi-curate] (earlier maintenance request #${cm.details?.attempt ?? "?"} — inactive; no action required)`;
        } else if (cm.customType === CT.idle) {
          if (idleActive && cm.details?.window === win && cm.details?.reqId === idleReqId) continue;
          cm.content = "[pi-curate] (earlier idle context tidy — expired; no action required)";
        } else if (cm.customType === CT.reminder) {
          if (cm.details?.window === win && maintAttempt === 0 && !scheduled) continue;
          cm.content = "[pi-curate] (earlier rollover reminder — expired; no action required)";
        }
      }
      return undefined;
    });
  };
}

export default createPiCurateExtension();
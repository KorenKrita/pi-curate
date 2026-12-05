import { findCutPoint, type ExtensionAPI, type ExtensionContext, type SessionBoundaryDraft, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  buildHandoff, buildUserRoster, CURATE_KIND, estimateTokens, findToolOwner,
  collectContextEdits, fitItemsAndRender, isCodemodeCurateResult, isCurateDetails, isExcludedCustom,
  isHumanUserEntry, loadConfig, makeVerbatimItem, queryHistory, readCompactionSettings,
  resolveThresholds, windowOfBranch, type CurateConfig, type CuratedItem,
  type CurateDetails, type HandoffSection, type RolloverReason,
} from "./handoff.ts";

const CT = {
  reminder: "pi-curate/reminder", maint: "pi-curate/maintenance",
  idle: "pi-curate/idle-tidy", cont: "pi-curate/continue", tidyCont: "pi-curate/tidy-continue",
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

const NEW_CTX_PARAMS = Type.Object({
  keepSections: Type.Optional(Type.Array(Type.String(), { description: "Inherited section names from the prior window to keep verbatim." })),
  sections: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "High-level summary sections (Task, State, Decisions, Next, Refs). Empty string omits a section." })),
  keep: Type.Optional(Type.Array(Type.String(), { description: "Unique 15–35 char verbatim phrases (from this window) or inherited IDs for assistant/tool/machine entries to preserve verbatim. Human user messages are auto-kept and never needed here." })),
  rewrites: Type.Optional(Type.Array(Type.Object({
    id: Type.Optional(Type.String({ description: "Optional explicit ID." })),
    label: Type.String({ description: "Short title (required)." }),
    body: Type.String({ description: "Distilled work/tool summary (required, non-empty). Never removes cited user items and does not snowball." }),
    anchors: Type.Array(Type.String(), { description: "Required backing anchors: copy a unique 15–35 char verbatim phrase from the target reply/tool output, or use an inherited/history ID; avoid bare paths, commit hashes, or repeated terms (>5 matches are refused)." }),
  }, { additionalProperties: false }), { description: "Distill work/tool/assistant evidence and attach [history: id]. Never removes cited user messages and does not snowball." })),
  replaceUserItems: Type.Optional(Type.Array(Type.Object({
    id: Type.Optional(Type.String({ description: "Optional explicit ID." })),
    label: Type.String({ description: "Short title (required)." }),
    body: Type.String({ description: "Self-contained model note replacing the targeted user item(s) in place; carries across windows as kind=rewrite carry=user note=model." }),
    targets: Type.Array(Type.String(), { description: "Required list of carried/human user items to replace (matched by ID -> exact full user text -> unique substring; separate system messages like <day_pulse_tick> are excluded, so short replies like \"1\" or \"3\" match directly without needing an ID; automatically added to sources)." }),
    anchors: Type.Optional(Type.Array(Type.String(), { description: "Optional extra non-replaced context to cite in [history: ...] (e.g. a unique 15–35 char verbatim phrase from the assistant options turn for a short reply like \"3\"; avoid repeated terms >5x)." })),
  }, { additionalProperties: false }), { description: "Replace/condense carried human user items in place with a self-contained snowballed note. Use for oversized/noisy messages, short replies depending on dropped assistant context (e.g. \"3\"), or budget warnings." })),
  dropUserItems: Type.Optional(Type.Array(Type.String(), { description: "Remove obsolete or noisy carried human user items from future rollovers (matched by ID -> exact full user text -> unique substring; skip tiny routine confirmations like \"ok\" on normal rollovers; raw history stays intact)." })),
  userRequested: Type.Optional(Type.Boolean({ description: "Set true only when the user explicitly asked to roll over now." })),
}, { additionalProperties: false });

const HISTORY_PARAMS = Type.Object({
  id: Type.Optional(Type.String()), query: Type.Optional(Type.String()), list: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Number()), offset: Type.Optional(Type.Number()), window: Type.Optional(Type.Number()),
  order: Type.Optional(Type.Union([Type.Literal("newest"), Type.Literal("oldest")])),
});

export type ScheduleIdle = (cb: () => void, ms: number) => () => void;
const defaultSchedule: ScheduleIdle = (cb, ms) => {
  const t = setTimeout(cb, ms);
  t.unref();
  return () => clearTimeout(t);
};

interface CurateState {
  scheduled: {
    window: number; reason: RolloverReason; leafId: string | null; sections: HandoffSection[]; items: CuratedItem[];
    omittedUserIds?: string[]; verifiedEffectsBlock?: string | null; activePagesBlock?: string | null;
  } | null;
  pendingCommit: boolean; maintAttempt: number; maintExhaustedWin: number | null;
  remindedWin: number | null; cancelIdleTimer: (() => void) | null;
  idleEligible: boolean; idleActive: boolean; idleReqId: number; lastBusy: boolean;
}

function contextSlice(branch: readonly SessionEntry[]): SessionEntry[] {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "compaction") {
      const keptId = e.firstKeptEntryId;
      if (keptId && keptId !== e.id) {
        const kIdx = branch.findIndex((x) => x.id === keptId);
        if (kIdx >= 0 && kIdx < i) return [e, ...branch.slice(kIdx, i), ...branch.slice(i + 1)];
      }
      return branch.slice(i);
    }
  }
  return [...branch];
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

function queryEffects(pi: ExtensionAPI, entries: readonly SessionEntry[]): string | null {
  const holder: { entries: readonly SessionEntry[]; value?: string | null } = { entries, value: null };
  (pi.events as { emit?: (ev: string, data: unknown) => void })?.emit?.("pi-codemode:query-effects-sync", holder);
  return typeof holder.value === "string" && holder.value.trim() ? holder.value.trim() : null;
}

function queryPages(pi: ExtensionAPI, entries: readonly SessionEntry[]): string | null {
  const holder: { entries: readonly SessionEntry[]; limit: number; value?: string | null } = { entries, limit: 10, value: null };
  (pi.events as { emit?: (ev: string, data: unknown) => void })?.emit?.("pi-codemode:query-pages-sync", holder);
  return typeof holder.value === "string" && holder.value.trim() ? holder.value.trim() : null;
}

function buildPreflightBlock(branch: readonly SessionEntry[], cfg: CurateConfig): string {
  const roster = buildUserRoster(contextSlice(branch), cfg.maxKeepItemTokens, branch);
  const notes = [`User snowball: ${roster.count} item(s) (~${roster.totalTokens}t / ${cfg.maxHandoffTokens}t budget).`];
  const shown = new Set<string>();
  if (roster.oversized.length > 0) {
    notes.push("Oversized user items (> limit; handle with replaceUserItems or dropUserItems):", ...roster.oversized.slice(0, 5).map((o) => { shown.add(o.id); return `  - [${o.id}] (~${o.tokens}t) ${o.preview}`; }));
  }
  if (cfg.maxHandoffTokens > 0 && roster.totalTokens * 2 >= cfg.maxHandoffTokens) {
    const topExtra = roster.largest.filter((x) => !shown.has(x.id)).slice(0, 5);
    if (topExtra.length > 0) notes.push("Largest carried user items (snowball >= 50% budget; condense/drop if stale):", ...topExtra.map((o) => `  - [${o.id}] (~${o.tokens}t) ${o.preview}`));
  }
  return `${CHEAT_SHEET}\n${notes.join("\n")}`;
}

function resolveCutId(ctx: ExtensionContext, leafId: string | null, excludeTypes: readonly string[]): string | null {
  const ctxEntries = contextSlice(ctx.sessionManager.getBranch());
  const start = ctxEntries[0]?.type === "compaction" ? 1 : 0;
  const from = leafId ? ctxEntries.findIndex((e) => e.id === leafId) : start - 1;
  for (let i = Math.max(start, from + 1); i < ctxEntries.length; i++) {
    const e = ctxEntries[i]!;
    if (e.type === "custom_message") {
      if (!isExcludedCustom(e, excludeTypes)) return e.id;
      continue;
    }
    if (e.type !== "message") continue;
    const m = e.message as { role: string; toolName?: string };
    if (m.role === "user" || m.role === "bashExecution") return e.id;
    if (m.role === "toolResult" && m.toolName !== "new_context" && m.toolName !== "history" && !isCodemodeCurateResult(e)) {
      return findToolOwner(ctxEntries, e)?.id ?? e.id;
    }
  }
  return null;
}

function buildBoundary(
  pi: ExtensionAPI, cfg: CurateConfig, win: number, reason: RolloverReason, curated: boolean,
  sections: HandoffSection[], items: CuratedItem[], firstKeptEntryId: string | null, isTidy: boolean,
  omittedUserIds?: readonly string[], windowEntries?: readonly SessionEntry[],
  frozenBlocks?: { verifiedEffectsBlock?: string | null; activePagesBlock?: string | null },
): SessionBoundaryDraft[] {
  const nextWin = win + 1;
  const verifiedEffectsBlock = frozenBlocks ? (frozenBlocks.verifiedEffectsBlock ?? null) : (windowEntries ? queryEffects(pi, windowEntries) : null);
  const activePagesBlock = frozenBlocks ? (frozenBlocks.activePagesBlock ?? null) : (windowEntries ? queryPages(pi, windowEntries) : null);
  const fitted = fitItemsAndRender({ window: nextWin, previousWindow: win, reason, curated, sections, items, omittedUserIds, codemodeVarsLine: queryVars(pi), verifiedEffectsBlock, activePagesBlock }, cfg.maxHandoffTokens);
  const details: CurateDetails = { kind: CURATE_KIND, version: 1, window: nextWin, reason, curated, sections, items: fitted.items };
  return [
    { type: "compaction", summary: fitted.summary, firstKeptEntryId, details },
    {
      type: "custom_message", customType: isTidy ? CT.tidyCont : CT.cont, display: true,
      content: isTidy
        ? "Idle context tidy complete. Stop here and wait for the user."
        : "Context rollover complete. Resume only unfinished user-requested work from this handoff; if the user's request is already complete or only rollover was requested, stop and wait for the user.",
      details: { piKind: "rollover", window: nextWin },
    },
  ];
}

function mergeBoundary(eventEntries: readonly SessionBoundaryDraft[], boundary: readonly SessionBoundaryDraft[], excludeTypes: readonly string[]): SessionBoundaryDraft[] {
  const pre: SessionBoundaryDraft[] = [], postBiz: SessionBoundaryDraft[] = [];
  for (const e of eventEntries) {
    if (e.type === "custom_message" && !isExcludedCustom(e as unknown as SessionEntry, excludeTypes)) postBiz.push(e);
    else pre.push(e);
  }
  return [...pre, ...boundary, ...postBiz];
}

function makeHelpers(pi: ExtensionAPI, cfg: CurateConfig, st: CurateState) {
  const emit = (ev: string) => (pi.events as { emit?: (e: string, d: unknown) => void })?.emit?.(ev, undefined);
  const setBusy = () => {
    const busy = Boolean(st.scheduled || st.pendingCommit || st.maintAttempt > 0 || st.idleActive);
    if (busy !== st.lastBusy) {
      st.lastBusy = busy;
      emit(busy ? "pi-curate:busy" : "pi-curate:idle");
    }
  };
  const cancelIdle = () => {
    st.cancelIdleTimer?.();
    st.cancelIdleTimer = null;
  };
  const resetWindow = () => {
    st.scheduled = null;
    st.pendingCommit = false;
    st.maintAttempt = 0;
    st.idleActive = false;
    setBusy();
  };
  const resetSession = () => {
    cancelIdle();
    st.remindedWin = null;
    st.maintExhaustedWin = null;
    resetWindow();
  };
  const isExternal = (ctx: ExtensionContext) => Boolean(ctx.model?.id && cfg.externalCompactionModels.includes(ctx.model.id));
  const physWindow = (ctx: ExtensionContext, u: { contextWindow?: number } | null | undefined) =>
    (u?.contextWindow && u.contextWindow > 0 ? u.contextWindow : ctx.model?.contextWindow) ?? 0;

  const commitScheduled = (ctx: ExtensionContext, event: { outcome?: string; entries: readonly SessionBoundaryDraft[] }, onlyFallback: boolean) => {
    if (!st.scheduled || (onlyFallback && st.scheduled.reason !== "fallback")) return undefined;
    const p = st.scheduled;
    const wasTidy = st.idleActive;
    st.scheduled = null;
    st.maintAttempt = 0;
    st.idleActive = false;
    const branch = ctx.sessionManager.getBranch();
    if (isExternal(ctx) || event.entries.some((e) => e.type === "compaction") || windowOfBranch(branch) !== p.window) {
      setBusy();
      return undefined;
    }
    const aborted = Boolean(ctx.signal?.aborted) || event.outcome === "aborted";
    if (onlyFallback ? (aborted || event.outcome !== "completed") : (aborted && p.reason !== "user")) {
      setBusy();
      return undefined;
    }
    st.pendingCommit = true;
    setBusy();
    const boundary = buildBoundary(pi, cfg, p.window, p.reason, true, p.sections, p.items, resolveCutId(ctx, p.leafId, cfg.excludeCustomTypes), wasTidy, p.omittedUserIds, contextSlice(branch), { verifiedEffectsBlock: p.verifiedEffectsBlock, activePagesBlock: p.activePagesBlock });
    return { entries: mergeBoundary(event.entries, boundary, cfg.excludeCustomTypes), continue: true };
  };
  return { setBusy, cancelIdle, resetWindow, resetSession, isExternal, physWindow, commitScheduled };
}

function registerTools(pi: ExtensionAPI, cfg: CurateConfig, st: CurateState, h: ReturnType<typeof makeHelpers>): void {
  const refuse = (msg: string) => ({ content: [{ type: "text" as const, text: msg }], details: { status: "refused", reason: msg } });

  pi.registerTool({
    name: "new_context", label: "New Context", parameters: NEW_CTX_PARAMS,
    description: "Single-step zero-tail rollover into a fresh window (submit directly in one call; no preview/outline). Human user messages auto-keep and snowball across windows (carry=user) unless replaced via replaceUserItems or removed via dropUserItems; assistant replies, tool calls/results, machine callbacks, and non-carry=user inherited items drop by default unless passed in sections/keep/rewrites.",
    async execute(_id, params, _sig, _upd, ctx) {
      if (h.isExternal(ctx)) return refuse(`new_context refused: model "${ctx.model?.id}" is managed by externalCompactionModels.`);
      const branch = ctx.sessionManager.getBranch();
      const win = windowOfBranch(branch);
      if (st.scheduled && st.scheduled.window === win) return refuse(`new_context refused: a rollover for window #${win + 1} is already scheduled; finish this turn to commit it.`);
      const hasPayload = Boolean(params.keepSections?.length || (params.sections && Object.keys(params.sections).length) || params.keep?.length || params.rewrites?.length || params.replaceUserItems?.length || params.dropUserItems?.length);
      if (!hasPayload) return refuse(`new_context refused: empty call (v3 is single-step — pass sections/rewrites directly; nothing was scheduled).\n${buildPreflightBlock(branch, cfg)}`);
      const u = ctx.getContextUsage();
      const reason: RolloverReason = st.maintAttempt > 0 ? "fallback" : params.userRequested ? "user" : st.idleActive ? "host" : "model";
      if (reason === "model" && u?.tokens != null && u.tokens < cfg.minReclaimTokens) {
        return refuse(`new_context refused: current context is ~${u.tokens} tokens (minimum ${cfg.minReclaimTokens}); pass userRequested: true only if the user explicitly asked.`);
      }
      const ctxSlice = contextSlice(branch);
      const verifiedEffectsBlock = queryEffects(pi, ctxSlice);
      const activePagesBlock = queryPages(pi, ctxSlice);
      const built = buildHandoff({
        window: win, reason, context: ctxSlice, branch, excludeTypes: cfg.excludeCustomTypes,
        excludeEntryId: lastAssistantId(branch), maxHandoffTokens: cfg.maxHandoffTokens, maxKeepItemTokens: cfg.maxKeepItemTokens,
        codemodeVarsLine: queryVars(pi), verifiedEffectsBlock, activePagesBlock, keepSections: params.keepSections, sections: params.sections,
        keep: params.keep, rewrites: params.rewrites, replaceUserItems: params.replaceUserItems, dropUserItems: params.dropUserItems,
      });
      if (!built.ok) return refuse(`new_context refused (nothing was scheduled; resubmit full call):\n- ${built.errors.join("\n- ")}`);
      st.scheduled = { window: win, reason, leafId: ctx.sessionManager.getLeafId(), sections: built.sections, items: built.items, omittedUserIds: built.omittedUserIds, verifiedEffectsBlock, activePagesBlock };
      h.setBusy();
      const userCarryCount = built.items.filter((it) => it.userCarry).length;
      return {
        content: [{ type: "text", text: `Rollover scheduled for window #${win + 1} (${built.sections.length} sections, ${built.items.length} evidence items [userCarry=${userCarryCount}], ~${estimateTokens(built.summary)} tokens). End this turn briefly without writing a full user reply — the rollover commits on turn end and wakes you in window #${win + 1} (where this turn's closing reply is dropped, so reply or resume there instead).` }],
        details: { status: "scheduled", window: win + 1 },
      };
    },
  });

  pi.registerTool({
    name: "history", label: "History", parameters: HISTORY_PARAMS,
    description: "Search, list, or read earlier entries on this branch across windows (newest-first by default); id reads re-attach original images on page 1.",
    async execute(_id, params, _sig, _upd, ctx) {
      const res = queryHistory(ctx.sessionManager.getBranch(), params, cfg.excludeCustomTypes, cfg.historyReadMaxChars);
      return { content: [{ type: "text", text: res.text }, ...res.images], details: { imageCount: res.images.length } };
    },
  });

  pi.registerCommand("context", {
    description: "Show pi-curate v3 window status",
    handler: async (_args, ctx) => {
      const u = ctx.getContextUsage();
      const t = resolveThresholds(h.physWindow(ctx, u), readCompactionSettings().reserveTokens, cfg);
      ctx.ui.notify(`pi-curate v3 · window #${windowOfBranch(ctx.sessionManager.getBranch())} · usage=${u?.tokens ?? "?"} · reminder@${t.reminder} · fallback@${t.fallback}`, "info");
    },
  });
}

function handleTurnEnd(
  pi: ExtensionAPI, cfg: CurateConfig, st: CurateState, h: ReturnType<typeof makeHelpers>,
  event: { outcome?: string; entries: readonly SessionBoundaryDraft[] }, ctx: ExtensionContext,
) {
  const committed = h.commitScheduled(ctx, event, true);
  if (committed) return committed;
  if (h.isExternal(ctx) || ctx.signal?.aborted || event.outcome === "aborted" || event.entries.some((e) => e.type === "compaction")) {
    h.resetWindow();
    return undefined;
  }
  const branch = ctx.sessionManager.getBranch();
  const win = windowOfBranch(branch);
  if (st.scheduled && st.scheduled.window === win) return undefined;
  const u = ctx.getContextUsage();
  const { reserveTokens, keepRecentTokens } = readCompactionSettings();
  const t = resolveThresholds(h.physWindow(ctx, u), reserveTokens, cfg);
  if (u?.tokens == null || t.fallback <= 0) return undefined;

  if (u.tokens >= t.fallback && st.maintExhaustedWin !== win) {
    if (st.maintAttempt < 2) {
      st.maintAttempt++;
      h.setBusy();
      return {
        entries: [...event.entries, { type: "custom_message" as const, customType: CT.maint, content: `[pi-curate maintenance #${st.maintAttempt}/2] Forced rollover limit reached. Call new_context(...) as your ONLY action now.\n${buildPreflightBlock(branch, cfg)}`, display: true, details: { piKind: "protocol", window: win, attempt: st.maintAttempt } }],
        continue: true,
      };
    }
    const wasTidy = st.idleActive;
    st.maintExhaustedWin = win;
    st.maintAttempt = 0;
    st.idleActive = false;
    const context = contextSlice(branch);
    const start = context[0]?.type === "compaction" ? 1 : 0;
    const last = context[0]?.type === "compaction" && isCurateDetails(context[0].details) ? context[0].details : null;
    const cut = start < context.length ? findCutPoint(context, start, context.length, keepRecentTokens) : null;
    const cutIdx = cut ? cut.firstKeptEntryIndex : -1;
    if (cutIdx <= start || cutIdx >= context.length) {
      h.setBusy();
      return undefined;
    }
    const edits = collectContextEdits(branch);
    const fallbackItems: CuratedItem[] = (last?.items ?? []).filter((it) => it.userCarry && !it.sources.some((sid) => edits.get(sid) === null));
    const seen = new Set(fallbackItems.map((it) => it.id));
    const fbCap = cfg.maxKeepItemTokens > 0 ? cfg.maxKeepItemTokens : 6_000;
    for (let i = start; i < cutIdx; i++) {
      const e = context[i]!;
      if (edits.get(e.id) !== null && isHumanUserEntry(e) && !seen.has(e.id)) {
        seen.add(e.id);
        fallbackItems.push(makeVerbatimItem(e, win, fbCap, "\n… (truncated under mechanical fallback; use history({ id }) for full text)"));
      }
    }
    st.scheduled = null;
    st.pendingCommit = true;
    h.setBusy();
    const boundary = buildBoundary(pi, cfg, win, "fallback", false, last?.sections ?? [], fallbackItems, context[cutIdx]!.id, wasTidy, undefined, context.slice(0, cutIdx));
    return { entries: mergeBoundary(event.entries, boundary, cfg.excludeCustomTypes), continue: true };
  }

  if (t.reminder > 0 && u.tokens >= t.reminder && st.remindedWin !== win && !st.idleActive) {
    st.remindedWin = win;
    return {
      entries: [...event.entries, { type: "custom_message" as const, customType: CT.reminder, content: `[pi-curate] Soft rollover reminder (not forced): finish the current topic, then call new_context(...) in one step.\n${buildPreflightBlock(branch, cfg)}`, display: true, details: { piKind: "protocol", window: win } }],
    };
  }
  return undefined;
}

function registerLifecycle(pi: ExtensionAPI, cfg: CurateConfig, st: CurateState, h: ReturnType<typeof makeHelpers>, scheduleIdle: ScheduleIdle): void {
  pi.on("before_agent_start", (event) => {
    h.cancelIdle();
    const opts = (event as { systemPromptOptions?: { forceSystemPrompt?: string; sections?: Record<string, string> } }).systemPromptOptions;
    if (!opts) return { systemPrompt: `${event.systemPrompt}\n\n${GUIDANCE_TAGGED}` };
    if (opts.forceSystemPrompt !== undefined) return opts.forceSystemPrompt.includes(GUIDANCE_TAGGED) ? undefined : { systemPrompt: `${opts.forceSystemPrompt}\n\n${GUIDANCE_TAGGED}` };
    opts.sections = { ...opts.sections, pi_curate: GUIDANCE_BODY };
    return undefined;
  });
  pi.on("input", () => {
    h.cancelIdle();
    st.idleEligible = true;
    st.idleActive = false;
    if (st.scheduled?.reason === "host") st.scheduled = null;
    h.setBusy();
  });
  pi.on("agent_start", h.cancelIdle);
  pi.on("turn_end", async (event, ctx) => handleTurnEnd(pi, cfg, st, h, event, ctx));
  pi.on("agent_before_settle", async (event, ctx) => h.commitScheduled(ctx, event, false));
  pi.on("agent_end", (_event, ctx) => {
    h.cancelIdle();
    if (!cfg.idleTidyEnabled || !st.idleEligible || st.idleActive || st.maintAttempt > 0 || st.scheduled || st.pendingCommit || h.isExternal(ctx)) return;
    st.cancelIdleTimer = scheduleIdle(() => {
      st.cancelIdleTimer = null;
      if (st.scheduled || st.pendingCommit || st.idleActive || st.maintAttempt > 0 || h.isExternal(ctx) || !ctx.isIdle()) return;
      const u = ctx.getContextUsage();
      if (!u?.tokens || u.tokens < cfg.idleTidyMinContextTokens || u.tokens - 2_000 < cfg.idleTidyMinReclaimTokens) return;
      st.idleEligible = false;
      st.idleActive = true;
      const reqId = ++st.idleReqId;
      const branch = ctx.sessionManager.getBranch();
      h.setBusy();
      pi.sendMessage({ customType: CT.idle, content: `[pi-curate] Idle context tidy: no user is waiting. Call new_context(...) in one step, or reply briefly to decline. Do not resume prior work.\n${buildPreflightBlock(branch, cfg)}`, display: true, details: { piKind: "protocol", window: windowOfBranch(branch), reqId } }, { triggerTurn: true });
    }, cfg.idleTidyAfterMinutes * 60_000);
  });
  pi.on("agent_settled", h.resetWindow);
  pi.on("session_compact", () => {
    st.pendingCommit = false;
    h.resetWindow();
  });
  pi.on("session_tree", h.resetSession);
  pi.on("session_start", h.resetSession);
  pi.on("session_shutdown", h.resetSession);
  pi.on("context", (event, ctx) => {
    const win = windowOfBranch(ctx.sessionManager.getBranch());
    for (const m of event.messages) {
      if ((m as { role?: string }).role !== "custom") continue;
      const cm = m as { customType?: string; content?: unknown; details?: { window?: number; attempt?: number; reqId?: number } };
      if (cm.customType === CT.maint && !(st.maintAttempt > 0 && cm.details?.window === win && cm.details?.attempt === st.maintAttempt)) cm.content = `[pi-curate] (earlier maintenance request #${cm.details?.attempt ?? "?"} — inactive; no action required)`;
      else if (cm.customType === CT.idle && !(st.idleActive && cm.details?.window === win && cm.details?.reqId === st.idleReqId)) cm.content = "[pi-curate] (earlier idle context tidy — expired; no action required)";
      else if (cm.customType === CT.reminder && !(cm.details?.window === win && st.maintAttempt === 0 && !st.scheduled)) cm.content = "[pi-curate] (earlier rollover reminder — expired; no action required)";
    }
    return undefined;
  });
}

export function createPiCurateExtension(opts?: { config?: Partial<CurateConfig>; scheduleIdle?: ScheduleIdle }) {
  return function piCurateV3(pi: ExtensionAPI): void {
    const cfg: CurateConfig = { ...loadConfig(), ...opts?.config };
    if (!cfg.enabled) return;
    const st: CurateState = {
      scheduled: null, pendingCommit: false, maintAttempt: 0, maintExhaustedWin: null,
      remindedWin: null, cancelIdleTimer: null, idleEligible: false, idleActive: false, idleReqId: 0, lastBusy: false,
    };
    const h = makeHelpers(pi, cfg, st);
    registerTools(pi, cfg, st, h);
    registerLifecycle(pi, cfg, st, h, opts?.scheduleIdle ?? defaultSchedule);

    // Zero-side-effect dry-run planner for codemode `curate.plan(args)`
    let lastCtx: ExtensionContext | null = null;
    const captureCtx = (_e: unknown, ctx: ExtensionContext) => { lastCtx = ctx; };
    pi.on("before_agent_start", captureCtx);
    pi.on("turn_end", captureCtx);
    pi.on("session_start", captureCtx);
    pi.on("session_tree", captureCtx);
    pi.events?.on?.("pi-curate:plan-sync", (payload: unknown) => {
      if (!payload || typeof payload !== "object") return;
      const p = payload as { args?: Record<string, unknown>; branch?: readonly SessionEntry[]; value?: unknown };
      const branch = p.branch ?? lastCtx?.sessionManager.getBranch() ?? [];
      const win = windowOfBranch(branch);
      const a = (p.args && typeof p.args === "object" ? p.args : {}) as Record<string, unknown>;
      const fail = (err: string) => { p.value = { ok: false, window: win, nextWindow: win + 1, budget: cfg.maxHandoffTokens, errors: [err] }; };
      if (lastCtx && h.isExternal(lastCtx)) { fail(`model "${lastCtx.model?.id}" is managed by externalCompactionModels.`); return; }
      if (st.scheduled && st.scheduled.window === win) { fail(`a rollover for window #${win + 1} is already scheduled; finish this turn to commit it.`); return; }
      const hasPayload = Boolean(
        (Array.isArray(a.keepSections) && a.keepSections.length) ||
        (a.sections && typeof a.sections === "object" && Object.keys(a.sections).length) ||
        (Array.isArray(a.keep) && a.keep.length) ||
        (Array.isArray(a.rewrites) && a.rewrites.length) ||
        (Array.isArray(a.replaceUserItems) && a.replaceUserItems.length) ||
        (Array.isArray(a.dropUserItems) && a.dropUserItems.length),
      );
      if (!hasPayload) { fail("empty call (v3 is single-step — pass sections/rewrites directly)"); return; }
      const reason: RolloverReason = st.maintAttempt > 0 ? "fallback" : a.userRequested ? "user" : st.idleActive ? "host" : "model";
      const u = lastCtx?.getContextUsage();
      if (reason === "model" && u?.tokens != null && u.tokens < cfg.minReclaimTokens) {
        fail(`current context is ~${u.tokens} tokens (minimum ${cfg.minReclaimTokens}); pass userRequested: true only if the user explicitly asked.`);
        return;
      }
      const ctxSlice = contextSlice(branch);
      const built = buildHandoff({
        window: win, reason, context: ctxSlice, branch, excludeTypes: cfg.excludeCustomTypes,
        excludeEntryId: lastAssistantId(branch), maxHandoffTokens: cfg.maxHandoffTokens, maxKeepItemTokens: cfg.maxKeepItemTokens,
        codemodeVarsLine: queryVars(pi), verifiedEffectsBlock: queryEffects(pi, ctxSlice), activePagesBlock: queryPages(pi, ctxSlice),
        keepSections: Array.isArray(a.keepSections) ? (a.keepSections as string[]) : undefined,
        sections: a.sections && typeof a.sections === "object" ? (a.sections as Record<string, string>) : undefined,
        keep: Array.isArray(a.keep) ? (a.keep as string[]) : undefined,
        rewrites: Array.isArray(a.rewrites) ? (a.rewrites as never) : undefined,
        replaceUserItems: Array.isArray(a.replaceUserItems) ? (a.replaceUserItems as never) : undefined,
        dropUserItems: Array.isArray(a.dropUserItems) ? (a.dropUserItems as string[]) : undefined,
      });
      p.value = built.ok
        ? {
            ok: true, window: win, nextWindow: win + 1, budget: cfg.maxHandoffTokens,
            tokens: estimateTokens(built.summary),
            sectionsCount: built.sections.length,
            itemsCount: built.items.length,
            userCarryCount: built.items.filter((it) => it.userCarry).length,
            omittedUserIds: built.omittedUserIds,
            resolvedItems: built.items.map((it) => ({ id: it.id, kind: it.kind, window: it.window, sources: it.sources, ...(it.userCarry ? { userCarry: true } : {}) })),
          }
        : { ok: false, window: win, nextWindow: win + 1, budget: cfg.maxHandoffTokens, errors: built.errors };
    });
  };
}

export default createPiCurateExtension();
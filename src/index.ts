import { findCutPoint, type ContextEditEntry, type ExtensionAPI, type ExtensionContext, type SessionBoundaryDraft, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  applyContextEdits, buildHandoff, collectContextEdits, CURATE_KIND, estimateTokens, findToolOwner, fitAndRender,
  isCodemodeCurateResult, isCurateDetails, isExcludedCustom, loadConfig, queryHistory, readCompactionSettings,
  resolveThresholds, windowOfBranch, type CurateConfig, type CuratedItem, type CurateDetails, type HandoffSection,
  type RolloverReason,
} from "./handoff.ts";

const CT = {
  reminder: "pi-curate/reminder",
  maint: "pi-curate/maintenance",
  idle: "pi-curate/idle-tidy",
  cont: "pi-curate/continue",
  tidyCont: "pi-curate/tidy-continue",
} as const;

const GUIDANCE_BODY = `## Context rollover and history
- \`new_context({ keepSections?, sections?, keep?, rewrites?, userRequested? })\`: single-step zero-tail rollover (no preview/outline). Everything not explicitly passed in \`keepSections\`/\`sections\`/\`keep\`/\`rewrites\` (including inherited items/sections) is dropped from the fresh window and remains retrievable only via \`history()\`.
- Put general overview notes in \`sections\` (no direct history ID). Put distilled artifacts/logs/images that the next window may need to inspect verbatim via \`[history: id]\` in \`rewrites\` (\`{ id?, label, body, anchors }\`, anchors required). Use \`keep\` for short verbatim entries (inherited IDs or exact 10–35 char quotes from this window).
- \`history({ id, offset? } | { query, window?, order? } | { list: true, window?, order? })\`: inspect earlier entries across windows (newest-first by default); \`history({ id })\` re-attaches original images on page 1. During idle tidy, never resume prior work.`;
const GUIDANCE_TAGGED = `<pi_curate>\n${GUIDANCE_BODY}\n</pi_curate>`;

const NEW_CTX_PARAMS = Type.Object({
  keepSections: Type.Optional(Type.Array(Type.String())),
  sections: Type.Optional(Type.Record(Type.String(), Type.String())),
  keep: Type.Optional(Type.Array(Type.String())),
  rewrites: Type.Optional(Type.Array(Type.Object({ id: Type.Optional(Type.String()), label: Type.String(), body: Type.String(), anchors: Type.Array(Type.String()) }))),
  userRequested: Type.Optional(Type.Boolean()),
});

const HISTORY_PARAMS = Type.Object({
  id: Type.Optional(Type.String()),
  query: Type.Optional(Type.String()),
  list: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Number()),
  offset: Type.Optional(Type.Number()),
  window: Type.Optional(Type.Number()),
  order: Type.Optional(Type.Union([Type.Literal("newest"), Type.Literal("oldest")])),
});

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

    // Live tracking of outer codemode calls that invoked new_context/history so we never guess by regex (A3/A5)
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

    const makeBoundary = (win: number, reason: RolloverReason, curated: boolean, sections: HandoffSection[], items: CuratedItem[], firstKeptEntryId: string | null, isTidy: boolean): SessionBoundaryDraft[] => {
      const nextWin = win + 1;
      let persistedSections = sections;
      if (!curated) {
        const hasNext = sections.some((s) => s.name.toLowerCase() === "next");
        // Drop any stale Prior Next when renaming a newer Next so details never has duplicate section names (A12)
        persistedSections = sections
          .filter((s) => !(hasNext && s.name.toLowerCase() === "prior next"))
          .map((s) => (s.name.toLowerCase() === "next" ? { ...s, name: "Prior Next" } : s));
      }
      const summary = fitAndRender({ window: nextWin, previousWindow: win, reason, curated, sections: persistedSections, items, codemodeVarsLine: queryVars(pi) }, cfg.maxHandoffTokens);
      const details: CurateDetails = { kind: CURATE_KIND, version: 1, window: nextWin, reason, curated, sections: persistedSections, items };
      return [
        { type: "compaction", summary, firstKeptEntryId, details },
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
      // Decline commit if any context_edit persisted since scheduling (e.g. during turn_end) or in the same batch mutated/hid a source (INC1).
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
      return { entries: mergeBoundary(event.entries, makeBoundary(p.window, p.reason, true, p.sections, p.items, resolveCutId(ctx, p.leafId, event.entries), wasTidy)), continue: true };
    };

    pi.registerTool({
      name: "new_context",
      label: "New Context",
      description: "Single-step structured context rollover. Pass keepSections/sections and verbatim-anchor keep/rewrites to schedule a zero-tail fresh window.",
      parameters: NEW_CTX_PARAMS,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        for (const cmId of activeCodemodeCalls) curateInvokedInCodemode.add(cmId);
        if (isExternal(ctx)) {
          const msg = `new_context refused: model "${ctx.model?.id}" is managed by externalCompactionModels.`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        const branch = ctx.sessionManager.getBranch();
        const win = windowOf(branch);
        if (scheduled && scheduled.window === win) {
          const msg = `new_context refused: a rollover for window #${win + 1} is already scheduled; finish this turn to commit it.`;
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
        });
        if (!built.ok) {
          const msg = `new_context refused:\n- ${built.errors.join("\n- ")}`;
          return { content: [{ type: "text", text: msg }], details: { status: "refused", reason: msg } };
        }
        const sourceIds = new Set<string>();
        for (const it of built.items) for (const s of it.sources) sourceIds.add(s);
        scheduled = { window: win, reason, leafId: ctx.sessionManager.getLeafId(), branchLen: branch.length, sections: built.sections, items: built.items, sourceIds, summary: built.summary };
        setBusy();
        return {
          content: [{ type: "text", text: `Rollover scheduled for window #${win + 1} (${built.sections.length} sections, ${built.items.length} evidence items, ~${estimateTokens(built.summary)} tokens).` }],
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
        // SDK wraps each section key in <key>...</key>, so pass untagged body to avoid nested <pi_curate> tags (B1).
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
      // Never start maintenance or emit reminders when a valid rollover for this window is already scheduled.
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
            entries: [...event.entries, { type: "custom_message", customType: CT.maint, content: `[pi-curate maintenance #${maintAttempt}/2] Forced rollover limit reached. Call new_context({ keepSections?, sections?, keep?, rewrites? }) as your ONLY action now.`, display: true, details: { piKind: "protocol", window: win, attempt: maintAttempt } }],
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
        const survivingItems = (last?.items ?? []).filter((it) => !it.sources.some((sid) => edits.get(sid) === null));
        const effKeepRecent = pw > 0 ? Math.min(keepRecentTokens, Math.floor(pw * 0.25)) : keepRecentTokens;
        const cut = start < context.length ? findCutPoint(context, start, context.length, effKeepRecent) : null;
        let cutIdx = cut ? cut.firstKeptEntryIndex : -1;
        if (cutIdx <= start || cutIdx >= context.length) { setBusy(); return undefined; }
        cutIdx = rewindCutForAllToolResults(context, start, cutIdx);
        if (cutIdx <= start) { setBusy(); return undefined; }
        const cutId = context[cutIdx]!.id;
        scheduled = null;
        pendingCommit = true;
        setBusy();
        return { entries: mergeBoundary(event.entries, makeBoundary(win, "fallback", false, last?.sections ?? [], survivingItems, cutId, wasTidy)), continue: true };
      }

      if (t.reminder > 0 && u.tokens >= t.reminder && remindedWin !== win && !idleActive) {
        remindedWin = win;
        return {
          entries: [...event.entries, { type: "custom_message", customType: CT.reminder, content: "[pi-curate] Soft rollover reminder (not forced): finish the current topic, then call new_context({ keepSections?, sections?, keep?, rewrites? }) in one step. Use history({ list: true }) only if needed.", display: true, details: { piKind: "protocol", window: win } }],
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
        setBusy();
        pi.sendMessage({ customType: CT.idle, content: "[pi-curate] Idle context tidy: no user is waiting. Call new_context({ keepSections?, sections?, keep?, rewrites? }) in one step, or reply briefly to decline. Do not resume prior work.", display: true, details: { piKind: "protocol", window: windowOf(ctx.sessionManager.getBranch()), reqId } }, { triggerTurn: true });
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
import type { ContextEditEntry, ExtensionAPI, ExtensionContext, SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  buildHandoff, CURATE_KIND, estimateTokens, findToolOwner, fitAndRender, isCodemodeCurateResult,
  isCurateDetails, isExcludedCustom, loadConfig, queryHistory, readCompactionSettings, resolveThresholds,
  type CurateConfig, type CuratedItem, type CurateDetails, type HandoffSection, type RolloverReason,
} from "./handoff.ts";

const CT = {
  reminder: "pi-curate/reminder",
  maint: "pi-curate/maintenance",
  idle: "pi-curate/idle-tidy",
  cont: "pi-curate/continue",
  tidyCont: "pi-curate/tidy-continue",
} as const;

const GUIDANCE = `<pi_curate>
## Context rollover and history
- \`new_context({ keepSections?, sections?, keep?, rewrites?, userRequested? })\`: single-step rollover (no preview/outline). Pass summary sections (\`Task\`, \`State\`, \`Decisions\`, \`Next\`, \`Refs\` or custom), \`keep\` (inherited IDs or exact 10–35 char quotes from this window), and \`rewrites\` (\`{ id?, label, body, anchors? }\`). Normal rollover commits zero tail.
- \`history({ id } | { query } | { list: true })\`: inspect earlier entries across windows; \`history({ id })\` re-attaches original images.
- Keep only inherited evidence that still constrains current work or needs later verification; omit or merge superseded summaries. During idle tidy, never resume prior work.
</pi_curate>`;

const NEW_CTX_PARAMS = Type.Object({
  keepSections: Type.Optional(Type.Array(Type.String())),
  sections: Type.Optional(Type.Record(Type.String(), Type.String())),
  keep: Type.Optional(Type.Array(Type.String())),
  rewrites: Type.Optional(Type.Array(Type.Object({ id: Type.Optional(Type.String()), label: Type.String(), body: Type.String(), anchors: Type.Optional(Type.Array(Type.String())) }))),
  userRequested: Type.Optional(Type.Boolean()),
});

const HISTORY_PARAMS = Type.Object({
  id: Type.Optional(Type.String()),
  query: Type.Optional(Type.String()),
  list: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Number()),
  offset: Type.Optional(Type.Number()),
});

export type ScheduleIdle = (cb: () => void, ms: number) => () => void;
const defaultSchedule: ScheduleIdle = (cb, ms) => {
  const t = setTimeout(cb, ms);
  t.unref();
  return () => clearTimeout(t);
};

function windowOf(branch: readonly SessionEntry[]): number {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "compaction") return isCurateDetails(e.details) ? e.details.window : 2;
  }
  return 1;
}

/** Reconstruct the SDK-visible current window: compaction + kept tail + post-compaction entries, with context_edits applied (A4). */
function contextSlice(branch: readonly SessionEntry[]): SessionEntry[] {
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
  const edits = new Map<string, ContextEditEntry["replacement"]>();
  for (const e of branch) if (e.type === "context_edit") edits.set(e.targetId, e.replacement);
  if (edits.size === 0) return raw;
  const out: SessionEntry[] = [];
  for (const e of raw) {
    if (!edits.has(e.id)) { out.push(e); continue; }
    const rep = edits.get(e.id);
    if (rep === null) continue;
    if (e.type === "message") out.push({ ...e, message: { ...e.message, content: rep!.content } } as SessionEntry);
    else if (e.type === "custom_message") out.push({ ...e, content: rep!.content } as SessionEntry);
    else out.push(e);
  }
  return out;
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

    let scheduled: { window: number; reason: RolloverReason; leafId: string | null; sections: HandoffSection[]; items: CuratedItem[]; summary: string } | null = null;
    let pendingCommit = false;
    let maintAttempt = 0;
    let maintExhaustedWin: number | null = null;
    let remindedWin: number | null = null;
    let cancelIdleTimer: (() => void) | null = null;
    let idleEligible = false;
    let idleActive = false;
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

    const resolveCutId = (ctx: ExtensionContext, leafId: string | null): string | null => {
      const ctxEntries = contextSlice(ctx.sessionManager.getBranch());
      const from = leafId ? ctxEntries.findIndex((e) => e.id === leafId) : -1;
      for (let i = from + 1; i < ctxEntries.length; i++) {
        const e = ctxEntries[i]!;
        if (e.type === "custom_message") {
          if (!isExcludedCustom(e, cfg.excludeCustomTypes)) return e.id;
          continue;
        }
        if (e.type !== "message") continue;
        const m = e.message as { role: string; toolName?: string };
        if (m.role === "user") return e.id;
        if (
          m.role === "toolResult" &&
          m.toolName !== "new_context" &&
          m.toolName !== "history" &&
          !isCodemodeCurateResult(ctxEntries, e, pureCurateCodemodeIds, mixedBusinessCodemodeIds)
        ) {
          return findToolOwner(ctxEntries, e)?.id ?? e.id;
        }
      }
      return null;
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
          content: isTidy ? "Idle context tidy complete. Stop here and wait for the user." : "Context rollover complete. Continue seamlessly in the fresh window.",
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
      if (isExternal(ctx) || event.entries.some((e) => e.type === "compaction") || windowOf(ctx.sessionManager.getBranch()) !== p.window) { setBusy(); return undefined; }
      const aborted = Boolean(ctx.signal?.aborted) || event.outcome === "aborted";
      if (onlyFallback ? (aborted || event.outcome !== "completed") : (aborted && p.reason !== "user")) { setBusy(); return undefined; }
      pendingCommit = true;
      setBusy();
      return { entries: mergeBoundary(event.entries, makeBoundary(p.window, p.reason, true, p.sections, p.items, resolveCutId(ctx, p.leafId), wasTidy)), continue: true };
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
        scheduled = { window: win, reason, leafId: ctx.sessionManager.getLeafId(), sections: built.sections, items: built.items, summary: built.summary };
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
      description: "Search, list, or read earlier entries on this branch across windows; id reads re-attach original images.",
      parameters: HISTORY_PARAMS,
      async execute(_id, params, _signal, _onUpdate, ctx) {
        for (const cmId of activeCodemodeCalls) curateInvokedInCodemode.add(cmId);
        const res = queryHistory(ctx.sessionManager.getBranch(), params, cfg.excludeCustomTypes, cfg.historyReadMaxChars);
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

    pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${GUIDANCE}` }));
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
        maintAttempt = 0;
        const context = contextSlice(branch);
        const last = context[0]?.type === "compaction" && isCurateDetails(context[0].details) ? context[0].details : null;
        const effKeepRecent = pw > 0 ? Math.min(keepRecentTokens, Math.floor(pw * 0.25)) : keepRecentTokens;
        let acc = 0;
        let cutIdx = -1;
        for (let i = context.length - 1; i >= 1; i--) {
          acc += estimateTokens(JSON.stringify(context[i]));
          if (acc >= effKeepRecent) { cutIdx = i; break; }
        }
        if (cutIdx < 1) { setBusy(); return undefined; }
        // Rewind cutIdx past any assistant owner of toolResults in the kept tail (even across intervening custom entries, B9).
        for (let i = cutIdx; i < context.length; i++) {
          const owner = findToolOwner(context, context[i]!);
          if (owner) {
            const oi = context.indexOf(owner);
            if (oi >= 1 && oi < cutIdx) cutIdx = oi;
          }
        }
        const cutId = context[cutIdx]!.id;
        scheduled = null;
        maintExhaustedWin = win;
        pendingCommit = true;
        setBusy();
        return { entries: mergeBoundary(event.entries, makeBoundary(win, "fallback", false, last?.sections ?? [], last?.items ?? [], cutId, false)), continue: true };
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
        setBusy();
        pi.sendMessage({ customType: CT.idle, content: "[pi-curate] Idle context tidy: no user is waiting. Call new_context({ keepSections?, sections?, keep?, rewrites? }) in one step, or reply briefly to decline. Do not resume prior work.", display: true, details: { piKind: "protocol" } }, { triggerTurn: true });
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
    pi.on("context", (event) => ({
      messages: event.messages.filter((m) => {
        const ct = (m as { customType?: string }).customType;
        return !(ct === CT.reminder || ct === CT.idle || ct === CT.maint) || m === event.messages[event.messages.length - 1];
      }),
    }));
  };
}

export default createPiCurateExtension();
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { computeSameModelCalibration } from "../src/gate.ts";
import { indexBranch, listHistory, readHistory, searchHistory } from "../src/history.ts";
import { IdleTidy } from "../src/idle-tidy.ts";
import { createPiCurateExtension } from "../src/index.ts";
import { resolveThresholds } from "../src/maintenance.ts";
import { buildOutlineDraft, renderOutlinePage, validateAndMaterialize } from "../src/outline.ts";

const tmpRoot = mkdtempSync(join(tmpdir(), "pi-curate-e4ed-"));
const savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
let seq = 0;

afterAll(() => {
  if (savedAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = savedAgentDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function record(seen: TranscriptContext[], step: FauxResponseStep): FauxResponseStep {
  return (ctx, ...rest) => {
    seen.push(structuredClone(ctx));
    return typeof step === "function" ? step(ctx, ...rest) : step;
  };
}

function parseDraftId(text: string): string {
  const m = /draftId=(d-[0-9a-f]+)/.exec(text);
  if (!m) throw new Error(`Missing draftId in:\n${text}`);
  return m[1]!;
}

async function createHost(opts: {
  responses: (seen: TranscriptContext[]) => FauxResponseStep[];
  curateConfig?: Record<string, unknown>;
  beforeExtensions?: ExtensionFactory[];
  extraExtensions?: ExtensionFactory[];
  onToolEnd?: (toolName: string, session: any) => void;
}) {
  const agentDir = join(tmpRoot, `e4ed-${++seq}`);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { reserveTokens: 1_000, keepRecentTokens: 400 } }),
  );
  process.env["PI_CODING_AGENT_DIR"] = agentDir;

  const busyEvents: string[] = [];
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 200_000 }] });
  const seen: TranscriptContext[] = [];
  faux.setResponses(opts.responses(seen));

  let sessionRef: any = null;
  const resourceLoader = new DefaultResourceLoader({
    cwd: tmpRoot,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      ...(opts.beforeExtensions ?? []),
      createPiCurateExtension({ minReclaimTokens: 200, ...opts.curateConfig }),
      (pi) => {
        pi.events.on("pi-curate:busy", () => busyEvents.push("busy"));
        pi.events.on("pi-curate:idle", () => busyEvents.push("idle"));
        if (opts.onToolEnd) {
          pi.on("tool_execution_end", (event) => opts.onToolEnd!(event.toolName, sessionRef));
        }
        pi.registerTool({
          name: "dump",
          label: "Dump",
          description: "Emit text",
          parameters: Type.Object({ size: Type.Optional(Type.Number()) }),
          async execute(_id, params) {
            return { content: [{ type: "text", text: "payload_word ".repeat(params.size ?? 700) }], details: {} };
          },
        });
        pi.registerTool({
          name: "codemode",
          label: "Codemode",
          description: "Mock codemode wrapper",
          parameters: Type.Object({ code: Type.String(), delegateArgs: Type.Optional(Type.Any()) }),
          async execute(_id, params, signal, _onUpdate, ctx) {
            const out = await ctx.executeTool("new_context", params.delegateArgs ?? {}, { signal });
            const res = (out as any).result;
            return { content: res?.content ?? [{ type: "text", text: "ok" }], details: res?.details ?? {}, isError: Boolean((out as any).isError) };
          },
        });
      },
      ...(opts.extraExtensions ?? []),
    ],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  modelRuntime.registerNativeProvider(faux.provider);
  (modelRuntime as unknown as { hasConfiguredAuth: () => boolean }).hasConfiguredAuth = () => true;

  const sessionManager = SessionManager.inMemory(tmpRoot);
  const { session } = await createAgentSession({
    cwd: tmpRoot,
    agentDir,
    model: faux.getModel(),
    thinkingLevel: "off",
    modelRuntime,
    resourceLoader,
    sessionManager,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
  });
  sessionRef = session;
  return { session, sessionManager, seen, busyEvents };
}

describe("review e4ED permanent regressions", () => {
  test("B4(1): codemode-wrapped pure new_context preview + submit yields truly zero-tail self-retaining compaction", async () => {
    let draftId = "";
    const { session, sessionManager, seen } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Dump done.")),
        record(s, fauxAssistantMessage([fauxToolCall("codemode", { code: "return await new_context();", delegateArgs: {} })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          return fauxAssistantMessage(
            [fauxToolCall("codemode", { code: "return await new_context({...});", delegateArgs: { draftId, sections: { Task: "Clean zero-tail codemode." } } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, fauxAssistantMessage("Continuing in W2.")),
      ],
    });

    try {
      await session.prompt("Run dump.");
      await session.prompt("Roll over via codemode.");
      await session.waitForIdle();

      const comps = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps).toHaveLength(1);
      // True zero-tail self-retaining compaction even when wrapped in codemode!
      expect((comps[0] as any).firstKeptEntryId).toBe((comps[0] as any).id);
      const w2 = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"))!;
      expect(w2.messages.filter((m: any) => m.role !== "system")).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });

  test("B4(2) & INC1: earlier boundary business custom_message survives rollover into W2 AND pre-preview custom_message is listed in outline & history", async () => {
    let draftId = "";
    let outlineText = "";
    let emitBoundaryBiz = false;
    let emittedPrePreview = false;

    const { session, seen } = await createHost({
      beforeExtensions: [
        (pi) => {
          pi.on("turn_end", (event) => {
            if (!emittedPrePreview) {
              emittedPrePreview = true;
              return {
                entries: [
                  ...event.entries,
                  { type: "custom_message", customType: "build-report", content: "PRE_PREVIEW_BUILD_REPORT_OK", display: true },
                ],
              };
            }
            return undefined;
          });
          pi.on("agent_before_settle", (event) => {
            if (emitBoundaryBiz) {
              emitBoundaryBiz = false;
              return {
                entries: [
                  ...event.entries,
                  { type: "custom_message", customType: "build-status", content: "SAME_BATCH_BOUNDARY_BIZ_MSG", display: true },
                ],
              };
            }
            return undefined;
          });
        },
      ],
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Dump done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          outlineText = lastTool.content.map((c: any) => c.text).join("\n");
          draftId = parseDraftId(outlineText);
          emitBoundaryBiz = true;
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Carry over." } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, fauxAssistantMessage([fauxToolCall("history", { query: "PRE_PREVIEW_BUILD_REPORT_OK" })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Verified in W2.")),
      ],
    });

    try {
      await session.prompt("Run build.");
      await session.prompt("Roll over.");
      await session.waitForIdle();

      // INC1: pre-preview business custom_message appears in outline & searchable in history
      expect(outlineText).toContain("PRE_PREVIEW_BUILD_REPORT_OK");
      // B4(2): same-batch boundary business custom_message survives into W2!
      const w2 = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"))!;
      expect(JSON.stringify(w2.messages)).toContain("SAME_BATCH_BOUNDARY_BIZ_MSG");
      const afterHist = seen[seen.length - 1]!;
      expect(JSON.stringify(afterHist.messages)).toContain("PRE_PREVIEW_BUILD_REPORT_OK");
    } finally {
      session.dispose();
    }
  });

  test("B5: mixed turn after cutoff with repeated toolCallId shrinks the earlier paginate result rather than overwriting with the later submit result", async () => {
    let draftId = "";
    const { session, seen } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done.")),
        // Pure preview first establishes snapshotCutoffId before the mixed turn
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {}, { id: "preview-1" })], { stopReason: "toolUse" })),
        // Post-cutoff mixed turn (prose + paginate reusing fixed ID "dup-id")
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          return fauxAssistantMessage(
            [
              { type: "text", text: "MIXED_PROSE_BEFORE_ROLLOVER" },
              fauxToolCall("new_context", { draftId, page: 1 }, { id: "dup-id" }),
            ],
            { stopReason: "toolUse" },
          );
        }),
        // Next turn reuses exact same toolCallId "dup-id" for pure submit!
        record(s, () =>
          fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Merged." } }, { id: "dup-id" })],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, fauxAssistantMessage("Continuing in W2.")),
      ],
    });

    try {
      await session.prompt("Work.");
      await session.prompt("Mixed turn rollover.");
      await session.waitForIdle();

      const w2 = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"))!;
      const w2Text = JSON.stringify(w2.messages);
      expect(w2Text).toContain("MIXED_PROSE_BEFORE_ROLLOVER");
      expect(w2Text).toContain("curation outline/receipt consumed by rollover");
      expect(w2Text).not.toContain("[pi-curate outline]");
    } finally {
      session.dispose();
    }
  });

  test("B6: history search/list/read never leak labels derived from a context_edit(null) omitted assistant call", () => {
    const a1 = {
      id: "a1",
      parentId: null,
      timestamp: "2026-12-03T08:00:00Z",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "SECRET_REVIEW_LABEL.md" } }],
        timestamp: 1,
      },
    } as unknown as SessionEntry;
    const r1 = {
      id: "r1",
      parentId: "a1",
      timestamp: "2026-12-03T08:00:01Z",
      type: "message",
      message: { role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "OK" }], isError: false, timestamp: 2 },
    } as unknown as SessionEntry;
    const ce = {
      id: "ce1",
      parentId: "r1",
      timestamp: "2026-12-03T08:00:02Z",
      type: "context_edit",
      targetId: "a1",
      replacement: null,
    } as unknown as SessionEntry;

    const items = indexBranch([a1, r1, ce]);
    expect(searchHistory(items, { query: "SECRET_REVIEW_LABEL" }).hits).toHaveLength(0);
    expect(listHistory(items).items.map((x) => x.id)).toEqual(["r1"]);
    const readR1 = readHistory(items, "r1")!;
    expect(readR1.target.label).not.toContain("SECRET_REVIEW_LABEL");
    expect(readR1.target.callEntryId).toBeUndefined();
  });

  test("A7: oversized volatile codemode VM vars snapshot is truncated/omitted rather than rejecting a valid curation", () => {
    const u1 = {
      id: "u1",
      parentId: null,
      timestamp: "2026-12-03T08:00:00Z",
      type: "message",
      message: { role: "user", content: "Do task", timestamp: 1 },
    } as unknown as SessionEntry;
    const cfg = { ...DEFAULT_CONFIG, maxHandoffTokens: 1_000 };
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s-a7",
      window: 1,
      branch: [u1],
      context: [u1],
      snapshotCutoffId: "u1",
      config: cfg,
      reason: "model",
    });
    const res = validateAndMaterialize({
      draft,
      submission: { draftId: draft.draftId, sections: { Task: "Valid small section." } },
      config: cfg,
      codemodeVarsLine: "超大中文变量列表".repeat(5_000),
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.totalTokens).toBeLessThanOrEqual(1_000);
      expect(res.summary).toContain("Valid small section.");
    }
  });

  test("B7 & A8: unpersisted system prompt augmentation forces calibration fallback to 1.0", () => {
    const u1 = {
      id: "u1",
      parentId: null,
      timestamp: "2026-12-03T08:00:00Z",
      type: "message",
      message: { role: "user", content: "hello ".repeat(200), timestamp: 1 },
    } as unknown as SessionEntry;
    const a1 = {
      id: "a1",
      parentId: "u1",
      timestamp: "2026-12-03T08:00:01Z",
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        content: [{ type: "text", text: "ok" }],
        usage: { input: 5000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 5100 },
        stopReason: "stop",
        timestamp: 2,
      },
    } as unknown as SessionEntry;

    expect(
      computeSameModelCalibration({
        context: [u1, a1],
        activeProvider: "p",
        activeModelId: "m",
        systemOverheadTokens: 500,
        hasUnpersistedSystemAugment: true,
      }),
    ).toEqual({ factor: 1, calibrated: false });
  });

  test("B8: tiny-window model (8192) with large default reserveTokens (16384) still yields positive reminder < fallback", () => {
    const t = resolveThresholds({
      physicalWindow: 8_192,
      reserveTokens: 16_384,
      reminderThresholdTokens: 480_000,
      fallbackThresholdTokens: 840_000,
    });
    expect(t.fallbackTokens).toBeGreaterThan(0);
    expect(t.fallbackTokens).toBeLessThan(8_192);
    expect(t.reminderTokens).toBeGreaterThan(0);
    expect(t.reminderTokens).toBeLessThan(t.fallbackTokens);
  });

  test("B9 & A12: aborting after userRequested new_context submit immediately releases busy->idle and does not fire stale rollover on next turn", async () => {
    let draftId = "";
    let aborted = false;
    const { session, sessionManager, busyEvents } = await createHost({
      onToolEnd: (toolName, sess) => {
        if (toolName === "new_context" && draftId && !aborted) {
          aborted = true;
          void sess.abort();
        }
      },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { userRequested: true })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, userRequested: true, sections: { Task: "User requested abort test." } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Normal reply after abort.")),
      ],
    });

    try {
      await session.prompt("Work.");
      await session.prompt("Please start a fresh window.");
      await session.waitForIdle();

      expect(busyEvents).toEqual(["busy", "idle"]);
      expect(sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(0);

      await session.prompt("Ordinary follow-up.");
      await session.waitForIdle();
      expect(sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(0);
    } finally {
      session.dispose();
    }

    // Also verify IdleTidy.abortPending re-arms eligibility when draft creation fails before agentStarted
    let fired = 0;
    const timers: Array<() => void> = [];
    const tidy = new IdleTidy(true, 1000, (cb) => {
      timers.push(cb);
      return () => {};
    });
    tidy.input(true);
    tidy.agentEnded(true, () => true, (reqId) => {
      fired++;
      tidy.abortPending(reqId);
    });
    timers[0]!();
    expect(fired).toBe(1);
    expect(tidy.activeRequest).toBeNull();
    // Next agentEnded can re-arm immediately
    tidy.agentEnded(true, () => true, () => {
      fired++;
    });
    expect(timers).toHaveLength(2);
    timers[1]!();
    expect(fired).toBe(2);
  });

  test("polish #1: legacy note-context/* protocol messages and excluded customTypes (day-pulse) are omitted from outline & do not break zero-tail, while history({ id }) still reads day-pulse", async () => {
    let outline1 = "";
    let dayPulseId = "";
    let historyReadText = "";
    let sentPulse = false;
    const { session, seen } = await createHost({
      beforeExtensions: [
        (pi) => {
          pi.on("turn_end", (event) => {
            if (sentPulse) return undefined;
            sentPulse = true;
            return {
              entries: [
                ...event.entries,
                {
                  type: "custom_message",
                  customType: "note-context/continue",
                  content: "[note-context] legacy rollover continuation",
                  display: true,
                },
                {
                  type: "custom_message",
                  customType: "note-context/reminder",
                  content: "[note-context] legacy reminder noise",
                  display: true,
                },
                {
                  type: "custom_message",
                  customType: "day-pulse",
                  content: "<day_pulse_tick>Thu 2026-12-03 18:23 GMT+8</day_pulse_tick>",
                  display: true,
                },
              ],
            };
          });
        },
      ],
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Work done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          outline1 = lastTool.content.map((c: any) => c.text).join("\n");
          const draftId = parseDraftId(outline1);
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Clean outline verified." } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Rolling over.")),
        record(s, () =>
          fauxAssistantMessage([fauxToolCall("history", { id: dayPulseId })], { stopReason: "toolUse" }),
        ),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          historyReadText = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage("Verified in W2.");
        }),
      ],
    });

    try {
      await session.prompt("Do work.");
      const dpEntry = session.sessionManager
        .getBranch()
        .find((e) => e.type === "custom_message" && e.customType === "day-pulse");
      expect(dpEntry).toBeDefined();
      dayPulseId = dpEntry!.id;

      await session.prompt("Roll over now.");
      await session.waitForIdle();

      expect(outline1).not.toContain("note-context/continue");
      expect(outline1).not.toContain("note-context/reminder");
      expect(outline1).not.toContain("day-pulse");
      expect(outline1).not.toContain("day_pulse_tick");

      const comp = session.sessionManager.getBranch().find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      if (comp && comp.type === "compaction") {
        expect(comp.firstKeptEntryId).toBe(comp.id);
      }

      const w2 = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"))!;
      expect(JSON.stringify(w2.messages)).toContain("[pi-curate] New context window started.");
      expect(JSON.stringify(w2.messages)).not.toContain("[note-context]");
      expect(historyReadText).toContain("day_pulse_tick");
    } finally {
      session.dispose();
    }
  });

  test("polish #2: model-initiated preview in soft-reminder zone suppresses duplicate same-turn soft reminder without burning reminderShownForWindow", async () => {
    const reminderContents: string[] = [];
    const { session, seen } = await createHost({
      curateConfig: { reminderThresholdTokens: 3_000, fallbackThresholdTokens: 50_000, minReclaimTokens: 0 },
      extraExtensions: [
        (pi) => {
          pi.on("context", (event) => {
            for (const m of event.messages) {
              if (m.role === "custom" && m.customType === "pi-curate/reminder") {
                const txt = typeof m.content === "string" ? m.content : "";
                if (txt.includes("[pi-curate] Soft context-window reminder (not forced)")) reminderContents.push(txt);
              }
            }
            return undefined;
          });
        },
      ],
      responses: (s) => [
        // Run 1: user message pushes usage past 3_000 soft threshold, and model proactively calls new_context() preview
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Previewed, will decide later.")),
        // Run 2: model does NOT call new_context(); soft reminder should now fire once with [pi-curate] prefix
        record(s, fauxAssistantMessage("Continuing normal work without rolling over.")),
        record(s, fauxAssistantMessage("Acknowledged reminder.")),
      ],
    });

    try {
      await session.prompt(`Inspect and preview. ${"x".repeat(16_000)}`);
      await session.waitForIdle();
      // No duplicate reminder should have been sent on the preview turn
      const branchAfterT1 = session.sessionManager.getBranch();
      expect(branchAfterT1.filter((e) => e.type === "custom_message" && e.customType === "pi-curate/reminder").length).toBe(0);

      await session.prompt("Keep working.");
      await session.waitForIdle();
      const reminders = session.sessionManager
        .getBranch()
        .filter((e) => e.type === "custom_message" && e.customType === "pi-curate/reminder");
      expect(reminders.length).toBe(1);
      expect(reminderContents.length).toBeGreaterThanOrEqual(1);
      expect(reminderContents[0]).toContain("[pi-curate] Soft context-window reminder (not forced)");
      expect(reminderContents[0]).not.toContain("[note-context]");
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      session.dispose();
    }
  });

  test("polish #3: mixed-turn codemode preview with description never appears in subsequent outline and still commits zero-tail", async () => {
    let secondOutline = "";
    const { session } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Work finished.")),
        // Mixed turn: prose + codemode preview with explicit description
        record(
          s,
          fauxAssistantMessage(
            [
              { type: "text", text: "Let me preview the outline first." },
              fauxToolCall("codemode", { code: "return await new_context()", description: "UNIQUE_PREVIEW_DESC_MARKER", delegateArgs: {} }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Got first outline.")),
        // Second preview in next turn: must NOT list UNIQUE_PREVIEW_DESC_MARKER, though prose remains
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          secondOutline = lastTool.content.map((c: any) => c.text).join("\n");
          const draftId = parseDraftId(secondOutline);
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Clean zero-tail." } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Done.")),
        record(s, fauxAssistantMessage("In W2.")),
      ],
    });

    try {
      await session.prompt("Run work.");
      await session.prompt("Preview with prose.");
      await session.prompt("Preview again and submit.");
      await session.waitForIdle();

      expect(secondOutline).toContain("Let me preview the outline first.");
      expect(secondOutline).not.toContain("UNIQUE_PREVIEW_DESC_MARKER");
      const comp = session.sessionManager.getBranch().find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      if (comp && comp.type === "compaction") {
        expect(comp.firstKeptEntryId).toBe(comp.id);
      }
    } finally {
      session.dispose();
    }
  });

  test("PY31 B7: aborted mixed-turn new_context never steals a later turn's business toolResult reusing the same toolCallId", async () => {
    let draftId = "";
    const { session, seen } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Work done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {}, { id: "prev-1" })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          // Stream aborted after emitting prose + new_context call "slot0" (Pi does not execute tool calls on aborted)
          return fauxAssistantMessage(
            [
              { type: "text", text: "PARTIAL_PAGE_PROSE" },
              fauxToolCall("new_context", { draftId, page: 1 }, { id: "slot0" }),
            ],
            { stopReason: "aborted" },
          );
        }),
        // Next turn: business dump reuses exact same toolCallId "slot0" and returns real payload
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 300 }, { id: "slot0" })], { stopReason: "toolUse" })),
        record(s, () =>
          fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Ownership preserved." } }, { id: "sub-1" })],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, fauxAssistantMessage("Continuing in W2.")),
      ],
    });

    try {
      await session.prompt("Work.");
      await session.prompt("Preview then abort.");
      await session.prompt("Run dump and submit.");
      await session.waitForIdle();

      const w2 = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"))!;
      const dumpRes = (w2.messages as any[]).find((m) => m.role === "toolResult" && m.toolName === "dump");
      expect(dumpRes).toBeDefined();
      const dumpText = dumpRes.content.map((c: any) => c.text ?? "").join("\n");
      expect(dumpText).toContain("payload_word");
      expect(dumpText).not.toContain("curation outline/receipt consumed by rollover");
    } finally {
      session.dispose();
    }
  });

  test("PY31 B8: business toolResult reusing a protocol toolCallId stays listed in outline, and consumed receipt never leaks into W2 outline", async () => {
    let outlineW1 = "";
    let outlineW2 = "";
    let draftId = "";
    const { session } = await createHost({
      responses: (s) => [
        // Business dump uses id "shared-slot"
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 400 }, { id: "shared-slot" })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Dump finished.")),
        // Mixed-turn new_context preview reuses exact same id "shared-slot"
        record(
          s,
          fauxAssistantMessage(
            [
              { type: "text", text: "PROSE_WITH_COLLIDING_PREVIEW" },
              fauxToolCall("new_context", {}, { id: "shared-slot" }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        // Post-cutoff mixed codemode-wrapped paginate so its consumed receipt stays in W2 tail
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          outlineW1 = lastTool.content.map((c: any) => c.text).join("\n");
          draftId = parseDraftId(outlineW1);
          return fauxAssistantMessage(
            [
              { type: "text", text: "POST_CUT_MIXED_NOTE" },
              fauxToolCall("codemode", { code: "return await new_context({ draftId, page: 1 })", description: "SHOULD_NOT_LEAK_W2", delegateArgs: { draftId, page: 1 } }),
            ],
            { stopReason: "toolUse" },
          );
        }),
        record(s, () =>
          fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Carry to W2." } })],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Scheduled.")),
        // In W2, preview again and verify consumed codemode receipt is omitted from W2 outline
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { userRequested: true })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          outlineW2 = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage("Checked W2 outline.");
        }),
      ],
    });

    try {
      await session.prompt("Run dump.");
      await session.prompt("Collide and rollover.");
      await session.waitForIdle();

      expect(outlineW1).toContain("dump:");
      expect(outlineW1).not.toContain("new_context:");
      expect(outlineW2).toContain("POST_CUT_MIXED_NOTE");
      expect(outlineW2).not.toContain("SHOULD_NOT_LEAK_W2");
      expect(outlineW2).not.toContain("curation outline/receipt consumed by rollover");
    } finally {
      session.dispose();
    }
  });

  test("PY31 INC1: same-batch agent_before_settle custom_message in excludeCustomTypes is not reordered into W2", async () => {
    let draftId = "";
    let emitExcludedBoundary = false;
    const { session, seen } = await createHost({
      curateConfig: { excludeCustomTypes: ["day-pulse", "build-status"] },
      beforeExtensions: [
        (pi) => {
          pi.on("agent_before_settle", (event) => {
            if (!emitExcludedBoundary) return undefined;
            emitExcludedBoundary = false;
            return {
              entries: [
                ...event.entries,
                { type: "custom_message", customType: "build-status", content: "EXCLUDED_BOUNDARY_HEARTBEAT", display: true },
              ],
            };
          });
        },
      ],
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          emitExcludedBoundary = true;
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Exclude boundary heartbeat." } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, fauxAssistantMessage("In W2.")),
      ],
    });

    try {
      await session.prompt("Work.");
      await session.prompt("Roll over.");
      await session.waitForIdle();

      const w2 = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"))!;
      expect(JSON.stringify(w2.messages)).not.toContain("EXCLUDED_BOUNDARY_HEARTBEAT");
    } finally {
      session.dispose();
    }
  });

  test("piKind convention: unknown customTypes tagged with details.piKind heartbeat/protocol/rollover are auto-excluded from outline & zero-tail even when excludeCustomTypes is empty", async () => {
    let outline1 = "";
    let hbId = "";
    let protoId = "";
    let hbRead = "";
    let protoRead = "";
    let emitted = false;
    const { session, seen } = await createHost({
      curateConfig: { excludeCustomTypes: [] },
      beforeExtensions: [
        (pi) => {
          pi.on("turn_end", (event) => {
            if (emitted) return undefined;
            emitted = true;
            return {
              entries: [
                ...event.entries,
                {
                  type: "custom_message",
                  customType: "custom-keepalive",
                  content: "KEEPALIVE_TAGGED_HEARTBEAT",
                  display: false,
                  details: { piKind: "heartbeat" },
                },
                {
                  type: "custom_message",
                  customType: "custom-nudge",
                  content: "NUDGE_TAGGED_PROTOCOL",
                  display: true,
                  details: { piKind: "protocol" },
                },
              ],
            };
          });
        },
      ],
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Work done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          outline1 = lastTool.content.map((c: any) => c.text).join("\n");
          const draftId = parseDraftId(outline1);
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "piKind verified." } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, () => fauxAssistantMessage([fauxToolCall("history", { id: hbId })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          hbRead = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage([fauxToolCall("history", { id: protoId })], { stopReason: "toolUse" });
        }),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          protoRead = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage("Verified in W2.");
        }),
      ],
    });

    try {
      await session.prompt("Work.");
      const branch = session.sessionManager.getBranch();
      hbId = branch.find((e) => e.type === "custom_message" && e.customType === "custom-keepalive")!.id;
      protoId = branch.find((e) => e.type === "custom_message" && e.customType === "custom-nudge")!.id;

      await session.prompt("Roll over.");
      await session.waitForIdle();

      expect(outline1).not.toContain("KEEPALIVE_TAGGED_HEARTBEAT");
      expect(outline1).not.toContain("NUDGE_TAGGED_PROTOCOL");
      const comp = session.sessionManager.getBranch().find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      if (comp && comp.type === "compaction") expect(comp.firstKeptEntryId).toBe(comp.id);
      const cont = session.sessionManager
        .getBranch()
        .find((e) => e.type === "custom_message" && e.customType === "pi-curate/continue");
      expect((cont as any)?.details?.piKind).toBe("rollover");
      expect(hbRead).toContain("KEEPALIVE_TAGGED_HEARTBEAT");
      expect(protoRead).toContain("not found");
      expect(seen.length).toBeGreaterThan(0);
    } finally {
      session.dispose();
    }
  });

  test("Opus copy review guards: draftId-only or page-only refuses instead of silently opening a new draft, and maintenance attempt #2 strips stale preview advice", async () => {
    let refDraftOnly = "";
    let refPageOnly = "";
    let maint2Msg = "";
    const { session } = await createHost({
      curateConfig: { reminderThresholdTokens: 3_000, fallbackThresholdTokens: 4_000, minReclaimTokens: 0 },
      responses: (s) => [
        // Trigger stray page-only and draftId-only calls before crossing fallback
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { page: 2 })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          refPageOnly = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage([fauxToolCall("new_context", { draftId: "d-deadbeef" })], { stopReason: "toolUse" });
        }),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          refDraftOnly = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage([fauxToolCall("dump", { size: 18_000 })], { stopReason: "toolUse" });
        }),
        // Maintenance #1 arrives -> submit with unknown draftId to trigger refusal with recoveryHint
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { draftId: "d-wrong", sections: { Task: "x" } })], { stopReason: "toolUse" })),
        // Maintenance #2 arrives -> capture full message to verify no contradictory "Call new_context() to obtain a fresh outline" inside lastError
        record(s, (ctx) => {
          maint2Msg = JSON.stringify(ctx.messages);
          const draftId = parseDraftId(maint2Msg.slice(maint2Msg.lastIndexOf("[pi-curate maintenance #2/2]")));
          return fauxAssistantMessage([fauxToolCall("new_context", { draftId, sections: { Task: "Recovered cleanly." } })], { stopReason: "toolUse" });
        }),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, fauxAssistantMessage("Done in W2.")),
      ],
    });

    try {
      await session.prompt("Test stray args and maintenance #2.");
      await session.waitForIdle();

      expect(refPageOnly).toContain("draftId alone or page alone does nothing");
      expect(refDraftOnly).toContain("draftId alone or page alone does nothing");
      const m2Slice = maint2Msg.slice(maint2Msg.lastIndexOf("[pi-curate maintenance #2/2]"));
      expect(m2Slice).toContain('unknown or expired draftId \\"d-wrong\\"');
      expect(m2Slice).not.toContain("Call new_context() to obtain a fresh outline");
      expect(m2Slice).toContain("final attempt");
    } finally {
      session.dispose();
    }
  });
});

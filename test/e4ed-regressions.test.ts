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
        pi.events.on("pi-note-context:busy", () => busyEvents.push("busy"));
        pi.events.on("pi-note-context:idle", () => busyEvents.push("idle"));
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

  test("B5: mixed turn with repeated toolCallId shrinks the earlier outline result rather than overwriting with the later submit result", async () => {
    let draftId = "";
    const { session, seen } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done.")),
        // Mixed turn (prose + new_context preview with fixed ID "dup-id")
        record(
          s,
          fauxAssistantMessage(
            [
              { type: "text", text: "MIXED_PROSE_BEFORE_ROLLOVER" },
              fauxToolCall("new_context", {}, { id: "dup-id" }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        // Second turn reuses exact same toolCallId "dup-id" for pure submit!
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Merged." } }, { id: "dup-id" })],
            { stopReason: "toolUse" },
          );
        }),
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
});
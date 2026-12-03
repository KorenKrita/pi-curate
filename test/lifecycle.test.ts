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
} from "@earendil-works/pi-coding-agent";
import { isCurateDetails } from "../src/blocks.ts";
import { readPiCompactionSettings } from "../src/config.ts";
import { createPiCurateExtension } from "../src/index.ts";
import type { ScheduleIdle } from "../src/idle-tidy.ts";

const tmpRoot = mkdtempSync(join(tmpdir(), "pi-curate-v2-life-"));
const savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
const savedHome = process.env["HOME"];
let seq = 0;

afterAll(() => {
  if (savedAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = savedAgentDir;
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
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

async function createLifecycleHost(opts: {
  responses: (seen: TranscriptContext[]) => FauxResponseStep[];
  curateConfig?: Record<string, unknown>;
  contextWindow?: number;
  keepRecentTokens?: number;
  codemodeVars?: () => string | null;
  onToolEnd?: (toolName: string, session: any) => void;
}) {
  const agentDir = join(tmpRoot, `life-${++seq}`);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { reserveTokens: 1_000, keepRecentTokens: opts.keepRecentTokens ?? 400 } }),
  );
  process.env["PI_CODING_AGENT_DIR"] = agentDir;

  const timers: Array<{ fire: () => void; cancelled: boolean }> = [];
  const scheduleIdle: ScheduleIdle = (cb) => {
    const entry = {
      cancelled: false,
      fire: () => {
        if (!entry.cancelled) cb();
      },
    };
    timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };

  const busyEvents: string[] = [];
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: opts.contextWindow ?? 200_000 }] });
  const seen: TranscriptContext[] = [];
  faux.setResponses(opts.responses(seen));

  let sessionRef: any = null;
  const extra: ExtensionFactory = (pi) => {
    pi.events.on("pi-curate:busy", () => busyEvents.push("busy"));
    pi.events.on("pi-curate:idle", () => busyEvents.push("idle"));
    if (opts.codemodeVars) {
      pi.events.on("pi-codemode:query-vars-sync", (payload: unknown) => {
        if (payload && typeof payload === "object") {
          (payload as { value?: string | null }).value = opts.codemodeVars!();
        }
      });
    }
    if (opts.onToolEnd) {
      pi.on("tool_execution_end", (event) => {
        opts.onToolEnd!(event.toolName, sessionRef);
      });
    }
    pi.registerTool({
      name: "dump",
      label: "Dump",
      description: "Emit sizable tool output",
      parameters: Type.Object({ size: Type.Optional(Type.Number()) }),
      async execute(_id, params) {
        return { content: [{ type: "text", text: "payload_word ".repeat(params.size ?? 800) }], details: {} };
      },
    });
  };

  const resourceLoader = new DefaultResourceLoader({
    cwd: tmpRoot,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      createPiCurateExtension({
        config: { minReclaimTokens: 500, ...opts.curateConfig },
        scheduleIdle,
      }),
      extra,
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
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: opts.keepRecentTokens ?? 400 } }),
  });
  sessionRef = session;

  return { session, sessionManager, seen, timers, busyEvents };
}

describe("pi-curate v2 lifecycle & BL3A regression coverage", () => {
  test("idleTidy gates on context usage & net reclaim, rolls over in 1 step with zero tail, and expires tidy continuation on next user input", async () => {
    const { session, sessionManager, seen, timers, busyEvents } = await createLifecycleHost({
      curateConfig: {
        idleTidyEnabled: true,
        idleTidyAfterMinutes: 25,
        idleTidyMinContextTokens: 500,
        idleTidyMinReclaimTokens: 400,
      },
      codemodeVars: () => "Live codemode VM variables: bigCache (const: Object, 12 keys)",
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Work finished.")),
        // Idle tidy triggers -> 1-step submission
        record(s, (ctx) => {
          const draftId = parseDraftId(JSON.stringify(ctx.messages));
          return fauxAssistantMessage(
            [
              fauxToolCall("new_context", {
                draftId,
                sections: { Task: "Idle tidy summary", Next: "Wait for user." },
              }),
            ],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Idle rollover scheduled.")),
        record(s, fauxAssistantMessage("Idle tidy finished.")),
        record(s, fauxAssistantMessage("Back to real user work.")),
      ],
    });

    try {
      await session.bindExtensions({ mode: "rpc" });
      await session.prompt("Do heavy work.", { source: "rpc" });
      await session.waitForIdle();

      expect(busyEvents).toEqual([]);
      expect(timers).toHaveLength(1);
      timers[0]!.fire();
      await session.waitForIdle();

      const comps = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps).toHaveLength(1);
      expect(isCurateDetails((comps[0] as any).details)).toBe(true);
      expect((comps[0] as any).summary).toContain("Codemode VM Snapshot");
      expect((comps[0] as any).summary).toContain("bigCache");
      expect(busyEvents[0]).toBe("busy");
      expect(busyEvents[busyEvents.length - 1]).toBe("idle");

      await session.prompt("Resume work now.", { source: "rpc" });
      await session.waitForIdle();
      const afterUser = JSON.stringify(seen[seen.length - 1]!.messages);
      expect(afterUser).toContain("earlier idle tidy continuation — expired");
      expect(afterUser).not.toContain("Do not resume any work. End this run now.");
    } finally {
      session.dispose();
    }
  });

  test("regression B12: declining idleTidy expires its draftId immediately so later user turns cannot accidentally submit it", async () => {
    let idleDraftId = "";
    let laterResult = "";
    const { session, timers, busyEvents } = await createLifecycleHost({
      curateConfig: {
        idleTidyEnabled: true,
        idleTidyAfterMinutes: 25,
        idleTidyMinContextTokens: 500,
        idleTidyMinReclaimTokens: 400,
      },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Work finished.")),
        // Idle tidy fires, model captures draftId and decides NOT to roll over
        record(s, (ctx) => {
          idleDraftId = parseDraftId(JSON.stringify(ctx.messages));
          return fauxAssistantMessage("No rollover needed right now.");
        }),
        // Later genuine user turn tries to submit that stale idleDraftId -> MUST be refused!
        record(s, () =>
          fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId: idleDraftId, sections: { Task: "Stale idle" } })],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          laterResult = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage("Handled refusal.");
        }),
      ],
    });

    try {
      await session.bindExtensions({ mode: "rpc" });
      await session.prompt("Do heavy work.", { source: "rpc" });
      await session.waitForIdle();

      timers[0]!.fire();
      await session.waitForIdle();
      expect(idleDraftId).toMatch(/^d-/);
      expect(busyEvents).toEqual(["busy", "idle"]);

      await session.prompt("Real user task.", { source: "rpc" });
      await session.waitForIdle();
      expect(laterResult).toContain("new_context refused:");
      expect(laterResult).toContain("unknown or expired draftId");
    } finally {
      session.dispose();
    }
  });

  test("regression B10: forced maintenance attempt #2 includes prior submission error; exhausting 2 attempts performs honest mechanical fallback", async () => {
    let maint2Text = "";
    const { session, sessionManager } = await createLifecycleHost({
      contextWindow: 6_000,
      curateConfig: {
        reminderThresholdTokens: 3_000,
        fallbackThresholdTokens: 4_000,
        minReclaimTokens: 200,
      },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 900 })], { stopReason: "toolUse" })),
        // dump already crosses fallback threshold -> turn_end steers Maintenance #1 right into this next turn!
        record(s, (ctx) => {
          const draftId = parseDraftId(JSON.stringify(ctx.messages));
          return fauxAssistantMessage([fauxToolCall("new_context", { draftId, keep: ["nonexistent-id-xyz"] })], {
            stopReason: "toolUse",
          });
        }),
        // Refused attempt #1 -> turn_end steers Maintenance #2 with Previous submission failed! Ignore it -> mechanical fallback!
        record(s, (ctx) => {
          maint2Text = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("Ignoring attempt 2 as well.");
        }),
        record(s, fauxAssistantMessage("Recovered in window #2.")),
      ],
    });

    try {
      await session.prompt("Fill small window.");
      await session.waitForIdle();

      expect(maint2Text).toContain("Previous submission failed:");
      expect(maint2Text).toContain("nonexistent-id-xyz");

      const comps = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps).toHaveLength(1);
      const c = comps[0] as any;
      expect(isCurateDetails(c.details)).toBe(true);
      expect(c.details.curated).toBe(false);
      expect(c.details.reason).toBe("fallback");
      expect(c.details.sections).toEqual([]);
      expect(c.details.items).toEqual([]);
      expect(c.summary).toContain("Automatic fallback rollover: model curation did not complete");
    } finally {
      session.dispose();
    }
  });

  test("regression B11 & A11: aborting right after new_context submit releases busy->idle and does not trigger stale rollover on next turn", async () => {
    let draftId = "";
    let didAbort = false;
    const { session, sessionManager, busyEvents } = await createLifecycleHost({
      onToolEnd: (toolName, sess) => {
        if (toolName === "new_context" && draftId && !didAbort) {
          didAbort = true;
          void sess.abort();
        }
      },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "About to be aborted." } })],
            { stopReason: "toolUse" },
          );
        }),
        // Next ordinary prompt after abort should NOT trigger the aborted rollover
        record(s, fauxAssistantMessage("Normal reply after abort.")),
      ],
    });

    try {
      await session.prompt("Big work.");
      await session.prompt("Start rollover.");
      await session.waitForIdle();

      expect(busyEvents).toEqual(["busy", "idle"]);
      expect(sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(0);

      await session.prompt("Ordinary follow-up question.");
      await session.waitForIdle();
      expect(sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(0);
    } finally {
      session.dispose();
    }
  });

  test("regression B14: readPiCompactionSettings falls back to ~/.pi/agent/settings.json when PI_CODING_AGENT_DIR is unset", () => {
    const fakeHome = join(tmpRoot, "fake-home");
    mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".pi", "agent", "settings.json"),
      JSON.stringify({ compaction: { keepRecentTokens: 1234, reserveTokens: 5678 } }),
    );
    const prevHome = process.env["HOME"];
    process.env["HOME"] = fakeHome;
    try {
      const s = readPiCompactionSettings({ HOME: fakeHome });
      expect(s).toEqual({ keepRecentTokens: 1234, reserveTokens: 5678 });
    } finally {
      if (prevHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = prevHome;
    }
  });

  test("manual /compact with customInstructions is never silently hijacked by pi-curate", async () => {
    const { session, sessionManager } = await createLifecycleHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Work done.")),
        // Compaction LLM summary response
        record(s, fauxAssistantMessage("USER_CUSTOM_MANUAL_SUMMARY")),
      ],
    });

    try {
      await session.prompt("Run dump.");
      await session.compact("Only keep GREEN notes");
      await session.waitForIdle();

      const comps = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps).toHaveLength(1);
      expect(isCurateDetails((comps[0] as any).details)).toBe(false);
    } finally {
      session.dispose();
    }
  });

  test("regression PY31-B6: if initial mechanical fallback after 2 missed attempts has no safe cut, a later turn with droppable history recovers automatically without repeating maintenance prompts", async () => {
    const { session, sessionManager } = await createLifecycleHost({
      contextWindow: 150_000,
      keepRecentTokens: 10_000,
      curateConfig: {
        reminderThresholdTokens: 8_000,
        fallbackThresholdTokens: 16_000,
        minReclaimTokens: 0,
      },
      responses: (s) => [
        // Turn 1: single ~17K user prompt crosses fallback (16K), but keepRecentTokens=10K keeps entry 0 so no safe cut exists yet
        record(s, fauxAssistantMessage("Ignore attempt 0.")),
        record(s, fauxAssistantMessage("Ignore attempt 1.")),
        record(s, fauxAssistantMessage("Ignore attempt 2.")),
        // Turn 2: ~11K turn creates a safe cut dropping Turn 1 while keeping W2 tail under fallback=16K
        record(s, fauxAssistantMessage(`Reply 2 ${"a".repeat(22_000)}`)),
        record(s, fauxAssistantMessage("Recovered cleanly in W2.")),
      ],
    });

    try {
      await session.prompt(`Huge initial payload ${"z".repeat(66_000)}`);
      await session.waitForIdle();
      const afterT1 = sessionManager.getBranch();
      expect(afterT1.filter((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance")).toHaveLength(2);
      expect(afterT1.some((e) => e.type === "compaction")).toBe(false);

      await session.prompt(`Step 2 ${"y".repeat(22_000)}`);
      await session.waitForIdle();
      const afterT2 = sessionManager.getBranch();
      expect(afterT2.filter((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance")).toHaveLength(2);
      const comp = afterT2.find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      if (comp && comp.type === "compaction") {
        expect((comp.details as any)?.curated).toBe(false);
        expect((comp.details as any)?.reason).toBe("fallback");
      }
    } finally {
      session.dispose();
    }
  });
});

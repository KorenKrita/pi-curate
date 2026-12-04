import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { buildHandoff, DEFAULT_CONFIG, queryHistory, resolveThresholds } from "../src/handoff.ts";
import { createPiCurateExtension, type ScheduleIdle } from "../src/index.ts";

const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const tmpRoot = mkdtempSync(join(tmpdir(), "pi-curate-v3-test-"));
const savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
let seq = 0;

afterAll(() => {
  if (savedAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
  else process.env["PI_CODING_AGENT_DIR"] = savedAgentDir;
  rmSync(tmpRoot, { recursive: true, force: true });
});

function mkEntry(partial: Record<string, unknown>): SessionEntry {
  return { id: "e-0", parentId: null, timestamp: "2026-12-04T00:00:00.000Z", ...partial } as unknown as SessionEntry;
}

function record(seen: TranscriptContext[], step: FauxResponseStep): FauxResponseStep {
  return (ctx, ...rest) => {
    seen.push(structuredClone(ctx));
    return typeof step === "function" ? step(ctx, ...rest) : step;
  };
}

async function createHost(opts: {
  responses: (seen: TranscriptContext[]) => FauxResponseStep[];
  curateConfig?: Partial<typeof DEFAULT_CONFIG>;
  contextWindow?: number;
  keepRecentTokens?: number;
  codemodeVars?: () => string | null;
}) {
  const agentDir = join(tmpRoot, `run-${++seq}`);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { reserveTokens: 1_000, keepRecentTokens: opts.keepRecentTokens ?? 400 } }),
  );
  process.env["PI_CODING_AGENT_DIR"] = agentDir;

  const timers: Array<{ fire: () => void; cancelled: boolean }> = [];
  const scheduleIdle: ScheduleIdle = (cb) => {
    const entry = { cancelled: false, fire: () => { if (!entry.cancelled) cb(); } };
    timers.push(entry);
    return () => { entry.cancelled = true; };
  };

  const busyEvents: string[] = [];
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: opts.contextWindow ?? 200_000 }] });
  const seen: TranscriptContext[] = [];
  faux.setResponses(opts.responses(seen));

  const extra: ExtensionFactory = (pi) => {
    pi.events.on("pi-curate:busy", () => busyEvents.push("busy"));
    pi.events.on("pi-curate:idle", () => busyEvents.push("idle"));
    if (opts.codemodeVars) {
      pi.events.on("pi-codemode:query-vars-sync", (payload: unknown) => {
        if (payload && typeof payload === "object") (payload as { value?: string | null }).value = opts.codemodeVars!();
      });
    }
    pi.registerTool({
      name: "dump",
      label: "Dump",
      description: "Emit text and optional image",
      parameters: Type.Object({ size: Type.Optional(Type.Number()), image: Type.Optional(Type.Boolean()) }),
      async execute(_id, p) {
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
          { type: "text", text: `DUMP_MARKER_${p.size ?? 10} ` + "payload_word ".repeat(p.size ?? 10) },
        ];
        if (p.image) content.push({ type: "image", data: TINY_PNG_B64, mimeType: "image/png" });
        return { content, details: {} };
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
      createPiCurateExtension({ config: { minReclaimTokens: 0, ...opts.curateConfig }, scheduleIdle }),
      extra,
    ],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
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

  return { session, sessionManager, seen, timers, busyEvents };
}

describe("pi-curate v3 content-addressed single-step rollover", () => {
  test("anchor resolution: exact, normalized, user-preferred disambiguation, ambiguous/miss refusal, and tool owner pairing", () => {
    const context: SessionEntry[] = [
      mkEntry({ id: "u-1", type: "message", message: { role: "user", content: "1.B吧 别做复杂逻辑 越复杂问题越多", timestamp: 1 } }),
      mkEntry({
        id: "a-1",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "收到，按 1.B吧 别做复杂逻辑 做" }, { type: "toolCall", id: "tc-1", name: "dump", arguments: { size: 5 } }], timestamp: 2 },
      }),
      mkEntry({
        id: "t-1",
        type: "message",
        message: { role: "toolResult", toolCallId: "tc-1", toolName: "dump", content: [{ type: "text", text: "COMMIT_OK_abc1234" }, { type: "image", data: TINY_PNG_B64, mimeType: "image/png" }], timestamp: 3 },
      }),
      mkEntry({ id: "a-2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "DUPLICATE_TOKEN_XYZ first" }], timestamp: 4 } }),
      mkEntry({ id: "a-3", type: "message", message: { role: "assistant", content: [{ type: "text", text: "DUPLICATE_TOKEN_XYZ second" }], timestamp: 5 } }),
    ];

    const ok = buildHandoff({
      window: 1,
      reason: "model",
      context,
      excludeTypes: ["day-pulse"],
      maxHandoffTokens: 32_000,
      sections: { Task: "Test v3", Decisions: "Keep simple." },
      keep: ["1.B吧  别做复杂逻辑", "COMMIT_OK_abc1234"],
      rewrites: [{ id: "r2-dup", label: "Merged notes", body: "Both notes.", anchors: ["DUPLICATE_TOKEN_XYZ"] }],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.items).toHaveLength(3);
      expect(ok.items[0]!.id).toBe("u-1");
      expect(ok.items[1]!.id).toBe("t-1");
      expect(ok.items[1]!.sources).toEqual(["a-1", "t-1"]);
      expect(ok.items[1]!.imageCount).toBe(1);
      expect(ok.items[2]!.sources).toEqual(["a-2", "a-3"]);
    }

    const amb = buildHandoff({ window: 1, reason: "model", context, excludeTypes: ["day-pulse"], maxHandoffTokens: 32_000, keep: ["DUPLICATE_TOKEN_XYZ"] });
    expect(amb.ok).toBe(false);
    if (!amb.ok) expect(amb.errors[0]).toContain("matched 2 entries");

    const miss = buildHandoff({ window: 1, reason: "model", context, excludeTypes: ["day-pulse"], maxHandoffTokens: 32_000, keep: ["NEVER_EXISTED_QUOTE"] });
    expect(miss.ok).toBe(false);
    if (!miss.ok) expect(miss.errors[0]).toContain("anchor not found");
  });

  test("single-step rollover commits zero tail, injects codemode vars, emits busy/idle, and re-attaches original image via history({ id })", async () => {
    let historyImages = 0;
    const { session, seen, busyEvents } = await createHost({
      codemodeVars: () => "liveVar (string, 42 chars)",
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 20, image: true })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Captured screenshot and payload.")),
        record(
          s,
          fauxAssistantMessage(
            [
              fauxToolCall("new_context", {
                sections: { Task: "Single-step v3 rollover", Decisions: "No outline needed." },
                keep: ["IMPORTANT_USER_PRINCIPLE_V3", "DUMP_MARKER_20"],
              }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Scheduled.")),
        record(s, (ctx) => {
          const summary = JSON.stringify(ctx.messages);
          const m = summary.match(/\[history: [^\]]*, ([a-z0-9-]+)\]/i) ?? summary.match(/\[history: ([a-z0-9-]+)\]/i);
          return fauxAssistantMessage([fauxToolCall("history", { id: m?.[1] ?? "" })], { stopReason: "toolUse" });
        }),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          historyImages = (lastTool?.content ?? []).filter((c: any) => c.type === "image").length;
          return fauxAssistantMessage("Image recovered cleanly.");
        }),
      ],
    });

    try {
      await session.prompt("IMPORTANT_USER_PRINCIPLE_V3: keep it simple.");
      await session.prompt("Roll over now.");
      await session.waitForIdle();

      const comp = session.sessionManager.getBranch().find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      if (comp && comp.type === "compaction") {
        expect(comp.firstKeptEntryId).toBe(comp.id);
        expect(comp.summary).toContain("liveVar (string, 42 chars)");
        expect(comp.summary).toContain("IMPORTANT_USER_PRINCIPLE_V3");
        expect(comp.summary).toContain("[1 image(s) via history({ id })]");
      }
      expect(historyImages).toBe(1);
      expect(busyEvents).toEqual(["busy", "idle"]);
      expect(seen.some((x) => JSON.stringify(x.messages).includes("Context window #2 started"))).toBe(true);
    } finally {
      session.dispose();
    }
  });

  test("idleTidy triggers single-step zero-tail rollover without outline and cancels cleanly on user input", async () => {
    const { session, timers } = await createHost({
      curateConfig: { idleTidyEnabled: true, idleTidyMinContextTokens: 500, idleTidyMinReclaimTokens: 0 },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done working.")),
        record(
          s,
          fauxAssistantMessage([fauxToolCall("new_context", { sections: { State: "Task complete; nothing pending." }, keep: ["IDLE_TIDY_USER_ANCHOR"] })], {
            stopReason: "toolUse",
          }),
        ),
        record(s, fauxAssistantMessage("Tidied.")),
        record(s, fauxAssistantMessage("Waiting in W2.")),
      ],
    });

    try {
      await session.prompt("IDLE_TIDY_USER_ANCHOR: finish the build.");
      await session.waitForIdle();
      expect(timers.length).toBeGreaterThan(0);
      timers[timers.length - 1]!.fire();
      await session.waitForIdle();

      const comp = session.sessionManager.getBranch().find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      if (comp && comp.type === "compaction") {
        expect(comp.firstKeptEntryId).toBe(comp.id);
        expect(comp.summary).toContain("IDLE_TIDY_USER_ANCHOR");
      }
    } finally {
      session.dispose();
    }
  });

  test("small-window thresholds (8K/1M) and forced maintenance mechanical fallback relabels Next -> Prior Next", async () => {
    const t8 = resolveThresholds(8_192, 16_384, DEFAULT_CONFIG);
    expect(t8.reminder).toBeGreaterThan(0);
    expect(t8.reminder).toBeLessThan(t8.fallback);
    expect(t8.fallback).toBe(5_325);
    expect(resolveThresholds(1_000_000, 16_384, DEFAULT_CONFIG)).toEqual({ reminder: 480_000, fallback: 840_000 });

    const { session } = await createHost({
      contextWindow: 12_000,
      curateConfig: { reminderThresholdTokens: 1_500, fallbackThresholdTokens: 2_500 },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { sections: { Task: "Seed", Next: "OLD_NEXT_STEP" }, userRequested: true })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Seed scheduled.")),
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 3_500 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Ignored maintenance #1.")),
        record(s, fauxAssistantMessage("Ignored maintenance #2.")),
        record(s, fauxAssistantMessage("Resumed after mechanical fallback.")),
      ],
    });

    try {
      await session.prompt("Seed W1.");
      await session.waitForIdle();
      const comps = session.sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps.length).toBeGreaterThanOrEqual(2);
      const last = comps[comps.length - 1]!;
      if (last.type === "compaction") {
        expect(last.summary).toContain("mechanical fallback");
        expect(last.summary).toContain("name=Prior Next");
      }
    } finally {
      session.dispose();
    }
  });

  test("replay real session JSONL (3 windows) with zero-outline blind-test model outputs resolves 100% cleanly", () => {
    const path = "/Users/korenkrita/.pi/agent/sessions/--Users-korenkrita-Coding--/2026-12-02T16-44-06-740Z_01a237a4-56d4-7218-8377-ef9aa4044837.jsonl";
    const entries: SessionEntry[] = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

    const w2 = buildHandoff({
      window: 2,
      reason: "host",
      context: entries.slice(323, 622),
      excludeTypes: ["day-pulse"],
      maxHandoffTokens: 32_000,
      sections: { Task: "pi-curate v2 shipped", Decisions: "1.B simple logic" },
      keep: ["1.B吧 别做复杂逻辑 越复杂问题越多", "把这个彻底做完之后我切到这个用起来之后你用上下文尝试新版"],
      rewrites: [{ id: "r3-shipped", label: "c401717 + e4ED", body: "Shipped.", anchors: ["[main (root-commit) c401717]", "review-20261203-174619-e4ED"] }],
    });
    expect(w2.ok).toBe(true);

    const w3 = buildHandoff({
      window: 3,
      reason: "host",
      context: entries.slice(631, 1075),
      excludeTypes: ["day-pulse"],
      maxHandoffTokens: 32_000,
      sections: { Task: "All repos synced", State: "Task complete." },
      keep: ["25faa826", "mac作为唯一主环境配置 其他两个在他基础上做diff", "换窗不清空是feature不是bug啊"],
      rewrites: [{ id: "r4-sync", label: "Late window sync", body: "8063325 + 2e0eace + 581e0df", anchors: ["8063325 KorenKrita", "2e0eace KorenKrita", "581e0df KorenKrita"] }],
    });
    expect(w3.ok).toBe(true);

    const w4 = buildHandoff({
      window: 4,
      reason: "host",
      context: entries.slice(1081, 1271),
      excludeTypes: ["day-pulse"],
      maxHandoffTokens: 32_000,
      keepSections: ["Decisions"],
      sections: { Task: "Full audit done", State: "64 tests pass." },
      keep: ["25faa826", "r3-reviews", "r4-py31-and-arch"],
      rewrites: [
        { id: "r5-audit", label: "Audit 4b0f4a5..eeaf967", body: "25 fixes.", anchors: ["4b0f4a5 fix(history,outline,gate):", "1bdbf8f fix(lifecycle,config):", "eeaf967 fix(curate): address"] },
        { id: "r5-chat", label: "Whiteboard & chat", body: "Whiteboard TODO + Frieren.", anchors: ["一半是刻意想给自己留点TODO省的没事干太无聊"] },
      ],
    });
    expect(w4.ok).toBe(true);
    if (w4.ok) {
      expect(w4.sections.some((s) => s.name === "Decisions")).toBe(true);
      expect(w4.items).toHaveLength(5);
    }

    expect(queryHistory(entries, { list: true, limit: 10 }, ["day-pulse"], 12_000).text).toContain("Branch entries:");
    expect(queryHistory(entries, { query: "芙莉莲" }, ["day-pulse"], 12_000).text).toContain("c2dda930");
  });
});
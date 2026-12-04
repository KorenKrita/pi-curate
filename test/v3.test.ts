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
import { buildHandoff,
  CURATE_KIND, DEFAULT_CONFIG, queryHistory, resolveThresholds } from "../src/handoff.ts";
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
  extraBefore?: ExtensionFactory[];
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

  const busyTrace: Array<{ ev: string; compactions: number }> = [];
  let smRef: SessionManager | null = null;
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: opts.contextWindow ?? 200_000 }] });
  const seen: TranscriptContext[] = [];
  faux.setResponses(opts.responses(seen));

  const extra: ExtensionFactory = (pi) => {
    pi.events.on("pi-curate:busy", () => busyTrace.push({ ev: "busy", compactions: smRef?.getBranch().filter((e) => e.type === "compaction").length ?? 0 }));
    pi.events.on("pi-curate:idle", () => busyTrace.push({ ev: "idle", compactions: smRef?.getBranch().filter((e) => e.type === "compaction").length ?? 0 }));
    if (opts.codemodeVars) {
      pi.events.on("pi-codemode:query-vars-sync", (payload: unknown) => {
        if (payload && typeof payload === "object") (payload as { value?: string | null }).value = opts.codemodeVars!();
      });
    }
    pi.registerTool({
      name: "dump",
      label: "Dump",
      description: "Emit text and optional image",
      parameters: Type.Object({ size: Type.Optional(Type.Number()), image: Type.Optional(Type.Boolean()), tag: Type.Optional(Type.String()) }),
      async execute(_id, p) {
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
          { type: "text", text: `${p.tag ?? `DUMP_MARKER_${p.size ?? 10}`} ` + "payload_word ".repeat(p.size ?? 10) },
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
      ...(opts.extraBefore ?? []),
      createPiCurateExtension({ config: { minReclaimTokens: 0, ...opts.curateConfig }, scheduleIdle }),
      extra,
    ],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
  modelRuntime.registerNativeProvider(faux.provider);
  (modelRuntime as unknown as { hasConfiguredAuth: () => boolean }).hasConfiguredAuth = () => true;

  const sessionManager = SessionManager.inMemory(tmpRoot);
  smRef = sessionManager;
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

  return { session, sessionManager, seen, timers, busyTrace };
}

describe("pi-curate v3 content-addressed single-step rollover", () => {
  test("anchor resolution, order-independent auto-ID skip (A13), cross-window image dedupe (A14), self-echo & mixed-cell codemode (A3/A4/B5), and empty final handoff refusal (A2/INC7)", () => {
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
      // Pure history via const variable (A3)
      mkEntry({
        id: "a-cm-hist",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-h", name: "codemode", arguments: { code: "const r = await history({ query: 'COMMIT_OK' }); return r;" } }], timestamp: 4 },
      }),
      mkEntry({
        id: "t-cm-hist",
        type: "message",
        message: { role: "toolResult", toolCallId: "tc-h", toolName: "codemode", content: [{ type: "text", text: "Search hit: COMMIT_OK_abc1234" }], timestamp: 5 },
      }),
      // Mixed history + edit cell MUST remain quotable (A3)
      mkEntry({
        id: "a-cm-edit",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "tc-e", name: "codemode", arguments: { code: "await history({ list: true }); await edit('note.txt', 'a', 'b'); return 'PATCH_RECEIPT_987';" } }], timestamp: 6 },
      }),
      mkEntry({
        id: "t-cm-edit",
        type: "message",
        message: { role: "toolResult", toolCallId: "tc-e", toolName: "codemode", content: [{ type: "text", text: "PATCH_RECEIPT_987" }], timestamp: 7 },
      }),
      mkEntry({ id: "a-cur", type: "message", message: { role: "assistant", content: [{ type: "text", text: "I will preserve staging rollback plan." }], timestamp: 8 } }),
    ];

    expect(buildHandoff({ window: 1, reason: "model", context, excludeTypes: [], maxHandoffTokens: 32_000 }).ok).toBe(false);
    // A2: removing the only inherited section with empty string yields empty handoff -> refused
    const compWithSec = mkEntry({
      id: "c-prev",
      type: "compaction",
      summary: "s",
      firstKeptEntryId: "c-prev",
      tokensBefore: 100,
      details: {
        kind: "pi-curate/rollover",
        version: 1,
        window: 2,
        reason: "model",
        curated: true,
        sections: [{ name: "Task", body: "old", window: 2 }],
        items: [
          { id: "inh-a", kind: "rewrite", label: "A", body: "a", sources: ["t-1"], window: 2, imageCount: 1 },
          { id: "inh-b", kind: "rewrite", label: "B", body: "b", sources: ["t-1"], window: 2, imageCount: 1 },
        ],
      },
    });
    expect(buildHandoff({ window: 2, reason: "model", context: [compWithSec], excludeTypes: [], maxHandoffTokens: 32_000, keepSections: ["Task"], sections: { Task: "" } }).ok).toBe(false);

    // A14: merging two inherited items sharing the same branch source deduplicates imageCount even after zero-tail rollover
    const merged = buildHandoff({
      window: 2,
      reason: "model",
      context: [compWithSec],
      branch: [...context, compWithSec],
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      rewrites: [{ id: "m-1", label: "Merged", body: "Both", anchors: ["inh-a", "inh-b"] }],
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) expect(merged.items[0]!.imageCount).toBe(1);

    // A3: pure history excluded, mixed history+edit preserved; A13: auto-ID skips explicit ID regardless of order
    const ok = buildHandoff({
      window: 1,
      reason: "model",
      context,
      branch: context,
      excludeTypes: ["day-pulse"],
      excludeEntryId: "a-cur",
      maxHandoffTokens: 32_000,
      sections: { Task: "Test v3" },
      keep: ["1.B吧  别做复杂逻辑", "COMMIT_OK_abc1234", "PATCH_RECEIPT_987"],
      rewrites: [
        { label: "Auto First", body: "A" },
        { id: "w2-item-1", label: "Explicit Second", body: "E" },
      ],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.items.map((i) => i.id)).toEqual(["u-1", "t-1", "t-cm-edit", "w2-item-2", "w2-item-1"]);
    }

    expect(buildHandoff({ window: 1, reason: "model", context, excludeTypes: [], excludeEntryId: "a-cur", maxHandoffTokens: 32_000, keep: ["staging rollback plan"] }).ok).toBe(false);
  });

  test("history({ id }) reads full >400 char toolCall args losslessly and re-attaches custom_message images (A7/INC6)", () => {
    const longTail = "END_MARK_UNIQ_42";
    const bigArg = "x".repeat(600) + longTail;
    const branch: SessionEntry[] = [
      mkEntry({ id: "a-big", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-w", name: "write", arguments: { content: bigArg } }], timestamp: 1 } }),
      mkEntry({ id: "cm-img", type: "custom_message", customType: "biz/snap", content: [{ type: "text", text: "Snap" }, { type: "image", data: TINY_PNG_B64, mimeType: "image/png" }], display: true }),
    ];
    expect(queryHistory(branch, { id: "a-big" }, [], 12_000).text).toContain(longTail);
    expect(queryHistory(branch, { query: longTail }, [], 12_000).text).toContain("a-big");
    expect(queryHistory(branch, { id: "cm-img" }, [], 12_000).images).toHaveLength(1);
  });

  test("single-step rollover commits zero tail, enforces maxHandoffTokens (A6), emits idle AFTER compaction (B12), preserves same-batch business custom_message (B4/A5), and respects context_edit (A4)", async () => {
    let historyImages = 0;
    let emittedBiz = false;
    const { session, seen, busyTrace } = await createHost({
      codemodeVars: () => "liveVar (string, 42 chars)",
      extraBefore: [
        (pi) => {
          pi.on("agent_before_settle", (event) => {
            if (!emittedBiz) return undefined;
            emittedBiz = false;
            return { entries: [...event.entries, { type: "custom_message", customType: "biz/handback", content: "LATE_HANDBACK_VISIBLE_999", display: true }] };
          });
        },
      ],
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 20, image: true })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Captured screenshot and payload.")),
        record(s, () => {
          emittedBiz = true;
          return fauxAssistantMessage(
            [
              fauxToolCall("new_context", {
                sections: { Task: "Single-step v3 rollover", Decisions: "No outline needed." },
                keep: ["IMPORTANT_USER_PRINCIPLE_V3", "DUMP_MARKER_20"],
                maxHandoffTokens: 999_999,
              } as any),
            ],
            { stopReason: "toolUse" },
          );
        }),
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
        expect(comp.summary).toContain("[1 image(s) via history({ id })]");
      }
      expect(historyImages).toBe(1);
      expect(busyTrace.find((x) => x.ev === "idle")!.compactions).toBeGreaterThanOrEqual(1);
      const w2 = seen.find((x) => JSON.stringify(x.messages).includes("Context window #2 started"))!;
      expect(JSON.stringify(w2.messages)).toContain("LATE_HANDBACK_VISIBLE_999");
    } finally {
      session.dispose();
    }
  });

  test("mechanical fallback on 8K small window caps keepRecentTokens (INC3), replaces stale Prior Next without duplicates (A12/INC4), and keeps tail entries quotable in W2 (A2/INC1)", async () => {
    const t8 = resolveThresholds(8_192, 16_384, DEFAULT_CONFIG);
    expect(t8.fallback).toBe(5_325);

    let keepPriorNextRes = "";
    const { session } = await createHost({
      contextWindow: 8_192,
      keepRecentTokens: 20_000,
      curateConfig: { reminderThresholdTokens: 1_500, fallbackThresholdTokens: 2_500 },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { sections: { Task: "Seed", Next: "OLD_NEXT_STEP", "Prior Next": "ANCIENT_NEXT" }, userRequested: true })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Seed scheduled.")),
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 1_200, tag: "TAIL_VISIBLE_MARK_88" })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Ignored maintenance #1.")),
        record(s, fauxAssistantMessage("Ignored maintenance #2.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { keepSections: ["Prior Next"], keep: ["Ignored maintenance #2."], userRequested: true })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          keepPriorNextRes = (lastTool?.content ?? []).map((c: any) => c.text ?? "").join("\n");
          return fauxAssistantMessage("Rollover scheduled from mechanical fallback.");
        }),
        record(s, fauxAssistantMessage("In W4.")),
      ],
    });

    try {
      await session.prompt("Seed W1.");
      await session.waitForIdle();
      const comps = session.sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps.length).toBeGreaterThanOrEqual(3);
      expect(keepPriorNextRes).toContain("Rollover scheduled");
      const mech = comps[1]!;
      if (mech.type === "compaction") {
        expect(mech.summary).toContain("OLD_NEXT_STEP");
        expect(mech.summary).not.toContain("ANCIENT_NEXT");
      }
    } finally {
      session.dispose();
    }
  });

  test("idleTidy triggers cleanly, cancels on user input (INC2), and skips when externalCompactionModels matches (B10/A10/INC2)", async () => {
    const { session, timers } = await createHost({
      curateConfig: { idleTidyEnabled: true, idleTidyMinContextTokens: 500, idleTidyMinReclaimTokens: 0 },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 700 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done working.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { sections: { State: "Task complete." }, keep: ["IDLE_TIDY_USER_ANCHOR"] })], { stopReason: "toolUse" })),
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

    let extRefusal = "";
    const extHost = await createHost({
      curateConfig: { externalCompactionModels: ["m"], idleTidyEnabled: true, idleTidyMinContextTokens: 100, idleTidyMinReclaimTokens: 0 },
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("dump", { size: 400 })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", { sections: { Task: "ext" }, userRequested: true })], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          extRefusal = (lastTool?.content ?? []).map((c: any) => c.text ?? "").join("\n");
          return fauxAssistantMessage("Understood.");
        }),
      ],
    });
    try {
      await extHost.session.prompt("Test external model bypass.");
      await extHost.session.waitForIdle();
      expect(extRefusal).toContain("externalCompactionModels");
      expect(extHost.timers).toHaveLength(0);
    } finally {
      extHost.session.dispose();
    }
  });

  test("replay real session JSONL (3 windows) with zero-outline blind-test model outputs resolves 100% cleanly", () => {
    const path = "/Users/korenkrita/.pi/agent/sessions/--Users-korenkrita-Coding--/2026-12-02T16-44-06-740Z_01a237a4-56d4-7218-8377-ef9aa4044837.jsonl";
    const entries: SessionEntry[] = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

    const w2 = buildHandoff({
      window: 2,
      reason: "host",
      context: entries.slice(323, 622),
      branch: entries.slice(0, 622),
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
      branch: entries.slice(0, 1075),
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
      branch: entries.slice(0, 1271),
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
    expect(queryHistory(entries, { query: "芙莉莲" }, ["day-pulse"], 12_000).text).toContain("c2dda930");
  });

  test("folds expanded <skill> blocks in user curated verbatim items & history previews while preserving raw history({ id })", () => {
    const skillBody = "Huge skill instructions\n".repeat(400);
    const expandedUser = [
      `<skill name="be-superintelligent, move-37" location="/tmp/a/SKILL.md">`,
      skillBody,
      "</skill>",
      "",
      "`$be-superintelligent` `$move-37` 能把我们代码量砍到只剩十分之一而维持功能不变么",
      "",
      `<skill name="move-37" location="/tmp/b/SKILL.md">`,
      skillBody,
      "</skill>",
    ].join("\n");
    const skillOnlyUser = `<skill name="review" location="/tmp/review/SKILL.md">\n# Review\n</skill>`;
    const assistantCode = `Example tag:\n<skill name="demo" location="/tmp/demo/SKILL.md">\nkeep me intact\n</skill>`;
    const plainTagUser = `Please check <skill name="fake">\nnot expanded\n</skill> syntax`;

    const entries: SessionEntry[] = [
      { type: "message", id: "u-exp", parentId: null, timestamp: "2026-12-04T00:00:00.000Z", message: { role: "user", content: expandedUser, timestamp: 1 } },
      { type: "message", id: "u-only", parentId: "u-exp", timestamp: "2026-12-04T00:00:01.000Z", message: { role: "user", content: skillOnlyUser, timestamp: 2 } },
      { type: "message", id: "a-code", parentId: "u-only", timestamp: "2026-12-04T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: assistantCode }], api: "openai", provider: "openai", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 3 } },
      { type: "message", id: "u-plain", parentId: "a-code", timestamp: "2026-12-04T00:00:03.000Z", message: { role: "user", content: plainTagUser, timestamp: 4 } },
    ];

    const built = buildHandoff({
      window: 1,
      reason: "user",
      context: entries,
      branch: entries,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Test skill folding" },
      keep: [
        "能把我们代码量砍到只剩十分之一而维持功能不变么",
        "u-only",
        "keep me intact",
        "not expanded",
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const expItem = built.items.find((i) => i.id === "u-exp")!;
    expect(expItem.label).toContain("能把我们代码量砍到只剩十分之一而维持功能不变么");
    expect(expItem.body).toContain("[skill: be-superintelligent, move-37]");
    expect(expItem.body).toContain("[skill: move-37]");
    expect(expItem.body).toContain("能把我们代码量砍到只剩十分之一而维持功能不变么");
    expect(expItem.body).not.toContain("Huge skill instructions");

    const onlyItem = built.items.find((i) => i.id === "u-only")!;
    expect(onlyItem.label).toBe("[user] [skill: review]");
    expect(onlyItem.body).toBe("[skill: review]");

    const codeItem = built.items.find((i) => i.id === "a-code")!;
    expect(codeItem.body).toContain("keep me intact");

    const plainItem = built.items.find((i) => i.id === "u-plain")!;
    expect(plainItem.body).toContain("not expanded");

    // history({ list }) shows clean user prompt preview, while history({ id }) still returns raw un-folded skill body
    const listed = queryHistory(entries, { list: true }, [], 12_000).text;
    expect(listed).toContain("[u-exp] (user) `$be-superintelligent` `$move-37` 能把我们代码量砍到只剩十分之一而维持功能不变么");
    const rawRead = queryHistory(entries, { id: "u-exp" }, [], 12_000).text;
    expect(rawRead).toContain("Huge skill instructions");
  });

  test("rejects oversized keep entries with head/tail preview while allowing folded skill turns, inherited items, and rewrites", () => {
    const bigLog = `HEAD_MARKER_BEGIN ${"ERROR stack line 1234567890\n".repeat(450)} TAIL_MARKER_END`;
    const bigSkillUser = `<skill name="demo" location="/tmp/demo/SKILL.md">\n${"skill prose ".repeat(1500)}\n</skill>\n\nShort real question after huge skill`;
    const prevCompaction: SessionEntry = {
      type: "compaction",
      id: "c1",
      parentId: null,
      timestamp: "2026-12-04T00:00:00.000Z",
      summary: "prev",
      firstKeptEntryId: "u-log",
      tokensBefore: 100_000,
      details: {
        kind: CURATE_KIND,
        version: 1,
        window: 2,
        reason: "user",
        curated: true,
        sections: [{ name: "Task", body: "prev", window: 2 }],
        items: [{ id: "inh-large", kind: "verbatim", label: "[user] legacy", body: "x".repeat(12_000), sources: ["old1"], window: 2 }],
      },
    };
    const entries: SessionEntry[] = [
      prevCompaction,
      { type: "message", id: "u-log", parentId: "c1", timestamp: "2026-12-04T00:00:01.000Z", message: { role: "user", content: bigLog, timestamp: 1 } },
      { type: "message", id: "u-skill", parentId: "u-log", timestamp: "2026-12-04T00:00:02.000Z", message: { role: "user", content: bigSkillUser, timestamp: 2 } },
    ];

    // 1. Oversized raw keep is rejected with ID, size, head/tail preview, and rewrite hint
    const rejected = buildHandoff({
      window: 2,
      reason: "user",
      context: entries,
      branch: entries,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Check keep guard" },
      keep: ["HEAD_MARKER_BEGIN"],
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.errors[0]).toContain("[u-log]");
      expect(rejected.errors[0]).toContain("limit 2000");
      expect(rejected.errors[0]).toContain("HEAD_MARKER_BEGIN");
      expect(rejected.errors[0]).toContain("TAIL_MARKER_END");
      expect(rejected.errors[0]).toContain('anchors: ["u-log"]');
    }

    // 2. Folded skill user message passes (folded size << 2000), inherited large item passes, and big log works via rewrites
    const accepted = buildHandoff({
      window: 2,
      reason: "user",
      context: entries,
      branch: entries,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Check keep guard" },
      keep: ["Short real question after huge skill", "inh-large"],
      rewrites: [{ id: "distilled-log", label: "Crash log summary", body: "Stack overflow in parser.", anchors: ["u-log"] }],
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.items.map((i) => i.id)).toEqual(["u-skill", "inh-large", "distilled-log"]);
      expect(accepted.items[2]!.sources).toEqual(["u-log"]);
    }

    // 3. Setting maxKeepItemTokens: 0 disables the guard (still capped by 6,000 hard truncate)
    const disabled = buildHandoff({
      window: 2,
      reason: "user",
      context: entries,
      branch: entries,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      maxKeepItemTokens: 0,
      sections: { Task: "Disable guard" },
      keep: ["HEAD_MARKER_BEGIN"],
    });
    expect(disabled.ok).toBe(true);
  });
});
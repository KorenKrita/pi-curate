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
  CURATE_KIND, DEFAULT_CONFIG, firstLine, fitItemsAndRender, queryHistory, renderSummary, resolveThresholds } from "../src/handoff.ts";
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
  extraAfter?: ExtensionFactory[];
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
      ...(opts.extraAfter ?? []),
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

    // Dropping the only human user entry while keeping nothing else still refuses an empty handoff (A2/INC7)
    expect(buildHandoff({ window: 1, reason: "model", context, excludeTypes: [], maxHandoffTokens: 32_000, dropUserItems: ["u-1"] }).ok).toBe(false);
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
        { label: "Auto First", body: "A", anchors: ["u-1"] },
        { id: "w1-item-1", label: "Explicit Second", body: "E", anchors: ["u-1"] },
      ],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.items.map((i) => i.id)).toEqual(["u-1", "t-1", "t-cm-edit", "w1-item-2", "w1-item-1"]);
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
              }),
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
    expect(expItem.label).toBe("[user]");
    expect(expItem.body).toContain("[skill: be-superintelligent, move-37]");
    expect(expItem.body).toContain("[skill: move-37]");
    expect(expItem.body).toContain("能把我们代码量砍到只剩十分之一而维持功能不变么");
    expect(expItem.body).not.toContain("Huge skill instructions");

    const onlyItem = built.items.find((i) => i.id === "u-only")!;
    expect(onlyItem.label).toBe("[user]");
    expect(onlyItem.body).toBe("[skill: review]");

    const codeItem = built.items.find((i) => i.id === "a-code")!;
    expect(codeItem.body).toContain("keep me intact");

    const plainItem = built.items.find((i) => i.id === "u-plain")!;
    expect(plainItem.body).toContain("not expanded");

    // history({ list }) shows clean user prompt preview, while history({ id }) still returns raw un-folded skill body
    const listed = queryHistory(entries, { list: true }, [], 12_000).text;
    expect(listed).toContain("[u-exp] (w1 user) `$be-superintelligent` `$move-37` 能把我们代码量砍到只剩十分之一而维持功能不变么");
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
      expect(rejected.errors[0]).toContain('targets: ["u-log"]');
    }

    // 2. Folded skill user message auto-passes (folded size << 2000), inherited large item passes, and big user log works via replaceUserItems
    const accepted = buildHandoff({
      window: 2,
      reason: "user",
      context: entries,
      branch: entries,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Check keep guard" },
      keep: ["Short real question after huge skill", "inh-large"],
      replaceUserItems: [{ id: "distilled-log", label: "Crash log summary", body: "Stack overflow in parser.", targets: ["u-log"] }],
    });
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      // u-log preceded u-skill in entries, so its replacement stays in place chronologically.
      expect(accepted.items.map((i) => i.id)).toEqual(["inh-large", "distilled-log", "u-skill"]);
      expect(accepted.items[1]!.sources).toEqual(["u-log"]);
      expect(accepted.items[1]!.userCarry).toBe(true);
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

  test("matches folded [skill: ...] anchors, allows fallback truncation, enforces rewrite anchors & old-window IDs, and hardens history()", () => {
    const bigLog = `FALLBACK_LOG_HEAD ${"line_of_stack_trace ".repeat(700)} FALLBACK_LOG_TAIL`;
    const skillTurn = `<skill name="ego-browser" location="/tmp/ego/SKILL.md">\nlong docs\n</skill>\n\nOpen the page`;
    const hiddenImg = mkEntry({
      id: "u-hidden",
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "TOP_SECRET_OMITTED" }, { type: "image", data: TINY_PNG_B64, mimeType: "image/png" }], timestamp: 1 },
    });
    const w1Bash = mkEntry({
      id: "b-1",
      type: "message",
      message: { role: "bashExecution", command: "git status", output: "On branch main\nBASH_UNIQUE_TOKEN_77", timestamp: 2 },
    });
    const w1ImgLong = mkEntry({
      id: "u-img-long",
      type: "message",
      message: { role: "user", content: [{ type: "text", text: "A".repeat(200) + "NEEDLE_MID_99" + "B".repeat(200) }, { type: "image", data: TINY_PNG_B64, mimeType: "image/png" }], timestamp: 3 },
    });
    const comp = mkEntry({
      id: "c-2",
      type: "compaction",
      summary: "W2",
      firstKeptEntryId: null,
      tokensBefore: 50_000,
      details: { kind: CURATE_KIND, version: 1, window: 2, reason: "user", curated: true, sections: [], items: [] },
    });
    const omitEdit = mkEntry({ id: "ce-1", type: "context_edit", targetId: "u-hidden", replacement: null });
    const dupEntries = Array.from({ length: 6 }, (_, i) =>
      mkEntry({ id: `u-dup-${i}`, type: "message", message: { role: "user", content: `REPEATED_TOKEN item ${i}`, timestamp: 10 + i } }),
    );
    const w2Skill = mkEntry({ id: "u-sk", type: "message", message: { role: "user", content: skillTurn, timestamp: 20 } });
    const w2Big = mkEntry({ id: "u-big", type: "message", message: { role: "user", content: bigLog, timestamp: 21 } });
    const histCall = mkEntry({
      id: "a-hist",
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-h", name: "history", arguments: { query: "BASH_UNIQUE_TOKEN_77" } }], timestamp: 22 },
    });
    const histRes = mkEntry({
      id: "t-hist",
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-h", toolName: "history", content: [{ type: "text", text: "BASH_UNIQUE_TOKEN_77" }], isError: false, timestamp: 23 },
    });

    const branch: SessionEntry[] = [hiddenImg, w1Bash, w1ImgLong, comp, omitEdit, ...dupEntries, w2Skill, w2Big, histCall, histRes];
    const w2Ctx: SessionEntry[] = [comp, ...dupEntries, w2Skill, w2Big, histCall, histRes];

    // 1. Folded [skill: ego-browser] anchor resolves cleanly, old-window readable ID works in rewrites, oversized u-big dropped via dropUserItems, and summary carries historical-note banner
    const ok = buildHandoff({
      window: 2,
      reason: "user",
      context: w2Ctx,
      branch,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Verify fixes" },
      keep: ["[skill: ego-browser]"],
      dropUserItems: ["u-big"],
      rewrites: [
        { id: "from-w1", label: "Bash from W1", body: "Checked main branch.", anchors: ["b-1"] },
      ],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.items.some((i) => i.id === "u-sk" && i.userCarry)).toBe(true);
      expect(ok.items.some((i) => i.id === "u-big")).toBe(false);
      const fromW1 = ok.items.find((i) => i.id === "from-w1")!;
      expect(fromW1.sources).toEqual(["b-1"]);
      expect(fromW1.userCarry).toBeUndefined();
      expect(ok.summary).toContain("Historical evidence and notes only");
    }

    // 2. Rewrites reject missing anchors & >5 ambiguous matches (no silent slicing)
    const badRw = buildHandoff({
      window: 2,
      reason: "user",
      context: w2Ctx,
      branch,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      rewrites: [
        { label: "Unbacked", body: "Just a note" },
        { label: "Too many", body: "Matches 6", anchors: ["REPEATED_TOKEN"] },
      ],
    });
    expect(badRw.ok).toBe(false);
    if (!badRw.ok) {
      expect(badRw.errors.some((e) => e.includes("requires at least one anchor"))).toBe(true);
      expect(badRw.errors.some((e) => e.includes("matched 6 entries"))).toBe(true);
    }

    // 3. Under reason: "fallback", oversized keep truncates instead of failing the handoff
    const fb = buildHandoff({
      window: 2,
      reason: "fallback",
      context: w2Ctx,
      branch,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Forced rollover" },
      keep: ["FALLBACK_LOG_HEAD"],
    });
    expect(fb.ok).toBe(true);
    if (fb.ok) expect(fb.items.find((i) => i.id === "u-big")!.body).toContain("truncated under forced rollover");

    // 4. queryHistory honors context_edit(null), reads bashExecution, attaches images only on offset 0, defaults newest, filters window, excludes history echoes, and shows match-centered snippets
    const hiddenRead = queryHistory(branch, { id: "u-hidden" }, [], 12_000);
    expect(hiddenRead.text).toContain("not found");
    expect(hiddenRead.images).toHaveLength(0);
    expect(queryHistory(branch, { query: "TOP_SECRET_OMITTED" }, [], 12_000).text).toContain("0 hit(s)");

    const bashRead = queryHistory(branch, { id: "b-1" }, [], 12_000);
    expect(bashRead.text).toContain("(bash)");
    expect(bashRead.text).toContain("BASH_UNIQUE_TOKEN_77");

    const bashSearch = queryHistory(branch, { query: "BASH_UNIQUE_TOKEN_77" }, [], 12_000).text;
    expect(bashSearch).toContain("1 hit(s)");
    expect(bashSearch).toContain("[b-1] (w1 bash)");
    expect(bashSearch).not.toContain("t-hist");

    const page1 = queryHistory(branch, { id: "u-img-long", offset: 0 }, [], 100);
    const page2 = queryHistory(branch, { id: "u-img-long", offset: 100 }, [], 100);
    expect(page1.images).toHaveLength(1);
    expect(page2.images).toHaveLength(0);

    const midSearch = queryHistory(branch, { query: "NEEDLE_MID_99" }, [], 12_000).text;
    expect(midSearch).toContain("NEEDLE_MID_99");

    const w1Only = queryHistory(branch, { list: true, window: 1 }, [], 12_000).text;
    expect(w1Only).toContain("[window #1]");
    expect(w1Only).toContain("[u-img-long] (w1 user)");
    expect(w1Only).not.toContain("u-sk");
    // newest-first ordering puts u-img-long before b-1
    expect(w1Only.indexOf("u-img-long")).toBeLessThan(w1Only.indexOf("b-1"));
  });

  test("preserves sibling systemPrompt sections, blocks duplicate scheduled rollovers, suppresses maintenance when scheduled, rewinds cut past late user+delayed toolResult, and keeps active maintenance visible", async () => {
    let dupRefusal = "";
    const otherSectionExt: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", (event) => {
        const opts = (event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions;
        if (opts) opts.sections = { ...opts.sections, sibling_ext: "<sibling_ext>SIBLING_SECTION_OK</sibling_ext>" };
      });
    };

    // Part 1: Sibling systemPrompt section survival (registered AFTER pi-curate too), duplicate new_context refusal, and no maintenance override when scheduled above hard threshold
    const host1 = await createHost({
      contextWindow: 8_000,
      extraAfter: [otherSectionExt],
      curateConfig: { fallbackThresholdTokens: 100, reminderThresholdTokens: 50, minReclaimTokens: 0 },
      responses: (seen) => [
        record(seen, fauxAssistantMessage([
          fauxToolCall("new_context", { userRequested: true, sections: { Task: "Scheduled cleanly" } }),
        ])),
        record(seen, fauxAssistantMessage([
          fauxToolCall("new_context", { userRequested: true, sections: { Task: "Duplicate attempt" } }),
        ])),
        record(seen, (ctx) => {
          const dupMsg = ctx.messages.find((m) => m.role === "toolResult" && m.toolName === "new_context" && JSON.stringify(m.content).includes("already scheduled"));
          if (dupMsg) dupRefusal = JSON.stringify(dupMsg.content);
          return fauxAssistantMessage("Wrapping turn before commit.");
        }),
        record(seen, fauxAssistantMessage("Resumed in W2.")),
      ],
    });
    try {
      await host1.session.prompt("Trigger user rollover even over fallback threshold.");
      await host1.session.waitForIdle();
      const firstSys = JSON.stringify(host1.seen[0]?.messages.filter((m) => m.role === "system") ?? []);
      expect(firstSys).toContain("<sibling_ext>SIBLING_SECTION_OK</sibling_ext>");
      expect(firstSys).toContain("<pi_curate>");
      expect(dupRefusal).toContain("already scheduled");
      const branch = host1.sessionManager.getBranch();
      const w1Maint = branch.filter((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance" && (e.details as { window?: number } | undefined)?.window === 1);
      expect(w1Maint).toHaveLength(0);
      const cont = branch.find((e) => e.type === "custom_message" && e.customType === "pi-curate/continue");
      expect(cont && cont.type === "custom_message" ? String(cont.content) : "").toContain("Resume only unfinished user-requested work");
    } finally {
      host1.session.dispose();
    }

    // Part 2: Late user message followed by a delayed toolResult whose owner precedes the user message must rewind cut to owner (no orphan)
    let sm2: SessionManager | null = null;
    let delayedOwnerId: string | null = null;
    let injectedLateUser = false;
    const host2 = await createHost({
      responses: (seen) => [
        record(seen, fauxAssistantMessage([
          fauxToolCall("new_context", { userRequested: true, sections: { Task: "Cut safety" } }),
          fauxToolCall("dump", { tag: "DELAYED_SIBLING_TOOL", size: 5 }),
        ])),
        record(seen, fauxAssistantMessage("Closing turn.")),
        record(seen, fauxAssistantMessage("Window 2 ok.")),
      ],
      extraAfter: [
        (pi) => {
          pi.on("tool_execution_end", (ev, ctx) => {
            if (ev.toolName === "new_context" && !injectedLateUser) {
              injectedLateUser = true;
              const lastA = [...ctx.sessionManager.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant");
              if (lastA) delayedOwnerId = lastA.id;
              // Simulate a late user message appended AFTER new_context scheduled but BEFORE sibling dump's toolResult
              sm2?.appendMessage({ role: "user", content: "Late user message before delayed toolResult", timestamp: Date.now() });
            }
          });
        },
      ],
    });
    sm2 = host2.sessionManager;
    try {
      await host2.session.prompt("Test orphan prevention.");
      await host2.session.waitForIdle();
      const branch = host2.sessionManager.getBranch();
      const comp = branch.find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      expect(delayedOwnerId).toBeTruthy();
      expect(comp && comp.type === "compaction" && comp.firstKeptEntryId).toBeTruthy();
      if (comp && comp.type === "compaction" && comp.firstKeptEntryId) {
        const cutIdx = branch.findIndex((e) => e.id === comp.firstKeptEntryId);
        const compIdx = branch.findIndex((e) => e.id === comp.id);
        const kept = branch.slice(cutIdx, compIdx);
        expect(kept.some((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "dump")).toBe(true);
        expect(kept.some((e) => e.id === delayedOwnerId)).toBe(true);
      }
    } finally {
      host2.session.dispose();
    }

    // Part 3: Active maintenance message remains visible even when followed by another custom message in context
    const trailingNoteExt: ExtensionFactory = (pi) => {
      pi.on("turn_end", (event) => {
        if (event.entries.some((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance")) {
          return {
            entries: [...event.entries, { type: "custom_message", customType: "biz/trailing", content: "Trailing note after maintenance", display: true }],
          };
        }
        return undefined;
      });
    };
    const host3 = await createHost({
      contextWindow: 8_000,
      extraAfter: [trailingNoteExt],
      curateConfig: { fallbackThresholdTokens: 50, reminderThresholdTokens: 20, minReclaimTokens: 0 },
      responses: (seen) => [
        record(seen, fauxAssistantMessage("Normal reply exceeding tiny threshold.")),
        record(seen, fauxAssistantMessage([
          fauxToolCall("new_context", { sections: { Task: "Answered maintenance #1" } }),
        ])),
        record(seen, fauxAssistantMessage("Done.")),
        record(seen, fauxAssistantMessage("W2 ready.")),
      ],
    });
    try {
      await host3.session.prompt("Push over 50 tokens: " + "word ".repeat(80));
      await host3.session.waitForIdle();
      const turn2Msgs = JSON.stringify(host3.seen[1]?.messages ?? []);
      expect(turn2Msgs).toContain("Trailing note after maintenance");
      expect(turn2Msgs).toContain("Forced rollover limit reached");
    } finally {
      host3.session.dispose();
    }
  });

  test("fixes review VIGI findings: single <pi_curate> tag (B1), short multiline matchSnippet & native compaction window numbering (B12), hidden inherited item suppression (B8), sections-only banner (B2), tiny fallback budget non-empty (B11), budget breakdown, and post-schedule turn_end context_edit invalidation (INC1)", async () => {
    // B12: short multiline bash matchSnippet + multiple native compactions window alignment
    const nativeBranch: SessionEntry[] = [
      mkEntry({ id: "b-short", type: "message", message: { role: "bashExecution", command: "git status", output: "On branch main", timestamp: 1 } }),
      mkEntry({ id: "nc-1", type: "compaction", summary: "native 1", firstKeptEntryId: null, tokensBefore: 1000 }),
      mkEntry({ id: "nc-2", type: "compaction", summary: "native 2", firstKeptEntryId: null, tokensBefore: 1000 }),
      mkEntry({ id: "u-w3", type: "message", message: { role: "user", content: "Post second native checkpoint", timestamp: 2 } }),
    ];
    const shortHit = queryHistory(nativeBranch, { query: "On branch main" }, [], 12_000).text;
    expect(shortHit).toContain("$ git status On branch main");
    const w3Hit = queryHistory(nativeBranch, { query: "Post second", window: 3 }, [], 12_000).text;
    expect(w3Hit).toContain("[u-w3] (w3 user)");

    // B8: inherited item whose backing source is hidden by context_edit(null) must not propagate
    const w1Secret = mkEntry({ id: "u-sec", type: "message", message: { role: "user", content: "SECRET_PHRASE_XYZ", timestamp: 1 } });
    const compWithSec = mkEntry({
      id: "c-sec",
      type: "compaction",
      summary: "W2",
      firstKeptEntryId: null,
      tokensBefore: 10_000,
      details: {
        kind: CURATE_KIND,
        version: 1,
        window: 2,
        reason: "user",
        curated: true,
        sections: [{ name: "Task", body: "Keep going", window: 2 }],
        items: [{ id: "u-sec", kind: "verbatim", label: "[user] SECRET", body: "SECRET_PHRASE_XYZ", sources: ["u-sec"], window: 2 }],
      },
    });
    const hideSec = mkEntry({ id: "ce-hide", type: "context_edit", targetId: "u-sec", replacement: null });
    const hideRes = buildHandoff({
      window: 2,
      reason: "user",
      context: [compWithSec],
      branch: [w1Secret, compWithSec, hideSec],
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      keepSections: ["Task"],
      keep: ["u-sec"],
    });
    expect(hideRes.ok).toBe(false);

    // B2: sections-only handoff still includes historical-notes banner; budget error includes largest breakdown
    const secOnly = buildHandoff({
      window: 2,
      reason: "user",
      context: [compWithSec],
      branch: [compWithSec],
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Only section" },
    });
    expect(secOnly.ok).toBe(true);
    if (secOnly.ok) expect(secOnly.summary).toContain("Historical handoff notes only");

    const overBudget = buildHandoff({
      window: 2,
      reason: "user",
      context: [compWithSec],
      branch: [compWithSec],
      excludeTypes: [],
      maxHandoffTokens: 1_024,
      sections: { HugeState: "word ".repeat(1_600), SmallTask: "tiny" },
    });
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) expect(overBudget.errors[0]).toContain("section:HugeState");

    // B11: tiny fallback keep budget still preserves non-empty truncated text
    const tinyFb = buildHandoff({
      window: 1,
      reason: "fallback",
      context: [w1Secret],
      branch: [w1Secret],
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      maxKeepItemTokens: 16,
      sections: { Task: "Tiny" },
      keep: ["SECRET_PHRASE_XYZ"],
    });
    expect(tinyFb.ok).toBe(true);
    if (tinyFb.ok) expect(tinyFb.items[0]!.body.length).toBeGreaterThan(0);

    // B1 & INC1: single <pi_curate> wrapper in structured system prompt + turn_end context_edit invalidates pending settle commit
    let targetUserId: string | null = null;
    const hideOnTurnEnd: ExtensionFactory = (pi) => {
      let emitted = false;
      pi.on("turn_end", (event, ctx) => {
        if (!emitted && targetUserId && ctx.sessionManager.getBranch().some((e) => e.id === targetUserId)) {
          emitted = true;
          return { entries: [...event.entries, { type: "context_edit", targetId: targetUserId, replacement: null }] };
        }
        return undefined;
      });
    };
    const host = await createHost({
      extraAfter: [hideOnTurnEnd],
      responses: (seen) => [
        record(seen, (ctx) => {
          const u = host.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "user");
          if (u) targetUserId = u.id;
          void ctx;
          return fauxAssistantMessage([
            fauxToolCall("new_context", { userRequested: true, sections: { Task: "Keep receipt" }, keep: ["RECEIPT_FOR_TURN_END_HIDE"] }),
          ]);
        }),
        record(seen, fauxAssistantMessage("Turn finished after scheduling.")),
      ],
    });
    try {
      await host.session.prompt("RECEIPT_FOR_TURN_END_HIDE please keep me.");
      await host.session.waitForIdle();
      const firstSys = JSON.stringify(host.seen[0]?.messages.filter((m) => m.role === "system") ?? []);
      expect(firstSys.match(/<pi_curate>/g)?.length ?? 0).toBe(1);
      expect(firstSys.match(/<\/pi_curate>/g)?.length ?? 0).toBe(1);
      const branch = host.sessionManager.getBranch();
      expect(branch.some((e) => e.type === "context_edit" && e.targetId === targetUserId)).toBe(true);
      expect(branch.some((e) => e.type === "compaction")).toBe(false);
    } finally {
      host.session.dispose();
    }
  });

  test("Route 1 final 7-field API + zgRt closures: 3-window snowball, T3 question wake exclusion, dedicated exact-match user resolver ('3'), non-user target rejection, earlier-window anchor in replaceUserItems, top-of-summary omission notice, legacy upgrade, and empty/legacy-key refusal", async () => {
    const uRule = mkEntry({ id: "u-rule", type: "message", message: { role: "user", content: "Never push directly to main branch.", timestamp: 1 } });
    const aOpts = mkEntry({ id: "a-opts", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Choose: 1) wait, 2) revert, 3) commit branch & run replay." }], timestamp: 2 } });
    const uPick = mkEntry({ id: "u-pick", type: "message", message: { role: "user", content: "3", timestamp: 3 } });
    const uChat = mkEntry({ id: "u-chat", type: "message", message: { role: "user", content: "haha ok thanks", timestamp: 4 } });
    const uMach1 = mkEntry({ id: "u-m1", type: "message", message: { role: "user", content: "Delegated task node:abc [completed]:\nHuge subagent report", timestamp: 5 } });
    const uMach2 = mkEntry({ id: "u-m2", type: "message", message: { role: "user", content: "[T3 Code: scheduled task \"x\" sent this prompt, not the user]", timestamp: 6 } });
    const uMach3 = mkEntry({ id: "u-m3", type: "message", message: { role: "user", content: "Background job deadbeef [cmd] finished (exit_code=0)", timestamp: 7 } });
    // Real T3 DelegatedTaskQuestionReactor wakeParent message (B1/B2/B11)
    const uMach4 = mkEntry({ id: "u-m4", type: "message", message: { role: "user", content: "Delegated task node:delegated-task:abc is blocked on a question and cannot continue until it is answered.", timestamp: 8 } });
    const aTool = mkEntry({ id: "a-t1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "bun test" } }], timestamp: 9 } });
    const tVerify = mkEntry({ id: "t-v1", type: "message", message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "11 pass / 0 fail VERIFY_OK" }], isError: false, timestamp: 10 } });
    const uBig = mkEntry({ id: "u-big", type: "message", message: { role: "user", content: "LOG_START " + "stack_frame_xyz ".repeat(900) + " LOG_END", timestamp: 11 } });

    const w1Entries = [uRule, aOpts, uPick, uChat, uMach1, uMach2, uMach3, uMach4, aTool, tVerify, uBig];

    // 1. Unhandled oversized human user message is rejected with preview & replaceUserItems/dropUserItems hint
    const bigBlocked = buildHandoff({
      window: 1,
      reason: "user",
      context: w1Entries,
      branch: w1Entries,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Rollover W1" },
    });
    expect(bigBlocked.ok).toBe(false);
    if (!bigBlocked.ok) {
      expect(bigBlocked.errors[0]).toContain("auto-kept user: entry [u-big]");
      expect(bigBlocked.errors[0]).toContain("replaceUserItems");
    }

    // 2. Conflicts: keep+drop, replace+drop, double-replace, non-user target, ambiguous drop
    const dupA = mkEntry({ id: "u-dupA", type: "message", message: { role: "user", content: "ok do step A", timestamp: 12 } });
    const dupB = mkEntry({ id: "u-dupB", type: "message", message: { role: "user", content: "ok do step B", timestamp: 13 } });
    const conflict = buildHandoff({
      window: 1,
      reason: "user",
      context: [uRule, aOpts, uChat, dupA, dupB],
      branch: [uRule, aOpts, uChat, dupA, dupB],
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      keep: ["u-chat"],
      dropUserItems: ["u-chat", "ok do step", "a-opts"],
      replaceUserItems: [
        { label: "Dup1", body: "X", targets: ["u-rule"] },
        { label: "Dup2", body: "Y", targets: ["u-rule"] },
      ],
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.errors.some((e) => e.includes("cannot be both kept and dropped/replaced"))).toBe(true);
      expect(conflict.errors.some((e) => e.includes("matched 2 user items"))).toBe(true);
      expect(conflict.errors.some((e) => e.includes("not a carried human user item"))).toBe(true);
      expect(conflict.errors.some((e) => e.includes("targeted more than once"))).toBe(true);
    }

    // 3. W1 -> W2:
    // - normal rewrite cites u-rule + t-v1 -> must NOT swallow u-rule and must NOT snowball
    // - replaceUserItems resolves short exact reply "3" directly via dedicated user resolver (even though "3" appears in a-opts too!)
    // - dropUserItems drops u-chat and u-big
    // - all 4 machine callbacks (including T3 question wake u-m4) are auto-dropped
    const w1to2 = buildHandoff({
      window: 1,
      reason: "user",
      context: w1Entries,
      branch: w1Entries,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Working on branch" },
      rewrites: [
        { id: "work-verify", label: "Test run receipt", body: "Verified 11/11 pass under main-branch constraint.", anchors: ["u-rule", "VERIFY_OK"] },
      ],
      replaceUserItems: [
        { id: "dec-opt3", label: "User picked option 3", body: "User chose option 3: commit branch and run replay (not shipping experiment).", targets: ["3"], anchors: ["Choose: 1) wait"] },
      ],
      dropUserItems: ["haha ok thanks", "u-big"],
    });
    expect(w1to2.ok).toBe(true);
    if (!w1to2.ok) return;

    const idsW2 = w1to2.items.map((i) => i.id);
    expect(idsW2).toContain("u-rule");
    expect(idsW2).toContain("dec-opt3");
    expect(idsW2).toContain("work-verify");
    expect(idsW2).not.toContain("u-pick");
    expect(idsW2).not.toContain("u-chat");
    expect(idsW2).not.toContain("u-big");
    expect(idsW2).not.toContain("u-m1");
    expect(idsW2).not.toContain("u-m2");
    expect(idsW2).not.toContain("u-m3");
    expect(idsW2).not.toContain("u-m4");
    expect(w1to2.items.find((i) => i.id === "u-rule")!.userCarry).toBe(true);
    const dec3 = w1to2.items.find((i) => i.id === "dec-opt3")!;
    expect(dec3.kind).toBe("rewrite");
    expect(dec3.userCarry).toBe(true);
    expect(dec3.sources).toEqual(["u-pick", "a-opts"]);
    expect(w1to2.items.find((i) => i.id === "work-verify")!.userCarry).toBeUndefined();
    expect(w1to2.summary).toContain("kind=verbatim carry=user");
    expect(w1to2.summary).toContain("kind=rewrite carry=user note=model");

    // 4. W2 -> W3: userCarry items snowball automatically; replaceUserItems.anchors resolves earlier-window readable ID (A3)
    const comp2 = mkEntry({
      id: "c-2",
      type: "compaction",
      summary: w1to2.summary,
      firstKeptEntryId: null,
      tokensBefore: 100_000,
      details: { kind: CURATE_KIND, version: 1, carryVersion: 2, window: 2, reason: "user", curated: true, sections: w1to2.sections, items: w1to2.items },
    });
    const uW2 = mkEntry({ id: "u-w2", type: "message", message: { role: "user", content: "Also keep latency under 50ms.", timestamp: 20 } });
    const uW2Short = mkEntry({ id: "u-w2-ack", type: "message", message: { role: "user", content: "ok", timestamp: 21 } });
    const branch2 = [...w1Entries, comp2, uW2, uW2Short];

    const w2to3 = buildHandoff({
      window: 2,
      reason: "model",
      context: [comp2, uW2, uW2Short],
      branch: branch2,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Proceed to W3" },
      replaceUserItems: [
        { id: "w2-ack-resolved", label: "Confirmed W1 options", body: "User confirmed earlier W1 option list.", targets: ["ok"], anchors: ["a-opts"] },
      ],
    });
    expect(w2to3.ok).toBe(true);
    if (!w2to3.ok) return;
    expect(w2to3.items.map((i) => i.id)).toEqual(["u-rule", "dec-opt3", "u-w2", "w2-ack-resolved"]);
    expect(w2to3.items.find((i) => i.id === "w2-ack-resolved")!.sources).toEqual(["u-w2-ack", "a-opts"]);

    // 5. W3 -> W4: context_edit(null) hides u-rule; oversized section under fallback STILL keeps omission notice visible at top (B10/A9), and trims non-user items before user-carry items (Opus B6)
    const comp3 = mkEntry({
      id: "c-3",
      type: "compaction",
      summary: w2to3.summary,
      firstKeptEntryId: null,
      tokensBefore: 100_000,
      details: { kind: CURATE_KIND, version: 1, carryVersion: 2, window: 3, reason: "model", curated: true, sections: w2to3.sections, items: w2to3.items },
    });
    const hideRule = mkEntry({ id: "ce-rule", type: "context_edit", targetId: "u-rule", replacement: null });
    const uW3Long = mkEntry({ id: "u-w3", type: "message", message: { role: "user", content: "W3_NOTE " + "padding_text ".repeat(350), timestamp: 30 } });
    const branch3 = [...branch2, comp3, hideRule, uW3Long];

    const w3to4Fallback = buildHandoff({
      window: 3,
      reason: "fallback",
      context: [comp3, uW3Long],
      branch: branch3,
      excludeTypes: [],
      maxHandoffTokens: 1_024,
      sections: { HugeState: "oversized_section_word ".repeat(500) },
    });
    expect(w3to4Fallback.ok).toBe(true);
    if (!w3to4Fallback.ok) return;
    expect(w3to4Fallback.items.some((i) => i.id === "u-rule")).toBe(false);
    expect(w3to4Fallback.omittedUserCarryIds).not.toContain("u-rule");
    expect(w3to4Fallback.omittedUserCarryIds.length).toBeGreaterThan(0);
    // Omission notice appears at the TOP before sections so tail-truncation of HugeState never hides it
    expect(w3to4Fallback.summary).toContain("older user-carried item(s) omitted due to rollover budget");
    expect(w3to4Fallback.summary.indexOf("older user-carried item(s) omitted")).toBeLessThan(w3to4Fallback.summary.indexOf("## Handoff Summary"));

    // 6. Legacy 013d072 upgrade compatibility: infers userCarry for human [user] verbatim items but NOT machine callbacks (B4);
    // normal English starting with "Delegated task ..." stays human (B1); case-sensitive literal match & earlier-window non-user ID rejection (B6)
    const legacyComp = mkEntry({
      id: "c-leg",
      type: "compaction",
      summary: "legacy",
      firstKeptEntryId: null,
      tokensBefore: 10_000,
      details: {
        kind: CURATE_KIND,
        version: 1,
        window: 2,
        reason: "user",
        curated: true,
        sections: [{ name: "Task", body: "old", window: 2 }],
        items: [
          { id: "leg-u", kind: "verbatim", label: "[user] Keep this rule", body: "Keep this rule", sources: ["leg-u"], window: 2 },
          { id: "leg-mach", kind: "verbatim", label: "[user] Delegated task node:x [completed]:", body: "Delegated task node:x [completed]:\nreport", sources: ["leg-mach"], window: 2 },
          { id: "leg-a", kind: "rewrite", label: "Work note", body: "Done", sources: ["t1"], window: 2 },
        ],
      },
    });
    const oldAsst = mkEntry({ id: "old-asst-99", type: "message", message: { role: "assistant", content: [{ type: "text", text: "old assistant" }], timestamp: 1 } });
    const uEngBug = mkEntry({ id: "u-eng", type: "message", message: { role: "user", content: "Delegated task notifications are duplicated after a restart.", timestamp: 2 } });
    const uCitingOld = mkEntry({ id: "u-cite", type: "message", message: { role: "user", content: "Please check old-asst-99 carefully.", timestamp: 3 } });
    const uFooUpper = mkEntry({ id: "u-foo-U", type: "message", message: { role: "user", content: "Foo", timestamp: 4 } });
    const uFooLower = mkEntry({ id: "u-foo-L", type: "message", message: { role: "user", content: "foo", timestamp: 5 } });

    const upgraded = buildHandoff({
      window: 2,
      reason: "user",
      context: [legacyComp, uEngBug, uCitingOld, uFooUpper, uFooLower],
      branch: [oldAsst, legacyComp, uEngBug, uCitingOld, uFooUpper, uFooLower],
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Upgraded" },
      dropUserItems: ["Foo"],
    });
    expect(upgraded.ok).toBe(true);
    if (upgraded.ok) {
      expect(upgraded.items.map((i) => i.id)).toEqual(["leg-u", "u-eng", "u-cite", "u-foo-L"]);
    }

    // Passing old-window assistant ID to dropUserItems must return not_user role error rather than substring-matching u-cite (B6)
    const badOldId = buildHandoff({
      window: 2,
      reason: "user",
      context: [legacyComp, uCitingOld],
      branch: [oldAsst, legacyComp, uCitingOld],
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      dropUserItems: ["old-asst-99"],
    });
    expect(badOldId.ok).toBe(false);
    if (!badOldId.ok) expect(badOldId.errors[0]).toContain("not a carried human user item");

    // 7. Host-level checks: empty call refusal with user roster & unknown-parameter refusal
    let emptyRefusal = "";
    let unknownRefusal = "";
    const host = await createHost({
      responses: (seen) => [
        record(seen, fauxAssistantMessage([fauxToolCall("new_context", {})])),
        record(seen, (ctx) => {
          const r = ctx.messages.find((m) => m.role === "toolResult" && m.toolName === "new_context" && JSON.stringify(m.content).includes("empty call"));
          if (r) emptyRefusal = JSON.stringify(r.content);
          return fauxAssistantMessage([
            fauxToolCall("new_context", { bogusKey: "x", sections: { Task: "T" } }),
          ]);
        }),
        record(seen, (ctx) => {
          const r = ctx.messages.find((m) => m.role === "toolResult" && m.toolName === "new_context" && JSON.stringify(m.content).includes("unknown parameter"));
          if (r) unknownRefusal = JSON.stringify(r.content);
          return fauxAssistantMessage("Handled refusals.");
        }),
      ],
    });
    try {
      await host.session.prompt("Host guard test user message.");
      await host.session.waitForIdle();
      expect(emptyRefusal).toContain("empty call");
      expect(emptyRefusal).toContain("User snowball: 1 item(s)");
      expect(emptyRefusal).not.toContain("Current auto-carried user items");
      expect(unknownRefusal).toContain("unknown parameter");
      expect(unknownRefusal).toContain("bogusKey");
      expect(host.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(false);
    } finally {
      host.session.dispose();
    }
  });

  test("replaceUserItems preserves chronological timeline order & earliest window, firstLine extracts citation comments & continuation lines, and 50%-budget reminder surfaces largest user items", async () => {
    // 1. firstLine extracts <assistant_citations> comments/text, joins short heading lines, and never throws on malformed JSON
    const citationOnly = [
      "[assistant-quote-1]",
      "",
      "<assistant_citations>",
      "Reference block:",
      JSON.stringify([
        {
          id: "assistant-quote-1",
          citation: {
            version: 1,
            text: "summary stays compact",
            comment: "这里的问题是没给列表怎么知道ID",
          },
        },
      ]),
      "</assistant_citations>",
    ].join("\n");
    expect(firstLine(citationOnly, 70)).toBe("[quote] 这里的问题是没给列表怎么知道ID");

    const citationWithOutside = `看这个地方 [assistant-quote-1]\n<assistant_citations>[{"id":"assistant-quote-1","citation":{"text":"quoted body","comment":"漏了边界"}}]</assistant_citations>`;
    expect(firstLine(citationWithOutside, 70)).toBe("看这个地方 [quote: 漏了边界]");

    const citationNoComment = `[assistant-quote-1]\n<assistant_citations>[{"id":"assistant-quote-1","citation":{"text":"only quoted snippet"}}]</assistant_citations>`;
    expect(firstLine(citationNoComment, 70)).toBe('[quote] "only quoted snippet"');

    const malformedCitation = `[assistant-quote-1]\n<assistant_citations>[{broken json</assistant_citations>`;
    expect(firstLine(malformedCitation, 70)).toContain("[assistant-quote-1]");

    const shortHeaderMulti = "几个问题\n1. 参数设置合理么\n2. 提醒能看见么";
    expect(firstLine(shortHeaderMulti, 70)).toBe("几个问题 1. 参数设置合理么 2. 提醒能看见么");

    // Review B7 regression: prose mentioning literal <assistant_citations> BEFORE the appended real citation block
    const literalTagBeforeCitation = [
      "这里的 <assistant_citations> 怎么处理？ [assistant-quote-1]",
      "",
      "<assistant_citations>",
      '[{"id":"assistant-quote-1","citation":{"text":"quoted body","comment":"先处理用户备注"}}]',
      "</assistant_citations>",
    ].join("\n");
    expect(firstLine(literalTagBeforeCitation, 70)).toBe("这里的 <assistant_citations> 怎么处理？ [quote: 先处理用户备注]");

    // 2. replaceUserItems keeps earliest slot & window (including reversed multi-target order & cross-window merge), while normal rewrites stay at tail
    const comp2 = mkEntry({
      id: "c-2",
      type: "compaction",
      summary: "prev",
      firstKeptEntryId: null,
      tokensBefore: 100_000,
      details: {
        kind: CURATE_KIND,
        version: 1,
        carryVersion: 2,
        window: 2,
        reason: "user",
        curated: true,
        sections: [{ name: "Task", body: "prev", window: 2 }],
        items: [
          { id: "inh-1", kind: "verbatim", label: "[user] first rule", body: "First rule from W1", sources: ["orig-1"], window: 1, userCarry: true },
          { id: "inh-2", kind: "verbatim", label: "[user] second rule", body: "Second rule from W1", sources: ["orig-2"], window: 1, userCarry: true },
          { id: "inh-3", kind: "verbatim", label: "[user] third rule", body: "Third rule from W2", sources: ["orig-3"], window: 2, userCarry: true },
        ],
      },
    });
    const uCur1 = mkEntry({ id: "u-cur-1", type: "message", message: { role: "user", content: "Current turn one", timestamp: 1 } });
    const aWork = mkEntry({ id: "a-work", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Unique milestone phrase verifying timeline behavior." }], timestamp: 2 } });
    const uCur2 = mkEntry({ id: "u-cur-2", type: "message", message: { role: "user", content: "Current turn two", timestamp: 3 } });
    const uCur3 = mkEntry({ id: "u-cur-3", type: "message", message: { role: "user", content: "Current turn three", timestamp: 4 } });
    const branch = [comp2, uCur1, aWork, uCur2, uCur3];

    const built = buildHandoff({
      window: 2,
      reason: "user",
      context: branch,
      branch,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      sections: { Task: "Check in-place replaceUserItems ordering" },
      rewrites: [
        { id: "rw-tail", label: "Work note", body: "Verified milestone.", anchors: ["Unique milestone phrase verifying timeline"] },
      ],
      replaceUserItems: [
        // Out-of-order targets: u-cur-2 (W2) listed BEFORE inh-2 (W1) -> must land at inh-2's slot with window=1
        { id: "merged-w1", label: "Merged rule", body: "Combined second rule and turn two.", targets: ["u-cur-2", "inh-2"] },
        // Single current-window target u-cur-1 -> must stay between inh-3 and u-cur-3 with source window=2
        { id: "rep-cur1", label: "Condensed turn one", body: "Condensed current turn one.", targets: ["u-cur-1"] },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    expect(built.items.map((i) => i.id)).toEqual(["inh-1", "merged-w1", "inh-3", "rep-cur1", "u-cur-3", "rw-tail"]);
    expect(built.items.find((i) => i.id === "merged-w1")!.window).toBe(1);
    expect(built.items.find((i) => i.id === "rep-cur1")!.window).toBe(2);
    expect(built.items.find((i) => i.id === "rw-tail")!.window).toBe(2);

    // 3. Under budget eviction, oldest in-place replaced item is evicted BEFORE newer verbatim items
    const fitted = fitItemsAndRender(
      {
        window: 3,
        previousWindow: 2,
        reason: "fallback",
        curated: true,
        sections: built.sections,
        items: built.items.map((it) => ({ ...it, body: `${it.body} ${"pad ".repeat(90)}` })),
        codemodeVarsLine: null,
      },
      600,
    );
    expect(fitted.omittedUserCarryIds[0]).toBe("inh-1");
    expect(fitted.omittedUserCarryIds[1]).toBe("merged-w1");
    expect(fitted.items.some((i) => i.id === "u-cur-3")).toBe(true);

    // 4. 50%-budget reminder surfaces largest user items (deduped against oversized), and GUIDANCE omits empty-call hint & includes anchor guidance
    const bigInherited = "inherited_payload_word ".repeat(350); // ~2000t
    const bigCurrent = "current_oversized_word ".repeat(500); // > 1000t custom maxKeepItemTokens
    const host = await createHost({
      curateConfig: {
        maxHandoffTokens: 4_000,
        maxKeepItemTokens: 1_000,
        reminderThresholdTokens: 50,
        fallbackThresholdTokens: 500_000,
      },
      responses: (seen) => [
        record(seen, fauxAssistantMessage("First reply to trigger soft reminder.")),
        record(seen, fauxAssistantMessage("Seen reminder.")),
      ],
    });
    try {
      // Seed an inherited carry=user item so snowball >= 50% of 4000t
      host.sessionManager.appendCompaction("prev", host.sessionManager.getLeafId() ?? "root", 10_000, {
        kind: CURATE_KIND,
        version: 1,
        carryVersion: 2,
        window: 2,
        reason: "user",
        curated: true,
        sections: [{ name: "Task", body: "prev", window: 2 }],
        items: [{ id: "inh-heavy", kind: "verbatim", label: "[user] heavy", body: bigInherited, sources: ["old-heavy"], window: 1, userCarry: true }],
      });
      await host.session.prompt(bigCurrent);
      await host.session.waitForIdle();
      await host.session.prompt("Follow-up to observe injected reminder.");
      await host.session.waitForIdle();

      const sysMsg = host.seen[0]?.messages.find((m) => m.role === "system") as { sections?: { pi_curate?: string } } | undefined;
      const sysPrompt = sysMsg?.sections?.pi_curate ?? "";
      const remEntry = host.sessionManager.getBranch().find((e) => e.type === "custom_message" && e.customType === "pi-curate/reminder");
      const capturedReminder = remEntry && remEntry.type === "custom_message" ? String(remEntry.content) : "";

      expect(sysPrompt).not.toContain("empty call `new_context({})`");
      expect(sysPrompt).toContain("15–35 char verbatim phrase");
      expect(sysPrompt).toContain("matching >5 entries");
      expect(sysPrompt).toContain("replied \"3\"");
      expect(capturedReminder).toContain("Oversized user items");
      expect(capturedReminder).toContain("Largest carried user items");
      expect(capturedReminder).toContain("[inh-heavy]");
    } finally {
      host.session.dispose();
    }

    // 5. Review B10/A11 regression: odd maxHandoffTokens uses exact 50% threshold (totalTokens * 2 >= budget)
    const oddHost = await createHost({
      curateConfig: {
        maxHandoffTokens: 4_001,
        maxKeepItemTokens: 0,
        reminderThresholdTokens: 50,
        fallbackThresholdTokens: 500_000,
      },
      responses: (seen) => [
        record(seen, fauxAssistantMessage("First reply.")),
        record(seen, fauxAssistantMessage("Second reply.")),
      ],
    });
    try {
      // Seed exact 2000 tokens (7992 ASCII chars / 4 = 1998t + 8 chars = 2t -> 2000 * 2 = 4000 < 4001 -> must NOT list Largest)
      oddHost.sessionManager.appendCompaction("prev", oddHost.sessionManager.getLeafId() ?? "root", 10_000, {
        kind: CURATE_KIND,
        version: 1,
        carryVersion: 2,
        window: 2,
        reason: "user",
        curated: true,
        sections: [{ name: "Task", body: "prev", window: 2 }],
        items: [{ id: "inh-odd", kind: "verbatim", label: "[user] odd", body: "a".repeat(7_992), sources: ["old-odd"], window: 1, userCarry: true }],
      });
      await oddHost.session.prompt("12345678");
      await oddHost.session.waitForIdle();
      await oddHost.session.prompt("hi");
      await oddHost.session.waitForIdle();
      const oddRem = oddHost.sessionManager.getBranch().find((e) => e.type === "custom_message" && e.customType === "pi-curate/reminder");
      const oddText = oddRem && oddRem.type === "custom_message" ? String(oddRem.content) : "";
      expect(oddText).toContain("User snowball: 2 item(s) (~2000t / 4001t budget).");
      expect(oddText).not.toContain("Largest carried user items");
    } finally {
      oddHost.session.dispose();
    }
  });

  test("verbatim headers omit duplicated body text (including legacy inherited items) and CuratedItem.window matches history() source window", async () => {
    const comp2 = mkEntry({
      id: "comp-2",
      type: "compaction",
      summary: "prev",
      firstKeptEntryId: "comp-2",
      tokensBefore: 10_000,
      details: {
        kind: CURATE_KIND,
        version: 1,
        carryVersion: 2,
        window: 2,
        reason: "user",
        curated: true,
        sections: [{ name: "Refs", body: "old ref from W2", window: 2 }],
        items: [
          // Legacy-style verbatim item with repeated body text in label
          { id: "inh-old", kind: "verbatim", label: "[user] Legacy duplicated header text", body: "Legacy duplicated header text", sources: ["orig-w1"], window: 1, userCarry: true },
        ],
      },
    });
    const uW2 = mkEntry({ id: "u-w2", type: "message", message: { role: "user", content: "Unique W2 user prompt body", timestamp: 1 } });
    const aW2 = mkEntry({ id: "a-w2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Unique W2 assistant conclusion for rewrite." }], timestamp: 2 } });
    const branch = [comp2, uW2, aW2];

    const built = buildHandoff({
      window: 2,
      reason: "user",
      context: branch,
      branch,
      excludeTypes: [],
      maxHandoffTokens: 32_000,
      keepSections: ["Refs"],
      sections: { Task: "New task for W3" },
      rewrites: [{ label: "W2 Summary Title", body: "Distilled W2 conclusion.", anchors: ["Unique W2 assistant conclusion"] }],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    // 1. Both inherited legacy verbatim and new verbatim strip duplicated text down to "[user]"
    const inhItem = built.items.find((i) => i.id === "inh-old")!;
    const newItem = built.items.find((i) => i.id === "u-w2")!;
    const rwItem = built.items.find((i) => i.id === "w2-item-1")!;
    expect(inhItem.label).toBe("[user]");
    expect(newItem.label).toBe("[user]");
    expect(rwItem.label).toBe("W2 Summary Title");

    // Body text appears exactly once in rendered summary (never duplicated in the header)
    expect(built.summary.split("Legacy duplicated header text").length - 1).toBe(1);
    expect(built.summary.split("Unique W2 user prompt body").length - 1).toBe(1);
    expect(built.summary).toContain("### [item id=u-w2 kind=verbatim carry=user window=#2] [user] [history: u-w2]");
    expect(built.summary).toContain("### [item id=w2-item-1 kind=rewrite window=#2] W2 Summary Title [history: a-w2]");

    // 2. CuratedItem.window aligns with history({ list: true }) source window (w2), while new section marks target window (#3)
    const listed = queryHistory(branch, { list: true }, [], 12_000).text;
    expect(listed).toContain("[u-w2] (w2 user)");
    expect(newItem.window).toBe(2);
    expect(rwItem.window).toBe(2);
    expect(built.summary).toContain("### [section name=Refs window=#2]");
    expect(built.summary).toContain("### [section name=Task window=#3]");

    // Direct renderSummary on an un-normalized legacy verbatim item also omits duplicated header text
    const directRendered = renderSummary({
      window: 3,
      previousWindow: 2,
      reason: "user",
      curated: true,
      sections: [],
      items: [{ id: "raw-leg", kind: "verbatim", label: "[user] Do not repeat me", body: "Do not repeat me", sources: ["raw-leg"], window: 1, userCarry: true }],
      codemodeVarsLine: null,
    });
    expect(directRendered.split("Do not repeat me").length - 1).toBe(1);
    expect(directRendered).toContain("### [item id=raw-leg kind=verbatim carry=user window=#1] [user] [history: raw-leg]");

    // 3. Mechanical fallback also records source window and deduplicated "[user]" label
    const fbHost = await createHost({
      contextWindow: 8_192,
      keepRecentTokens: 100,
      curateConfig: { reminderThresholdTokens: 500, fallbackThresholdTokens: 900 },
      responses: (seen) => [
        record(seen, fauxAssistantMessage([fauxToolCall("dump", { size: 1_100, tag: "FB_DUMP_TAG" })], { stopReason: "toolUse" })),
        record(seen, fauxAssistantMessage("Maintenance ignored #1.")),
        record(seen, fauxAssistantMessage("Maintenance ignored #2.")),
        record(seen, fauxAssistantMessage("After mechanical fallback.")),
      ],
    });
    try {
      await fbHost.session.prompt("FB_USER_FIRST_TURN_UNIQUE");
      await fbHost.session.waitForIdle();
      const comp = fbHost.sessionManager.getBranch().find((e) => e.type === "compaction");
      expect(comp && comp.type === "compaction").toBe(true);
      if (comp && comp.type === "compaction") {
        const d = comp.details as { window: number; items: Array<{ id: string; label: string; window: number; body: string }> };
        expect(d.window).toBe(2);
        const fbUser = d.items.find((i) => i.body.includes("FB_USER_FIRST_TURN_UNIQUE"));
        expect(fbUser).toBeDefined();
        expect(fbUser!.label).toBe("[user]");
        expect(fbUser!.window).toBe(1);
        expect(comp.summary.split("FB_USER_FIRST_TURN_UNIQUE").length - 1).toBe(1);
      }
    } finally {
      fbHost.session.dispose();
    }
  });

  test("rollover receipt warns against duplicate pre-rollover reply, GUIDANCE documents complete fields & exact short targets, and verbatim trims blank edge lines while preserving indentation", async () => {
    // 1. Verbatim trims leading/trailing blank lines (e.g. Gemini thinking gap) while keeping meaningful indentation on line 1
    const uNum = mkEntry({ id: "u-num", type: "message", message: { role: "user", content: "1", timestamp: 1 } });
    const pulse = mkEntry({ id: "p-1", type: "custom_message", customType: "day-pulse", content: "<day_pulse_tick>\nFri 2026-12-04 21:44\n</day_pulse_tick>", display: false, details: { piKind: "heartbeat" } });
    const uOther = mkEntry({ id: "u-other", type: "message", message: { role: "user", content: "Option 1 looks faster than option 2", timestamp: 2 } });
    const aBlank = mkEntry({ id: "a-blank", type: "message", message: { role: "assistant", content: [{ type: "text", text: "\n\n\n\n  indented first line\nsecond line\n\n\n" }], timestamp: 3 } });
    const branch = [uNum, pulse, uOther, aBlank];

    const built = buildHandoff({
      window: 1,
      reason: "user",
      context: branch,
      branch,
      excludeTypes: ["day-pulse"],
      maxHandoffTokens: 32_000,
      sections: { Task: "Verify short target exact match and blank-line trimming" },
      keep: ["indented first line"],
      replaceUserItems: [
        // Exact text "1" matches u-num unambiguously even though u-other also contains "1" and a separate day-pulse sits right after u-num
        { id: "dec-1", label: "Picked option 1", body: "User picked option 1.", targets: ["1"] },
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.items.find((i) => i.id === "dec-1")?.sources).toEqual(["u-num"]);
    expect(built.items.some((i) => i.id === "u-other")).toBe(true);
    const keptA = built.items.find((i) => i.id === "a-blank")!;
    expect(keptA.body).toBe("  indented first line\nsecond line");

    // 2. End-to-end host: GUIDANCE includes userRequested + exact-before-substring target note; scheduled receipt instructs brief turn end
    let schedReceipt = "";
    const host = await createHost({
      responses: (seen) => [
        record(seen, fauxAssistantMessage([fauxToolCall("new_context", { sections: { Task: "Test receipt" }, userRequested: true })], { stopReason: "toolUse" })),
        record(seen, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          schedReceipt = (lastTool?.content ?? []).map((c: any) => c.text ?? "").join("\n");
          return fauxAssistantMessage("Switching to window #2.");
        }),
        record(seen, fauxAssistantMessage("Now replying once in window #2.")),
      ],
    });
    try {
      await host.session.prompt("Roll over now.");
      await host.session.waitForIdle();
      const sysMsg = host.seen[0]?.messages.find((m) => m.role === "system") as { sections?: { pi_curate?: string } } | undefined;
      const sysPrompt = sysMsg?.sections?.pi_curate ?? "";
      expect(sysPrompt).toContain("userRequested");
      expect(sysPrompt).toContain("exact full-message text -> unique substring");
      expect(sysPrompt).toContain("<day_pulse_tick>");
      expect(sysPrompt).toContain("After scheduling, end the turn briefly");
      expect(schedReceipt).toContain("End this turn briefly without writing a full user reply");
    } finally {
      host.session.dispose();
    }
  });
});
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
  type SessionBoundaryDraft,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { agentDirOf, DEFAULT_CONFIG } from "../src/config.ts";
import { createPiCurateExtension } from "../src/index.ts";
import type { ScheduleIdle } from "../src/idle-tidy.ts";
import { computeSameModelCalibration, estimateTextTokens, hasDroppableContext, projectCut } from "../src/gate.ts";
import {
  buildResultToCallMap,
  indexBranch,
  listHistory,
  normalizeReadStart,
  readHistory,
  renderRead,
  renderSearch,
  searchHistory,
} from "../src/history.ts";
import {
  buildOutlineDraft,
  computeCoveredFingerprint,
  CONSUMED_RECEIPT_TEXT,
  renderOutlinePage,
  validateAndMaterialize,
} from "../src/outline.ts";

let seq = 0;
function mkEntry(partial: Record<string, unknown>): SessionEntry {
  const id = (partial["id"] as string) ?? `aud-${++seq}`;
  return {
    id,
    parentId: null,
    timestamp: "2026-12-03T12:00:00.000Z",
    ...partial,
  } as unknown as SessionEntry;
}

describe("full audit regressions — Block B (history, outline, gate, budgets)", () => {
  test("A7: hidden/replaced assistant clears prior same-ID toolCall mapping so later toolResult never borrows old owner", () => {
    const a1 = mkEntry({
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo OLDCALL" } }],
        timestamp: 1,
      },
    });
    const r1 = mkEntry({
      id: "r1",
      type: "message",
      message: { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "old" }], isError: false, timestamp: 2 },
    });
    const a2 = mkEntry({
      id: "a2",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "echo NEWCALL" } }],
        timestamp: 3,
      },
    });
    const r2 = mkEntry({
      id: "r2",
      type: "message",
      message: { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "new out" }], isError: false, timestamp: 4 },
    });
    const hideA2 = mkEntry({ id: "ed1", type: "context_edit", targetId: "a2", replacement: null });
    const branch = [a1, r1, a2, r2, hideA2];

    const edits = new Map<string, { content: unknown } | null>([["a2", null]]);
    const map = buildResultToCallMap(branch, edits);
    expect(map.get("r1")?.assistantEntryId).toBe("a1");
    expect(map.get("r2")).toBeUndefined();

    const items = indexBranch(branch);
    const r2Hist = items.find((it) => it.id === "r2");
    expect(r2Hist?.callEntryId).toBeUndefined();
    expect(r2Hist?.label).not.toContain("OLDCALL");

    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 1,
      branch,
      context: branch,
      snapshotCutoffId: "r2",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    const r2Outline = draft.byId.get("r2");
    expect(r2Outline?.rawSources).toEqual(["r2"]);
    expect(r2Outline?.verbatimBody).not.toContain("OLDCALL");
  });

  test("A1: empty business custom_message updated via context_edit is readable by history({ id }); invalid imported sources are filtered", () => {
    const u1 = mkEntry({ id: "u1", type: "message", message: { role: "user", content: "hello", timestamp: 1 } });
    const cm = mkEntry({ id: "cm1", type: "custom_message", customType: "report-card", content: "", display: true });
    const ed = mkEntry({ id: "ed-cm", type: "context_edit", targetId: "cm1", replacement: { content: "Non-empty report body" } });
    const branch = [u1, cm, ed];

    const items = indexBranch(branch);
    const readRes = readHistory(items, "cm1", 1);
    expect(readRes).not.toBeNull();
    expect(readRes?.target.text).toBe("Non-empty report body");

    // Imported compaction with non-existent / sibling sources cannot be kept or cited
    const badComp = mkEntry({
      id: "c-bad",
      type: "compaction",
      summary: "old",
      firstKeptEntryId: "u1",
      tokensBefore: 100,
      details: {
        kind: "pi-curate/rollover",
        version: 1,
        window: 2,
        reason: "model",
        curated: true,
        sections: [],
        items: [
          {
            id: "imp-1",
            kind: "rewrite",
            label: "Imported",
            body: "Body",
            sources: ["nonexistent-id", "sibling-id"],
            window: 1,
            tokens: 10,
          },
        ],
      },
    });
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 2,
      branch: [badComp, u1],
      context: [badComp, u1],
      snapshotCutoffId: "u1",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    expect(draft.byId.get("imp-1")?.rawSources).toEqual([]);
    const kept = validateAndMaterialize({
      draft,
      submission: { draftId: draft.draftId, keep: ["imp-1"] },
      config: DEFAULT_CONFIG,
    });
    expect(kept.ok).toBe(false);
  });

  test("A2: keepSections enforces current maxSectionTokens even when inherited section came from a higher limit", () => {
    const bigBody = "界".repeat(2999); // "Task\n" + 2999 CJK = 3001 tokens
    const prevComp = mkEntry({
      id: "c-a2",
      type: "compaction",
      summary: "prev",
      firstKeptEntryId: "u-a2",
      tokensBefore: 5000,
      details: {
        kind: "pi-curate/rollover",
        version: 1,
        window: 2,
        reason: "model",
        curated: true,
        sections: [{ name: "Task", body: bigBody, window: 2, tokens: 100 }], // stale cached token count too
        items: [],
      },
    });
    const u = mkEntry({ id: "u-a2", type: "message", message: { role: "user", content: "next", timestamp: 2 } });
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 2,
      branch: [prevComp, u],
      context: [prevComp, u],
      snapshotCutoffId: "u-a2",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    const res = validateAndMaterialize({
      draft,
      submission: { draftId: draft.draftId, keepSections: ["Task"] },
      config: DEFAULT_CONFIG,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0]).toContain("limit 3000");
  });

  test("A3: validateAndMaterialize validates against the effective rollover reason so fallback header does not drop accepted items", () => {
    const u1 = mkEntry({ id: "u-a3-1", type: "message", message: { role: "user", content: "first item content", timestamp: 1 } });
    const u2 = mkEntry({ id: "u-a3-2", type: "message", message: { role: "user", content: "second item content", timestamp: 2 } });
    const cfg = { ...DEFAULT_CONFIG, maxHandoffTokens: 420 };
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 1,
      branch: [u1, u2],
      context: [u1, u2],
      snapshotCutoffId: "u-a3-2",
      config: cfg,
      reason: "model",
    });
    const sub = {
      draftId: draft.draftId,
      sections: { Task: "word ".repeat(60) },
      keep: ["u-a3-1", "u-a3-2"],
    };
    const asFallback = validateAndMaterialize({ draft, submission: sub, config: cfg, reason: "fallback" });
    if (asFallback.ok) {
      expect(asFallback.items.map((i) => i.id)).toEqual(["u-a3-1", "u-a3-2"]);
      expect(estimateTextTokens(asFallback.summary)).toBeLessThanOrEqual(cfg.maxHandoffTokens);
    }
  });

  test("A4: every rendered outline page stays strictly <= maxOutlineTokens even at 512t or with long skill paths", () => {
    const entries: SessionEntry[] = [];
    for (let i = 0; i < 30; i++) {
      entries.push(mkEntry({ id: `u4-${i}`, type: "message", message: { role: "user", content: `User prompt number ${i} with moderate details`, timestamp: i } }));
    }
    const cfg512 = { ...DEFAULT_CONFIG, maxOutlineTokens: 512 };
    const d512 = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 1,
      branch: entries,
      context: entries,
      snapshotCutoffId: entries[entries.length - 1]!.id,
      config: cfg512,
      reason: "model",
    });
    for (let p = 1; p <= d512.pages.length; p++) {
      const rendered = renderOutlinePage(d512, p, cfg512);
      expect(estimateTextTokens(rendered)).toBeLessThanOrEqual(512);
    }

    // Long skill path under default 4000t budget
    const longPath = `/tmp/${"deep/".repeat(200)}SKILL.md`;
    const aSkill = mkEntry({
      id: "a-sk",
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-sk", name: "read", arguments: { path: longPath } }], timestamp: 100 },
    });
    const rSkill = mkEntry({
      id: "r-sk",
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-sk", toolName: "read", content: [{ type: "text", text: "skill body" }], isError: false, timestamp: 101 },
    });
    const dSkill = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 1,
      branch: [...entries, aSkill, rSkill],
      context: [...entries, aSkill, rSkill],
      snapshotCutoffId: "r-sk",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    for (let p = 1; p <= dSkill.pages.length; p++) {
      const rendered = renderOutlinePage(dSkill, p, DEFAULT_CONFIG);
      expect(estimateTextTokens(rendered)).toBeLessThanOrEqual(DEFAULT_CONFIG.maxOutlineTokens);
    }

    // Oversized custom item ID is rejected at submission time
    const badId = validateAndMaterialize({
      draft: d512,
      submission: {
        draftId: d512.draftId,
        sections: { Task: "ok" },
        items: [{ id: `r-${"a".repeat(200)}`, label: "L", body: "B", sources: ["u4-0"] }],
      },
      config: DEFAULT_CONFIG,
    });
    expect(badId.ok).toBe(false);
  });

  test("A5: computeCoveredFingerprint invalidates when an out-of-window assistant owner of an in-window toolResult is omitted", () => {
    const aExt = mkEntry({
      id: "a-ext",
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-ext", name: "read", arguments: { path: "/secret/path" } }], timestamp: 1 },
    });
    const comp = mkEntry({ id: "c-ext", type: "compaction", summary: "earlier", firstKeptEntryId: "r-ext", tokensBefore: 500 });
    const rExt = mkEntry({
      id: "r-ext",
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-ext", toolName: "read", content: [{ type: "text", text: "content" }], isError: false, timestamp: 2 },
    });
    const branch = [aExt, comp, rExt];
    const context = [comp, rExt];
    const fpBefore = computeCoveredFingerprint(context, "r-ext", [], branch);
    const hideExt: SessionBoundaryDraft[] = [{ type: "context_edit", targetId: "a-ext", replacement: null }];
    const fpAfter = computeCoveredFingerprint(context, "r-ext", hideExt, branch);
    expect(fpAfter).not.toBe(fpBefore);
  });

  test("A6: unedited business toolResult whose text equals CONSUMED_RECEIPT_TEXT stays selectable in outline", () => {
    const a1 = mkEntry({
      id: "a-rec",
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-rec", name: "read", arguments: { path: "receipt.txt" } }], timestamp: 1 },
    });
    const r1 = mkEntry({
      id: "r-rec",
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-rec", toolName: "read", content: [{ type: "text", text: CONSUMED_RECEIPT_TEXT }], isError: false, timestamp: 2 },
    });
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 1,
      branch: [a1, r1],
      context: [a1, r1],
      snapshotCutoffId: "r-rec",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    expect(draft.byId.has("r-rec")).toBe(true);

    // When actually replaced by context_edit, it IS excluded as a consumed receipt
    const ed = mkEntry({ id: "ed-rec", type: "context_edit", targetId: "r-rec", replacement: { content: CONSUMED_RECEIPT_TEXT } });
    const draftEdited = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 1,
      branch: [a1, r1, ed],
      context: [a1, r1, ed],
      snapshotCutoffId: "r-rec",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    expect(draftEdited.byId.has("r-rec")).toBe(false);
  });

  test("A9: projectCut and hasDroppableContext respect same-batch boundaryDraft context_edits", () => {
    const u1 = mkEntry({ id: "u9-1", type: "message", message: { role: "user", content: "x".repeat(800), timestamp: 1 } });
    const a1 = mkEntry({ id: "a9-1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "y".repeat(800) }], timestamp: 2 } });
    const u2 = mkEntry({ id: "u9-2", type: "message", message: { role: "user", content: "recent", timestamp: 3 } });
    const ctx = [u1, a1, u2];
    const boundaryDrafts: SessionBoundaryDraft[] = [
      { type: "context_edit", targetId: "u9-1", replacement: null },
      { type: "context_edit", targetId: "a9-1", replacement: null },
    ];
    const cut = projectCut(ctx, 50, boundaryDrafts);
    const edits = new Map<string, { content: unknown } | null>([
      ["u9-1", null],
      ["a9-1", null],
    ]);
    expect(hasDroppableContext(ctx, cut.start, cut.firstKeptIndex, edits)).toBe(false);
  });

  test("A10: computeSameModelCalibration ignores context_edits appended after the sampled assistant turn", () => {
    const u0 = mkEntry({ id: "u10-0", type: "message", message: { role: "user", content: "汉".repeat(1000), timestamp: 1 } });
    const a0 = mkEntry({
      id: "a10-0",
      type: "message",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        stopReason: "stop",
        content: [{ type: "text", text: "ok" }],
        usage: { input: 1500, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 1510 },
        timestamp: 2,
      },
    });
    const before = computeSameModelCalibration({ context: [u0, a0], activeProvider: "p", activeModelId: "m", systemOverheadTokens: 500 });
    const hideLater = mkEntry({ id: "ed10", type: "context_edit", targetId: "u10-0", replacement: null });
    const after = computeSameModelCalibration({ context: [u0, a0, hideLater], activeProvider: "p", activeModelId: "m", systemOverheadTokens: 500 });
    expect(after.calibrated).toBe(true);
    expect(after.factor).toBeCloseTo(before.factor, 5);
  });

  test("A11: history search/list reject limit < 1, clamp negative offset consistently, and match tail words of long codemode.description", () => {
    const longDesc = `${"Inspect the following setup ".repeat(8)}UNIQUE_TAILWORD_XYZ`;
    const a1 = mkEntry({
      id: "a11",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc11", name: "codemode", arguments: { description: longDesc, code: "return 1" } }],
        timestamp: 1,
      },
    });
    const r1 = mkEntry({
      id: "r11",
      type: "message",
      message: { role: "toolResult", toolCallId: "tc11", toolName: "codemode", content: [{ type: "text", text: "1" }], isError: false, timestamp: 2 },
    });
    const items = indexBranch([a1, r1]);

    expect(() => searchHistory(items, { query: "UNIQUE_TAILWORD_XYZ", limit: 0 })).toThrow(/limit must be/);
    expect(() => listHistory(items, { limit: 0.5 })).toThrow(/limit must be/);

    const hit = searchHistory(items, { query: "UNIQUE_TAILWORD_XYZ", offset: -5, limit: 1 });
    expect(hit.hits.length).toBe(1);
    const rendered = renderSearch(hit, { query: "UNIQUE_TAILWORD_XYZ", offset: -5 });
    expect(rendered).not.toContain("from #-");
    expect(rendered).toContain("offset: 1");

    const allHits = searchHistory(items, { query: "UNIQUE_TAILWORD_XYZ" });
    expect(allHits.hits.map((h) => h.id)).toContain("a11");
    expect(allHits.hits.map((h) => h.id)).toContain("r11");
  });

  test("A12: readHistory excludes omitted targets and neighbors, and normalizeReadStart aligns logical first page with images", () => {
    const u1 = mkEntry({ id: "u12-1", type: "message", message: { role: "user", content: "first visible", timestamp: 1 } });
    const hid = mkEntry({ id: "hid12", type: "message", message: { role: "assistant", content: [{ type: "text", text: "SECRET_HIDDEN" }], timestamp: 2 } });
    const u2 = mkEntry({
      id: "u12-2",
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "😀target text" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
        timestamp: 3,
      },
    });
    const ed = mkEntry({ id: "ed12", type: "context_edit", targetId: "hid12", replacement: null });
    const items = indexBranch([u1, hid, u2, ed]);

    expect(readHistory(items, "hid12", 1)).toBeNull();
    const res = readHistory(items, "u12-2", 2);
    expect(res).not.toBeNull();
    expect(res!.before.map((b) => b.id)).toEqual(["u12-1"]);
    const renderedNeg = renderRead(res!, { offset: -3, maxChars: 1000 });
    expect(renderedNeg).not.toContain("SECRET_HIDDEN");
    expect(normalizeReadStart(res!.target.text, -3)).toBe(0);
    // Offset 1 splits the leading surrogate pair "😀" -> cutAt backs up to 0
    expect(normalizeReadStart(res!.target.text, 1)).toBe(0);
  });
});

describe("full audit regressions — Block A (lifecycle, state machine, tree, batching, config)", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "pi-curate-audit-a-"));
  const savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
  let hostSeq = 0;

  afterAll(() => {
    if (savedAgentDir === undefined) delete process.env["PI_CODING_AGENT_DIR"];
    else process.env["PI_CODING_AGENT_DIR"] = savedAgentDir;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function parseDraftId(text: string): string {
    const m = /draftId=(d-[0-9a-f]+)/.exec(text);
    if (!m) throw new Error(`Missing draftId in:\n${text}`);
    return m[1]!;
  }

  function lastToolText(ctx: TranscriptContext): string {
    const tr = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
    if (!tr || !Array.isArray(tr.content)) return "";
    return tr.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .join("\n");
  }

  async function createHost(opts: {
    responses: (seen: TranscriptContext[]) => FauxResponseStep[];
    curateConfig?: Record<string, unknown>;
    contextWindow?: number;
    beforeExt?: ExtensionFactory;
    afterExt?: ExtensionFactory;
    sessionManager?: SessionManager;
    customTools?: ExtensionFactory;
  }) {
    const agentDir = join(tmpRoot, `h-${++hostSeq}`);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { reserveTokens: 1_000, keepRecentTokens: 400 } }));
    process.env["PI_CODING_AGENT_DIR"] = agentDir;

    const timers: Array<{ fire: () => void; cancelled: boolean }> = [];
    const scheduleIdle: ScheduleIdle = (cb) => {
      const t = { cancelled: false, fire: () => { if (!t.cancelled) cb(); } };
      timers.push(t);
      return () => { t.cancelled = true; };
    };
    const busEvents: string[] = [];
    const spyExt: ExtensionFactory = (pi) => {
      pi.events.on("pi-curate:busy", () => busEvents.push("busy"));
      pi.events.on("pi-curate:idle", () => busEvents.push("idle"));
    };

    const provider = fauxProvider({
      provider: `faux-aud-${hostSeq}`,
      models: [{ id: "m-audit", name: "Audit Model", contextWindow: opts.contextWindow ?? 150_000, maxTokens: 4_096, reasoning: false }],
    });
    const seen: TranscriptContext[] = [];
    provider.setResponses(
      opts.responses(seen).map((step) => (ctx: TranscriptContext, ...rest: unknown[]) => {
        seen.push(structuredClone(ctx));
        return typeof step === "function" ? (step as (c: TranscriptContext, ...a: unknown[]) => ReturnType<typeof fauxAssistantMessage>)(ctx, ...rest) : step;
      }),
    );

    const factories: ExtensionFactory[] = [
      spyExt,
      ...(opts.customTools ? [opts.customTools] : []),
      ...(opts.beforeExt ? [opts.beforeExt] : []),
      createPiCurateExtension({
        config: { minReclaimTokens: 0, idleTidyMinContextTokens: 0, idleTidyMinReclaimTokens: 0, ...opts.curateConfig },
        scheduleIdle,
      }),
      ...(opts.afterExt ? [opts.afterExt] : []),
    ];

    const loader = new DefaultResourceLoader({
      cwd: tmpRoot,
      agentDir,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: factories,
    });
    await loader.reload();

    const runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    runtime.registerNativeProvider(provider.provider);
    (runtime as unknown as { hasConfiguredAuth: () => boolean }).hasConfiguredAuth = () => true;

    const sessionManager = opts.sessionManager ?? SessionManager.inMemory(tmpRoot);
    const { session } = await createAgentSession({
      cwd: tmpRoot,
      agentDir,
      model: provider.getModel(),
      thinkingLevel: "off",
      modelRuntime: runtime,
      sessionManager,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
      resourceLoader: loader,
    });
    await session.bindExtensions({ mode: "rpc" });
    return {
      session,
      sessionManager,
      seen,
      timers,
      busEvents,
      dispose: () => {
        session.dispose();
      },
    };
  }

  test("A12: agentDirOf expands leading tilde in PI_CODING_AGENT_DIR consistently with host", () => {
    expect(agentDirOf({ HOME: "/tmp/fakehome", PI_CODING_AGENT_DIR: "~/curate-x" })).toBe("/tmp/fakehome/curate-x");
    expect(agentDirOf({ HOME: "/tmp/fakehome", PI_CODING_AGENT_DIR: "~" })).toBe("/tmp/fakehome");
    expect(agentDirOf({ HOME: "/tmp/fakehome", PI_CODING_AGENT_DIR: "/abs/dir" })).toBe("/abs/dir");
  });

  test("B2 & B8: aborting after idle-tidy boundary proposal releases busy->idle and prevents stale stop directive on non-user wake", async () => {
    let shouldAbort = false;
    let wokeWithLiveStop = false;
    const h = await createHost({
      curateConfig: { idleTidyEnabled: true },
      afterExt: (pi) => {
        pi.on("agent_before_settle", (e, ctx) => {
          if (shouldAbort && e.entries.some((d) => d.type === "compaction")) {
            shouldAbort = false;
            ctx.abort();
          }
        });
      },
      responses: () => [
        fauxAssistantMessage("work finished"),
        (ctx) => {
          const allText = JSON.stringify(ctx.messages);
          shouldAbort = true;
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId: parseDraftId(allText), sections: { Task: "idle handoff" } })],
            { stopReason: "toolUse" },
          );
        },
        fauxAssistantMessage("closing"),
        (ctx) => {
          wokeWithLiveStop = JSON.stringify(ctx.messages).includes("End this run now.");
          return fauxAssistantMessage("awake");
        },
      ],
    });
    try {
      await h.session.prompt("ordinary work ".repeat(200), { source: "rpc" });
      await h.session.waitForIdle();
      expect(h.timers.length).toBeGreaterThan(0);
      h.timers[h.timers.length - 1]!.fire();
      await h.session.waitForIdle();
      expect(h.busEvents).toEqual(["busy", "idle"]);

      await h.session.sendCustomMessage({ customType: "job-done", content: "Background job done", display: true }, { triggerTurn: true });
      await h.session.waitForIdle();
      expect(wokeWithLiveStop).toBe(false);
    } finally {
      h.dispose();
    }
  });

  test("B3: with kept post-cutoff tail, excluded protocol custom_messages from earlier boundary handlers do not leak into W2", async () => {
    let draftId = "";
    let armed = false;
    let w2Text = "";
    const h = await createHost({
      beforeExt: (pi) => {
        pi.on("agent_before_settle", (e) => {
          if (!armed) return;
          armed = false;
          return {
            entries: [
              ...e.entries,
              { type: "custom_message", customType: "note-context/reminder", content: "PEER_REMINDER", display: true },
              { type: "custom_message", customType: "custom-nudge", content: "TAGGED_PROTOCOL", display: true, details: { piKind: "protocol" } },
              { type: "custom_message", customType: "business-note", content: "HAND_OFF_FACT", display: true },
            ],
          };
        });
      },
      responses: () => [
        fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" }),
        (ctx) => {
          draftId = parseDraftId(lastToolText(ctx));
          return fauxAssistantMessage("Preview done");
        },
        () => {
          armed = true;
          return fauxAssistantMessage([fauxToolCall("new_context", { draftId, sections: { Task: "carry" } })], { stopReason: "toolUse" });
        },
        fauxAssistantMessage("submitted"),
        (ctx) => {
          w2Text = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("ok");
        },
      ],
    });
    try {
      await h.session.prompt("preview task");
      await h.session.prompt("REAL_SECOND_USER");
      expect(w2Text).toContain("REAL_SECOND_USER");
      expect(w2Text).toContain("HAND_OFF_FACT");
      expect(w2Text).not.toContain("PEER_REMINDER");
      expect(w2Text).not.toContain("TAGGED_PROTOCOL");
    } finally {
      h.dispose();
    }
  });

  test("B4: concurrent boundary context_edit invalidating maintenance attempt #2 exhausts cap instead of looping back to #1", async () => {
    let edited = false;
    const h = await createHost({
      curateConfig: { reminderThresholdTokens: 8_000, fallbackThresholdTokens: 16_000 },
      beforeExt: (pi) => {
        pi.on("turn_end", (e, ctx) => {
          const branch = ctx.sessionManager.getBranch();
          const mCount = branch.filter((x) => x.type === "custom_message" && x.customType === "pi-curate/maintenance").length;
          if (!edited && mCount === 2) {
            const firstUser = branch.find((x) => x.type === "message" && x.message.role === "user");
            if (firstUser) {
              edited = true;
              return { entries: [...e.entries, { type: "context_edit", targetId: firstUser.id, replacement: { content: "edited user" } }] };
            }
          }
          return undefined;
        });
      },
      responses: () => [
        fauxAssistantMessage("first miss"),
        fauxAssistantMessage("second miss"),
        (ctx) => {
          const allText = JSON.stringify(ctx.messages);
          return fauxAssistantMessage([fauxToolCall("new_context", { draftId: parseDraftId(allText), sections: { Task: "try2" } })], { stopReason: "toolUse" });
        },
        fauxAssistantMessage("after edit"),
        fauxAssistantMessage("done"),
      ],
    });
    try {
      await h.session.prompt("heavy payload ".repeat(8_000));
      const maint = h.sessionManager
        .getBranch()
        .filter((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance")
        .map((e) => (e.type === "custom_message" ? (e.details as { attempt?: number })?.attempt : undefined));
      expect(maint).toEqual([1, 2]);
    } finally {
      h.dispose();
    }
  });

  test("A4/A6/A7/B5: session_tree resets idle-tidy timer, soft reminder window, and maintenance exhaustion across sibling branches", async () => {
    const h = await createHost({
      curateConfig: { idleTidyEnabled: true, reminderThresholdTokens: 8_000, fallbackThresholdTokens: 80_000 },
      responses: () => [
        fauxAssistantMessage("root answer"),
        fauxAssistantMessage("branch A answer"),
        fauxAssistantMessage("branch A after reminder"),
        fauxAssistantMessage("branch B answer"),
        fauxAssistantMessage("branch B after reminder"),
      ],
    });
    try {
      await h.session.prompt("root short", { source: "rpc" });
      await h.session.waitForIdle();
      const rootLeaf = h.sessionManager.getLeafId()!;

      // Branch A triggers soft reminder & schedules idle timer
      await h.session.prompt("branch A medium ".repeat(4_500), { source: "rpc" });
      await h.session.waitForIdle();
      const timerCountBeforeNav = h.timers.length;
      const remindersA = h.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "pi-curate/reminder");
      expect(remindersA.length).toBe(1);

      // Navigate back to root -> idle timer must be cancelled and sibling branch B must still get its own reminder
      await h.session.navigateTree(rootLeaf, { summarize: false });
      expect(h.timers[timerCountBeforeNav - 1]!.cancelled).toBe(true);
      h.timers[timerCountBeforeNav - 1]!.fire();
      await h.session.waitForIdle();
      expect(h.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "pi-curate/idle-tidy").length).toBe(0);

      await h.session.prompt("branch B medium ".repeat(4_500), { source: "rpc" });
      await h.session.waitForIdle();
      const remindersB = h.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "pi-curate/reminder");
      expect(remindersB.length).toBe(1);
    } finally {
      h.dispose();
    }
  });

  test("B5/A7: exhausting maintenance on branch A does not skip model curation on sibling branch B", async () => {
    const h = await createHost({
      curateConfig: { reminderThresholdTokens: 8_000, fallbackThresholdTokens: 16_000 },
      responses: () => [
        fauxAssistantMessage("root ok"),
        fauxAssistantMessage("A miss 0"),
        fauxAssistantMessage("A miss 1"),
        fauxAssistantMessage("A miss 2"),
        fauxAssistantMessage("A post fallback"),
        fauxAssistantMessage("B turn 1"),
        fauxAssistantMessage("B turn 2"),
        fauxAssistantMessage("B turn 3"),
        fauxAssistantMessage("B post"),
      ],
    });
    try {
      await h.session.prompt("root short");
      const rootLeaf = h.sessionManager.getLeafId()!;

      // Branch A exhausts maintenance attempts (1, 2) -> mechanical fallback
      await h.session.prompt("heavy A ".repeat(9_000));
      const maintA = h.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance");
      expect(maintA.length).toBe(2);

      // Navigate back to root and push sibling branch B over fallback threshold
      await h.session.navigateTree(rootLeaf, { summarize: false });
      await h.session.prompt("heavy B ".repeat(9_000));
      const maintB = h.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance");
      expect(maintB.length).toBe(2);
    } finally {
      h.dispose();
    }
  });

  test("B7 & INC1: expired W1 reminder does not suppress W2 reminder; restarted session expires old reminder draftId prompt", async () => {
    // Part 1: restart expires old reminder submit offer while preserving dedup
    const sm = SessionManager.inMemory(tmpRoot);
    const h1 = await createHost({
      sessionManager: sm,
      curateConfig: { reminderThresholdTokens: 8_000, fallbackThresholdTokens: 80_000 },
      responses: () => [fauxAssistantMessage("w1 initial"), fauxAssistantMessage("w1 ok")],
    });
    try {
      await h1.session.prompt("big w1 prompt ".repeat(5_000));
    } finally {
      h1.dispose();
    }
    let seenAfterRestart = "";
    const h2 = await createHost({
      sessionManager: sm,
      curateConfig: { reminderThresholdTokens: 8_000, fallbackThresholdTokens: 80_000 },
      responses: () => [
        (ctx) => {
          seenAfterRestart = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("restarted ok");
        },
      ],
    });
    try {
      await h2.session.prompt("follow up after restart");
      // Must not offer the dead draftId for direct submission, and must not emit a second W1 reminder
      expect(seenAfterRestart).toContain("supplied draftId expired after restart");
      expect(seenAfterRestart).not.toContain("submit its draftId directly");
      const reminders = sm.getBranch().filter((e) => e.type === "custom_message" && e.customType === "pi-curate/reminder");
      expect(reminders.length).toBe(1);
    } finally {
      h2.dispose();
    }
  });

  test("B9: peer extension compaction in same turn_end suppresses stale maintenance prompt", async () => {
    let compactedOnce = false;
    const h = await createHost({
      curateConfig: { reminderThresholdTokens: 8_000, fallbackThresholdTokens: 16_000 },
      beforeExt: (pi) => {
        pi.on("turn_end", (e) => {
          if (compactedOnce) return undefined;
          compactedOnce = true;
          return { entries: [...e.entries, { type: "compaction", summary: "PEER COMPACT", firstKeptEntryId: null }] };
        });
      },
      responses: () => [fauxAssistantMessage("first response"), fauxAssistantMessage("second")],
    });
    try {
      await h.session.prompt("huge prompt ".repeat(10_000));
      const maint = h.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === "pi-curate/maintenance");
      expect(maint.length).toBe(0);
    } finally {
      h.dispose();
    }
  });

  test("A8: late business toolResult preceded by an external user message still pulls cut back to owning assistant and cleans preview", async () => {
    let injected = false;
    let draftId = "";
    let w2Messages: TranscriptContext["messages"] = [];
    const h = await createHost({
      customTools: (pi) => {
        pi.registerTool({
          name: "dump",
          label: "Dump",
          description: "Returns a business payload",
          parameters: Type.Object({ tag: Type.String() }),
          async execute(_id, params) {
            return { content: [{ type: "text", text: `BUSINESS_PAYLOAD_${params.tag}` }], details: {} };
          },
        });
      },
      afterExt: (pi) => {
        pi.on("tool_execution_end", (event, ctx) => {
          if (!injected && event.toolName === "new_context") {
            injected = true;
            (ctx.sessionManager as SessionManager).appendMessage({ role: "user", content: "EXTERNAL_USER_BETWEEN", timestamp: Date.now() });
          }
        });
      },
      responses: () => [
        fauxAssistantMessage(
          [
            fauxToolCall("new_context", {}, { id: "c-prev" }),
            fauxToolCall("dump", { tag: "LATE" }, { id: "c-dump" }),
          ],
          { stopReason: "toolUse" },
        ),
        (ctx) => {
          const allText = JSON.stringify(ctx.messages);
          draftId = parseDraftId(allText);
          return fauxAssistantMessage([fauxToolCall("new_context", { draftId, sections: { Task: "roll" } })], { stopReason: "toolUse" });
        },
        fauxAssistantMessage("done submitting"),
        (ctx) => {
          w2Messages = ctx.messages;
          return fauxAssistantMessage("w2 done");
        },
      ],
    });
    try {
      await h.session.prompt("start mixed batch");
      const w2Str = JSON.stringify(w2Messages);
      expect(w2Str).toContain("BUSINESS_PAYLOAD_LATE");
      expect(w2Str).toContain("EXTERNAL_USER_BETWEEN");
      expect(w2Str).not.toContain("[pi-curate outline]");
      // The owning assistant calling dump must be kept before its toolResult
      const dumpResIdx = w2Messages.findIndex((m) => m.role === "toolResult" && JSON.stringify(m).includes("BUSINESS_PAYLOAD_LATE"));
      const ownerIdx = w2Messages.findIndex((m) => m.role === "assistant" && JSON.stringify(m).includes("c-dump"));
      expect(ownerIdx).toBeGreaterThanOrEqual(0);
      expect(ownerIdx).toBeLessThan(dumpResIdx);
    } finally {
      h.dispose();
    }
  });

  test("INC2: context_with_system mutating event.messages system sections triggers unpersisted guard and resets calibration to 1.0", async () => {
    let previewText = "";
    const extra = "NONPERSISTENT_SYSTEM_MARK ".repeat(2_000);
    const h = await createHost({
      beforeExt: (pi) => {
        pi.on("context_with_system" as any, (e: any) => {
          const sys = e.messages?.find((m: any) => m.role === "system");
          if (sys) sys.sections = { ...(sys.sections ?? {}), ephemeral: extra };
          return { messages: e.messages };
        });
      },
      responses: () => [
        fauxAssistantMessage("first turn"),
        fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" }),
        (ctx) => {
          previewText = lastToolText(ctx);
          return fauxAssistantMessage("done");
        },
      ],
    });
    try {
      await h.session.prompt("hello");
      await h.session.prompt("preview now");
      expect(previewText).toContain("[pi-curate outline]");
      expect(previewText).not.toContain("live scale");
    } finally {
      h.dispose();
    }
  });

  test("Follow-up A7: legacy out-of-window entry with null content does not crash indexBranch or buildOutlineDraft", () => {
    const nullUser = mkEntry({ id: "u-null", type: "message", message: { role: "user", content: null, timestamp: 1 } });
    const nullAsst = mkEntry({ id: "a-null", type: "message", message: { role: "assistant", content: null, timestamp: 2 } });
    const comp = mkEntry({ id: "c-null", type: "compaction", summary: "prior", firstKeptEntryId: "u-ok", tokensBefore: 100 });
    const okUser = mkEntry({ id: "u-ok", type: "message", message: { role: "user", content: "current work", timestamp: 3 } });
    const branch = [nullUser, nullAsst, comp, okUser];

    expect(() => indexBranch(branch)).not.toThrow();
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s-null",
      window: 2,
      branch,
      context: [comp, okUser],
      snapshotCutoffId: "u-ok",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    expect(draft.byId.has("u-ok")).toBe(true);
  });

  test("Follow-up B13: agentDirOf leaves ~\\x untouched on POSIX platforms", () => {
    if (process.platform !== "win32") {
      expect(agentDirOf({ HOME: "/tmp/fakehome", PI_CODING_AGENT_DIR: "~\\x" })).toBe("~\\x");
    }
  });

  test("Follow-up B2: indexBranch respects same-batch boundaryDrafts when filtering inherited sources", () => {
    const u1 = mkEntry({ id: "u-b2", type: "message", message: { role: "user", content: "keep me", timestamp: 1 } });
    const hideDraft: SessionBoundaryDraft[] = [{ type: "context_edit", targetId: "u-b2", replacement: null }];
    const itemsAfterHide = indexBranch([u1], hideDraft);
    expect(itemsAfterHide.find((i) => i.id === "u-b2")?.omitted).toBe(true);

    const hideEntry = mkEntry({ id: "ed-b2", type: "context_edit", targetId: "u-b2", replacement: null });
    const restoreDraft: SessionBoundaryDraft[] = [{ type: "context_edit", targetId: "u-b2", replacement: { content: "restored" } }];
    const itemsAfterRestore = indexBranch([u1, hideEntry], restoreDraft);
    expect(itemsAfterRestore.find((i) => i.id === "u-b2")?.omitted).toBeUndefined();
  });

  test("Follow-up B11: maintenance #2 created in same turn_end as peer context_edit stays valid and completes curated submission", async () => {
    let edited = false;
    const h = await createHost({
      curateConfig: { reminderThresholdTokens: 8_000, fallbackThresholdTokens: 16_000 },
      beforeExt: (pi) => {
        pi.on("turn_end", (e, ctx) => {
          const branch = ctx.sessionManager.getBranch();
          const hasMaint1 = branch.some((x) => x.type === "custom_message" && x.customType === "pi-curate/maintenance");
          if (!edited && hasMaint1) {
            const firstUser = branch.find((x) => x.type === "message" && x.message.role === "user");
            if (firstUser) {
              edited = true;
              return { entries: [...e.entries, { type: "context_edit", targetId: firstUser.id, replacement: { content: "updated user body" } }] };
            }
          }
          return undefined;
        });
      },
      responses: () => [
        fauxAssistantMessage("initial big"),
        (ctx) =>
          fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId: parseDraftId(JSON.stringify(ctx.messages)), sections: { Task: "try1" } })],
            { stopReason: "toolUse" },
          ),
        (ctx) => {
          const maintMsgs = ctx.messages.filter(
            (m) => (m as { role?: string; customType?: string }).role === "custom" && (m as { customType?: string }).customType === "pi-curate/maintenance",
          );
          const latestMaint = JSON.stringify(maintMsgs[maintMsgs.length - 1] ?? ctx.messages);
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId: parseDraftId(latestMaint), sections: { Task: "try2 curated" } })],
            { stopReason: "toolUse" },
          );
        },
        fauxAssistantMessage("end try2"),
        fauxAssistantMessage("w2 after curated"),
      ],
    });
    try {
      await h.session.prompt("heavy payload ".repeat(9_000));
      const comp = h.sessionManager.getBranch().find((e) => e.type === "compaction");
      expect(comp).toBeDefined();
      expect((comp?.type === "compaction" ? (comp.details as { curated?: boolean })?.curated : false)).toBe(true);
    } finally {
      h.dispose();
    }
  });

  test("Follow-up INC1: persisted system prompt delta in before_agent_start does not falsely disable live calibration", async () => {
    let previewText = "";
    let turn = 0;
    const h = await createHost({
      beforeExt: (pi) => {
        pi.on("before_agent_start", (event) => {
          turn++;
          if (turn >= 2) {
            event.systemPromptOptions.sections = {
              ...event.systemPromptOptions.sections,
              persisted_extra: "PERSISTED_DELTA_SECTION ".repeat(200),
            };
          }
        });
      },
      responses: () => [
        fauxAssistantMessage("turn 1"),
        fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" }),
        (ctx) => {
          previewText = lastToolText(ctx);
          return fauxAssistantMessage("turn 2 done");
        },
      ],
    });
    try {
      await h.session.prompt("first user turn");
      await h.session.prompt("second user turn with persisted delta");
      expect(previewText).toContain("[pi-curate outline]");
      expect(previewText).toContain("live scale");
    } finally {
      h.dispose();
    }
  });
});
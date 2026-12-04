import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { fitHandoffToBudget, renderHandoffSummary } from "../src/blocks.ts";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.ts";
import { computeSameModelCalibration, estimateTextTokens } from "../src/gate.ts";
import { indexBranch, searchHistory } from "../src/history.ts";
import { resolveOutlineBudgetTokens, resolveThresholds } from "../src/maintenance.ts";
import { buildOutlineDraft, renderOutlinePage, validateAndMaterialize } from "../src/outline.ts";

let seq = 0;
function mkEntry(partial: Record<string, unknown>): SessionEntry {
  const id = (partial["id"] as string) ?? `e${++seq}`;
  return {
    id,
    parentId: null,
    timestamp: "2026-12-03T08:00:00.000Z",
    ...partial,
  } as unknown as SessionEntry;
}

describe("blocks, multi-script estimator, provenance, calibration, and regressions", () => {
  test("regression B9: multi-script estimator charges CJK, Hangul, fullwidth, and supplementary ideographs densely", () => {
    expect(estimateTextTokens("a".repeat(1000))).toBeLessThan(350);
    expect(estimateTextTokens("汉".repeat(1000))).toBe(1000);
    expect(estimateTextTokens("한".repeat(1000))).toBe(1000);
    expect(estimateTextTokens("Ａ".repeat(1000))).toBe(1000);
    expect(estimateTextTokens("𠀀".repeat(1000))).toBe(3000);
  });

  test("regression B8 & A9: fitHandoffToBudget strictly enforces maxHandoffTokens for CJK vars snapshot and mechanical fallback", () => {
    const hugeCjkVars = "中文变量名".repeat(10_000);
    const fittedVars = fitHandoffToBudget(
      {
        window: 2,
        previousWindow: 1,
        reason: "model",
        curated: true,
        sections: [{ name: "Task", body: "Ship v2.", window: 2, tokens: 10 }],
        items: [],
        codemodeVarsLine: hugeCjkVars,
      },
      1_000,
    );
    expect(estimateTextTokens(fittedVars.summary)).toBeLessThanOrEqual(1_000);

    // Mechanical fallback adding fallback warning on top of near-limit inherited sections/items still stays <= budget
    const bigItems = Array.from({ length: 6 }, (_, i) => ({
      id: `r1-${i}`,
      kind: "rewrite" as const,
      label: `Item ${i}`,
      body: "word ".repeat(400),
      sources: [`src-${i}`],
      window: 1,
      tokens: 600,
    }));
    const fallback = fitHandoffToBudget(
      {
        window: 3,
        previousWindow: 2,
        reason: "fallback",
        curated: false,
        sections: [{ name: "Next", body: "Old unverified next step.", window: 2, tokens: 10 }],
        items: bigItems,
        codemodeVarsLine: null,
      },
      1_200,
    );
    expect(estimateTextTokens(fallback.summary)).toBeLessThanOrEqual(1_200);
    expect(fallback.summary).toContain("Prior Next (unverified — rollover fallback)");
    expect(fallback.summary).not.toContain("[section name=Next ");
  });

  test("regression A8/B7: citing inherited section in rewrite sources is rejected; no synthetic IDs ever enter sources", () => {
    const prevComp = mkEntry({
      id: "c1",
      type: "compaction",
      summary: "prev",
      firstKeptEntryId: "c1",
      tokensBefore: 1000,
      details: {
        kind: "pi-curate/rollover",
        version: 1,
        window: 2,
        reason: "model",
        curated: true,
        sections: [{ name: "Task", body: "Active goal", window: 2, tokens: 10 }],
        items: [],
      },
    });
    const u1 = mkEntry({ id: "u1", type: "message", message: { role: "user", content: "Do next", timestamp: 2 } });
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s1",
      window: 2,
      branch: [prevComp, u1],
      context: [prevComp, u1],
      snapshotCutoffId: "u1",
      config: DEFAULT_CONFIG,
      reason: "model",
    });

    const r1 = validateAndMaterialize({
      draft,
      submission: {
        draftId: draft.draftId,
        items: [{ id: "r3-1", label: "Try citing section", body: "nope", sources: ["Task"] }],
      },
      config: DEFAULT_CONFIG,
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.errors[0]).toContain("cannot cite model summary section");

    const r2 = validateAndMaterialize({
      draft,
      submission: {
        draftId: draft.draftId,
        items: [{ id: "r3-2", label: "Try citing sec prefix", body: "nope", sources: ["sec:Task"] }],
      },
      config: DEFAULT_CONFIG,
    });
    expect(r2.ok).toBe(false);
  });

  test("regression A4/B4: omitted assistant entry NEVER leaks hidden toolCall args via visible toolResult in outline or keep", () => {
    const a1 = mkEntry({
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "/srv/SECRET_HIDDEN_PATH/creds.env" } }],
        timestamp: 1,
      },
    });
    const r1 = mkEntry({
      id: "r1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc1",
        toolName: "read",
        content: [{ type: "text", text: "public non-secret result" }],
        isError: false,
        timestamp: 2,
      },
    });
    const ce = mkEntry({ id: "ce1", type: "context_edit", targetId: "a1", replacement: null });
    const branch = [a1, r1, ce];

    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s-hide",
      window: 1,
      branch,
      context: branch,
      snapshotCutoffId: "r1",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    const page = renderOutlinePage(draft, 1, DEFAULT_CONFIG);
    expect(page).not.toContain("SECRET_HIDDEN_PATH");
    const v = validateAndMaterialize({
      draft,
      submission: { draftId: draft.draftId, keep: ["r1"] },
      config: DEFAULT_CONFIG,
    });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.summary).not.toContain("SECRET_HIDDEN_PATH");
      expect(v.items[0]!.sources).toEqual(["r1"]); // never cites omitted a1
    }
  });

  test("regression B6: imported session reusing toolCallId across turns pairs each toolResult with its nearest preceding call", () => {
    const a1 = mkEntry({
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "read_0", name: "read", arguments: { path: "old/A.ts" } },
          { type: "toolCall", id: "read_1", name: "read", arguments: { path: "old/B.ts" } },
        ],
        timestamp: 1,
      },
    });
    // Out-of-order results for turn 1
    const r1b = mkEntry({
      id: "r1b",
      type: "message",
      message: { role: "toolResult", toolCallId: "read_1", toolName: "read", content: [{ type: "text", text: "data from old/B" }], isError: false, timestamp: 2 },
    });
    const r1a = mkEntry({
      id: "r1a",
      type: "message",
      message: { role: "toolResult", toolCallId: "read_0", toolName: "read", content: [{ type: "text", text: "data from old/A" }], isError: false, timestamp: 3 },
    });
    // Turn 2 reuses the exact same toolCallIds!
    const a2 = mkEntry({
      id: "a2",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "read_0", name: "read", arguments: { path: "new/B.ts" } },
          { type: "toolCall", id: "read_1", name: "read", arguments: { path: "new/A.ts" } },
        ],
        timestamp: 4,
      },
    });
    const r2a = mkEntry({
      id: "r2a",
      type: "message",
      message: { role: "toolResult", toolCallId: "read_0", toolName: "read", content: [{ type: "text", text: "data from new/B" }], isError: false, timestamp: 5 },
    });
    const branch = [a1, r1b, r1a, a2, r2a];

    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s-imp",
      window: 1,
      branch,
      context: branch,
      snapshotCutoffId: "r2a",
      config: DEFAULT_CONFIG,
      reason: "model",
    });
    expect(draft.byId.get("r1a")!.verbatimBody).toContain("old/A.ts");
    expect(draft.byId.get("r1a")!.verbatimBody).not.toContain("new/B.ts");
    expect(draft.byId.get("r1a")!.rawSources).toEqual(["a1", "r1a"]);
    expect(draft.byId.get("r1b")!.verbatimBody).toContain("old/B.ts");
    expect(draft.byId.get("r2a")!.verbatimBody).toContain("new/B.ts");
    expect(draft.byId.get("r2a")!.rawSources).toEqual(["a2", "r2a"]);
  });

  test("regression A7: codemode description priority is arguments.description -> details.facts -> code first line", () => {
    const a1 = mkEntry({
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "cm1", name: "codemode", arguments: { code: "const x = 1;\nreturn x;" } },
          { type: "toolCall", id: "cm2", name: "codemode", arguments: { description: "Explicit summary", code: "const y = 2;" } },
        ],
        timestamp: 1,
      },
    });
    const r1 = mkEntry({
      id: "r1",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "cm1",
        toolName: "codemode",
        content: [{ type: "text", text: "ok" }],
        details: { facts: { files: ["/tmp/foo.ts"], commits: ["abc1234 feat: x"] } },
        isError: false,
        timestamp: 2,
      },
    });
    const r2 = mkEntry({
      id: "r2",
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "cm2",
        toolName: "codemode",
        content: [{ type: "text", text: "ok" }],
        details: { facts: { files: ["/tmp/bar.ts"] } },
        isError: false,
        timestamp: 3,
      },
    });
    const items = indexBranch([a1, r1, r2]);
    const h1 = items.find((i) => i.id === "r1")!;
    const h2 = items.find((i) => i.id === "r2")!;
    expect(h1.label).toContain("edited /tmp/foo.ts"); // facts beats raw code first line!
    expect(h2.label).toBe("codemode: Explicit summary"); // explicit description beats facts!
    const descHits = searchHistory(items, { query: "Explicit summary" }).hits;
    expect(descHits.some((h) => h.id === "r2" && h.matchedIn === "label")).toBe(true);
  });

  test("same-model calibration ignores other models after mid-session switch and refuses to inflate when system overhead is unknown", () => {
    const u1 = mkEntry({ id: "u1", type: "message", message: { role: "user", content: "word ".repeat(300), timestamp: 1 } });
    const aOldModel = mkEntry({
      id: "a1",
      type: "message",
      message: {
        role: "assistant",
        provider: "prov-a",
        model: "model-old",
        content: [{ type: "text", text: "done" }],
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 },
        stopReason: "stop",
        timestamp: 2,
      },
    });
    const ctx = [u1, aOldModel];
    // Switched to model-new: must NOT reuse model-old's calibration!
    expect(
      computeSameModelCalibration({ context: ctx, activeProvider: "prov-b", activeModelId: "model-new", systemOverheadTokens: 200 }),
    ).toEqual({ factor: 1, calibrated: false });
    // Same model, but unknown system overhead -> must NOT inflate!
    expect(
      computeSameModelCalibration({ context: ctx, activeProvider: "prov-a", activeModelId: "model-old", systemOverheadTokens: null }),
    ).toEqual({ factor: 1, calibrated: false });
    // Same model with known system overhead -> calibrates cleanly within [0.5, 2.5]
    const cal = computeSameModelCalibration({
      context: ctx,
      activeProvider: "prov-a",
      activeModelId: "model-old",
      systemOverheadTokens: 300,
    });
    expect(cal.calibrated).toBe(true);
    expect(cal.factor).toBeGreaterThanOrEqual(0.5);
    expect(cal.factor).toBeLessThanOrEqual(2.5);
  });

  test("resolveThresholds honors direct 480K/840K on 1M models and keeps reminder < fallback on small models", () => {
    const big = resolveThresholds({
      physicalWindow: 1_000_000,
      reserveTokens: 16_384,
      reminderThresholdTokens: 480_000,
      fallbackThresholdTokens: 840_000,
    });
    expect(big.reminderTokens).toBe(480_000);
    expect(big.fallbackTokens).toBe(840_000);

    const small = resolveThresholds({
      physicalWindow: 128_000,
      reserveTokens: 16_384,
      reminderThresholdTokens: 480_000,
      fallbackThresholdTokens: 840_000,
    });
    expect(small.fallbackTokens).toBeLessThan(128_000 - 16_384);
    expect(small.reminderTokens).toBeLessThan(small.fallbackTokens);
  });

  test("paginates outlines >4K and reads legacy note-context notebook + v1 compaction read-only", () => {
    const legacyNote = mkEntry({
      id: "n-leg",
      type: "custom",
      customType: "note-context/notebook",
      data: { revision: 2, sections: { Task: "Legacy notebook item" } },
    });
    const entries: SessionEntry[] = [legacyNote];
    for (let i = 0; i < 30; i++) {
      entries.push(
        mkEntry({
          id: `m-${i}`,
          type: "message",
          message: { role: "user", content: `Task item #${i}: ${"detail ".repeat(12)}`, timestamp: i + 1 },
        }),
      );
    }
    const cfg = { ...DEFAULT_CONFIG, maxOutlineTokens: 700 };
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s-p",
      window: 1,
      branch: entries,
      context: entries,
      snapshotCutoffId: "m-29",
      config: cfg,
      reason: "model",
    });
    expect(draft.pages.length).toBeGreaterThan(1);
    expect(renderOutlinePage(draft, 1, cfg)).toContain("Pagination:");
    expect(searchHistory(indexBranch(entries), { query: "Legacy notebook item" }).hits).toHaveLength(1);
    expect(renderHandoffSummary({ window: 2, previousWindow: 1, reason: "model", curated: true, sections: [], items: [] })).toContain(
      "No sections or items carried forward",
    );
  });

  test("parseConfig defaults excludeCustomTypes to ['day-pulse'] and allows explicit override or empty array", () => {
    expect(parseConfig({}).excludeCustomTypes).toEqual(["day-pulse"]);
    expect(parseConfig({ excludeCustomTypes: [] }).excludeCustomTypes).toEqual([]);
    expect(parseConfig({ excludeCustomTypes: ["day-pulse", "custom-heartbeat", "  ", 123] }).excludeCustomTypes).toEqual([
      "day-pulse",
      "custom-heartbeat",
    ]);
  });

  test("DEFAULT_CONFIG raises maxOutlineTokens to 16000 and resolveOutlineBudgetTokens caps by remaining headroom", () => {
    expect(DEFAULT_CONFIG.maxOutlineTokens).toBe(16_000);

    // 1M window at fallback: plenty of headroom -> full 16K
    expect(
      resolveOutlineBudgetTokens({
        configuredMaxOutlineTokens: 16_000,
        physicalWindow: 1_000_000,
        currentUsageTokens: 840_000,
        reserveTokens: 16_384,
      }),
    ).toBe(16_000);

    // 200K window at fallback (remaining after effectiveReserve = 8000): capped safely below 8000 without collapsing to 512
    const t200 = resolveThresholds({
      physicalWindow: 200_000,
      reserveTokens: 16_384,
      reminderThresholdTokens: 480_000,
      fallbackThresholdTokens: 840_000,
    });
    const cap200 = resolveOutlineBudgetTokens({
      configuredMaxOutlineTokens: 16_000,
      physicalWindow: 200_000,
      currentUsageTokens: t200.fallbackTokens,
      reserveTokens: 16_384,
    });
    expect(cap200).toBe(6_976);

    // 8K tiny window at fallback: degrades below 900 (compact mode) while staying >= 512 and <= remaining headroom (819)
    const t8 = resolveThresholds({
      physicalWindow: 8_192,
      reserveTokens: 16_384,
      reminderThresholdTokens: 480_000,
      fallbackThresholdTokens: 840_000,
    });
    const cap8 = resolveOutlineBudgetTokens({
      configuredMaxOutlineTokens: 16_000,
      physicalWindow: 8_192,
      currentUsageTokens: t8.fallbackTokens,
      reserveTokens: 16_384,
    });
    expect(cap8).toBeGreaterThanOrEqual(512);
    expect(cap8).toBeLessThan(900);
    expect(cap8).toBeLessThanOrEqual(8_192 - t8.fallbackTokens - 2_048);

    // Null usage or unknown physicalWindow falls back to configured static cap
    expect(
      resolveOutlineBudgetTokens({
        configuredMaxOutlineTokens: 16_000,
        physicalWindow: 200_000,
        currentUsageTokens: null,
        reserveTokens: 16_384,
      }),
    ).toBe(16_000);
    expect(
      resolveOutlineBudgetTokens({
        configuredMaxOutlineTokens: 16_000,
        physicalWindow: 0,
        currentUsageTokens: 50_000,
        reserveTokens: 16_384,
      }),
    ).toBe(16_000);
  });

  test("16K single-page fast path packs 200 entries onto 1 page and includes Zone 2 purpose-based curation hint", () => {
    const priorComp = mkEntry({
      id: "comp-prev",
      type: "compaction",
      summary: "prev",
      firstKeptEntryId: "comp-prev",
      tokensBefore: 100_000,
      details: {
        kind: "pi-curate/rollover",
        version: 1,
        window: 2,
        reason: "host",
        curated: true,
        sections: [{ name: "Decisions", body: "Keep logic simple.", window: 2, tokens: 10 }],
        items: [
          {
            id: "r2-summary",
            kind: "rewrite",
            label: "Prior milestone summary",
            body: "Old review details.",
            sources: ["comp-prev"],
            window: 2,
            tokens: 20,
          },
        ],
      },
    });
    const entries: SessionEntry[] = [priorComp];
    for (let i = 0; i < 200; i++) {
      entries.push(
        mkEntry({
          id: `u-${i}`,
          type: "message",
          message: { role: "user", content: `Work item #${i}: update module and run verify`, timestamp: i + 1 },
        }),
      );
    }

    const draft = buildOutlineDraft({
      origin: "idle_tidy",
      sessionId: "s-16k",
      window: 2,
      branch: entries,
      context: entries,
      snapshotCutoffId: "u-199",
      config: DEFAULT_CONFIG,
      reason: "host",
    });

    expect(draft.pages).toHaveLength(1);
    const rendered = renderOutlinePage(draft, 1, DEFAULT_CONFIG);
    expect(rendered).toContain("page 1/1");
    expect(rendered).toContain("u-0");
    expect(rendered).toContain("u-199");
    expect(rendered).toContain("keep only if it still constrains current work or needs later verification");
    expect(rendered).not.toContain("Do not paginate");
    expect(estimateTextTokens(rendered)).toBeLessThanOrEqual(DEFAULT_CONFIG.maxOutlineTokens);
  });

  test("idle_tidy allows pagination on multi-page overflow, and page hints adapt across first, middle, and last pages", () => {
    const entries: SessionEntry[] = [];
    for (let i = 0; i < 60; i++) {
      entries.push(
        mkEntry({
          id: `m-${i}`,
          type: "message",
          message: { role: "user", content: `Entry #${i}: ${"context detail ".repeat(8)}`, timestamp: i + 1 },
        }),
      );
    }
    const cfg = { ...DEFAULT_CONFIG, maxOutlineTokens: 950 };
    const draft = buildOutlineDraft({
      origin: "idle_tidy",
      sessionId: "s-mp",
      window: 1,
      branch: entries,
      context: entries,
      snapshotCutoffId: "m-59",
      config: cfg,
      reason: "host",
    });

    expect(draft.pages.length).toBeGreaterThanOrEqual(3);
    const lastPageNum = draft.pages.length;

    const p1 = renderOutlinePage(draft, 1, cfg);
    expect(p1).not.toContain("Do not paginate");
    expect(p1).toContain(`Inspect page ${lastPageNum}`);

    const p2 = renderOutlinePage(draft, 2, cfg);
    expect(p2).toContain(`viewing page 2/${lastPageNum}`);
    expect(p2).not.toContain("Page 2 holds older entries");
    expect(p2).toContain(`Inspect page ${lastPageNum}`);

    const pLast = renderOutlinePage(draft, lastPageNum, cfg);
    expect(pLast).toContain(`viewing latest page (${lastPageNum}/${lastPageNum}`);
    expect(pLast).not.toContain(`Inspect page ${lastPageNum}`);
  });

  test("maintenance overflow packs inherited + latest current onto 1 page with explicit omission notice and strict budget", () => {
    const priorComp = mkEntry({
      id: "comp-m",
      type: "compaction",
      summary: "prev",
      firstKeptEntryId: "comp-m",
      tokensBefore: 100_000,
      details: {
        kind: "pi-curate/rollover",
        version: 1,
        window: 2,
        reason: "host",
        curated: true,
        sections: [{ name: "Decisions", body: "No complex logic.", window: 2, tokens: 12 }],
        items: [
          {
            id: "keep-principle",
            kind: "verbatim",
            label: "User principle",
            body: "Keep it simple.",
            sources: ["comp-m"],
            window: 2,
            tokens: 15,
          },
        ],
      },
    });
    const entries: SessionEntry[] = [priorComp];
    for (let i = 0; i < 60; i++) {
      entries.push(
        mkEntry({
          id: `cur-${i}`,
          type: "message",
          message: { role: "user", content: `Turn #${i}: ${"recent work details ".repeat(6)}`, timestamp: i + 1 },
        }),
      );
    }

    // Tight dynamic cap (e.g. 850t -> compact mode on small window)
    const draft = buildOutlineDraft({
      origin: "maintenance",
      sessionId: "s-maint",
      window: 2,
      branch: entries,
      context: entries,
      snapshotCutoffId: "cur-59",
      config: DEFAULT_CONFIG,
      maxOutlineTokens: 850,
      reason: "fallback",
    });

    expect(draft.pages).toHaveLength(1);
    expect(draft.maintenanceOmittedCount).toBeGreaterThan(0);
    const rendered = renderOutlinePage(draft, 1, DEFAULT_CONFIG);
    expect(rendered).toContain("page 1/1");
    expect(rendered).toContain("keep-principle");
    expect(rendered).toContain("cur-59");
    expect(rendered).not.toContain("cur-0");
    expect(rendered).toContain("Do not paginate");
    expect(rendered).toContain("omitted");
    expect(rendered).toContain("keep if still constraining current work");
    expect(estimateTextTokens(rendered)).toBeLessThanOrEqual(850);
  });

  test("QeAS B4: maintenance overflow still packs latest short current entries when inherited items only partially fit", () => {
    const inheritedItems = Array.from({ length: 12 }, (_, i) => ({
      id: `inh-${i}`,
      kind: "verbatim" as const,
      label: `Long inherited constraint #${i}: ${"constraint_clause ".repeat(4)}`,
      body: "keep",
      sources: [`s-${i}`],
      window: 2,
      tokens: 30,
    }));
    const priorComp = mkEntry({
      id: "comp-b4",
      type: "compaction",
      summary: "prev",
      firstKeptEntryId: "comp-b4",
      tokensBefore: 10_000,
      details: {
        kind: "pi-curate/rollover",
        version: 1,
        window: 2,
        reason: "host",
        curated: true,
        sections: [],
        items: inheritedItems,
      },
    });
    const entries: SessionEntry[] = [
      priorComp,
      mkEntry({ id: "cur-short", type: "message", message: { role: "user", content: "Fix confirmed.", timestamp: 1 } }),
    ];
    const draft = buildOutlineDraft({
      origin: "maintenance",
      sessionId: "s-b4",
      window: 2,
      branch: entries,
      context: entries,
      snapshotCutoffId: "cur-short",
      config: DEFAULT_CONFIG,
      maxOutlineTokens: 656,
      reason: "fallback",
    });
    const rendered = renderOutlinePage(draft, 1, DEFAULT_CONFIG);
    expect(draft.pages).toHaveLength(1);
    expect(rendered).toContain("cur-short");
    expect(estimateTextTokens(rendered)).toBeLessThanOrEqual(656);
  });

  test("QeAS INC1: multi-page pagination never drops entry IDs at the tail of page 1 due to longer first-page hint", () => {
    const entries: SessionEntry[] = Array.from({ length: 140 }, (_, i) =>
      mkEntry({ id: `e-${String(i).padStart(4, "0")}`, type: "message", message: { role: "user", content: `Short #${i}`, timestamp: i + 1 } }),
    );
    const cfg = { ...DEFAULT_CONFIG, maxOutlineTokens: 1_000 };
    const draft = buildOutlineDraft({
      origin: "model",
      sessionId: "s-inc1",
      window: 1,
      branch: entries,
      context: entries,
      snapshotCutoffId: "e-0139",
      config: cfg,
      reason: "model",
    });
    const allRendered = draft.pages.map((_, idx) => renderOutlinePage(draft, idx + 1, cfg)).join("\n");
    for (const e of entries) {
      expect(allRendered).toContain(e.id);
    }
  });
});

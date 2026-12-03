import { describe, expect, test } from "bun:test";
import type { SessionBoundaryDraft, SessionEntry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG } from "../src/config.ts";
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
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
import { createPiCurateExtension } from "../src/index.ts";

const tmpRoot = mkdtempSync(join(tmpdir(), "pi-curate-v2-3w-"));
const savedAgentDir = process.env["PI_CODING_AGENT_DIR"];
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=";
let runSeq = 0;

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

function assertMessageIntegrity(messages: readonly any[]) {
  const seenCallIds = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "toolCall") seenCallIds.add(p.id);
      }
    } else if (m.role === "toolResult") {
      expect(seenCallIds.has(m.toolCallId)).toBe(true);
    }
  }
}

async function createHost(opts: {
  responses: (seen: TranscriptContext[]) => FauxResponseStep[];
  curateConfig?: Record<string, unknown>;
  beforeExtensions?: ExtensionFactory[];
  extraExtensions?: ExtensionFactory[];
}) {
  const agentDir = join(tmpRoot, `agent-${++runSeq}`);
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ compaction: { reserveTokens: 1_000, keepRecentTokens: 800 } }),
  );
  process.env["PI_CODING_AGENT_DIR"] = agentDir;

  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 200_000, input: ["text", "image"] }] });
  const seen: TranscriptContext[] = [];
  faux.setResponses(opts.responses(seen));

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
      createPiCurateExtension({
        minReclaimTokens: 500,
        maxHandoffTokens: 32_000,
        maxSectionsTokens: 10_000,
        maxSectionTokens: 3_000,
        maxKeepItemTokens: 6_000,
        maxRewriteItemTokens: 3_000,
        maxOutlineTokens: 4_000,
        ...opts.curateConfig,
      }),
      (pi) => {
        pi.registerTool({
          name: "fetch_small",
          label: "Fetch Small",
          description: "Returns a compact payload",
          parameters: Type.Object({ description: Type.Optional(Type.String()), tag: Type.String() }),
          async execute(_id, params) {
            await new Promise((r) => setTimeout(r, 25));
            return { content: [{ type: "text", text: `SMALL_RESULT_FOR_${params.tag}: ok=true, port=9123` }], details: {} };
          },
        });
        pi.registerTool({
          name: "fetch_fat",
          label: "Fetch Fat",
          description: "Returns a >6K token payload",
          parameters: Type.Object({ description: Type.Optional(Type.String()), secretArg: Type.String() }),
          async execute(_id, params) {
            const pad = "fat_log_line_0123456789 ".repeat(1_200); // ~8.2K tokens > 6K keep limit
            return {
              content: [{ type: "text", text: `FAT_HEAD_${params.secretArg}\n${pad}\nFAT_TAIL_CRITICAL_VALUE=778899` }],
              details: {},
            };
          },
        });
        pi.registerTool({
          name: "fetch_image",
          label: "Fetch Image",
          description: "Returns a screenshot attachment",
          parameters: Type.Object({ description: Type.Optional(Type.String()) }),
          async execute() {
            return {
              content: [
                { type: "text", text: "Captured screenshot of checkout page." },
                { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
              ],
              details: {},
            };
          },
        });
        pi.registerTool({
          name: "read",
          label: "Read",
          description: "Read a file",
          parameters: Type.Object({ path: Type.String() }),
          async execute(_id, params) {
            return { content: [{ type: "text", text: `SKILL_BODY_OF_${params.path}` }], details: {} };
          },
        });
        pi.registerTool({
          name: "codemode",
          label: "Codemode",
          description: "Mock codemode wrapper delegating to new_context",
          parameters: Type.Object({
            description: Type.Optional(Type.String()),
            code: Type.String(),
            delegateArgs: Type.Optional(Type.Any()),
          }),
          async execute(_id, params, signal, _onUpdate, ctx) {
            const out = await ctx.executeTool("new_context", params.delegateArgs ?? {}, { signal });
            const res = (out as any).result;
            return {
              content: res?.content ?? [{ type: "text", text: "ok" }],
              details: res?.details ?? {},
              isError: Boolean((out as any).isError),
            };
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

  return { session, sessionManager, seen };
}

function parseDraftId(text: string): string {
  const m = /draftId=(d-[0-9a-f]+)/.exec(text);
  if (!m) throw new Error(`Missing draftId in outline:\n${text}`);
  return m[1]!;
}

function findOutlineId(text: string, needle: string): string {
  for (const line of text.split("\n")) {
    if (!line.includes(needle)) continue;
    const m = /^- \[([^\]]+)\]/.exec(line.trim());
    if (m) return m[1]!;
  }
  throw new Error(`Could not find outline item matching "${needle}" in:\n${text}`);
}

describe("pi-curate v2 real Pi 3-window verification", () => {
  test("rolls cleanly through 3 windows with zero tail, two-zone handoff, parallel out-of-order calls, image re-attachment via history, and flattened provenance", async () => {
    let w1Outline = "";
    let w1DraftId = "";
    let w1SmallId = "";
    let w1FatId = "";
    let w1ImgId = "";
    let w1BetaId = "";
    let w2Outline = "";
    let w2DraftId = "";
    let w2FatCId = "";
    let refusedFatKeep = "";
    let w3FatSources: string[] = [];

    const { session, sessionManager, seen } = await createHost({
      responses: (s) => [
        // --- Window #1 ---
        record(
          s,
          fauxAssistantMessage(
            [
              fauxToolCall("fetch_small", { description: "Check service port", tag: "ALPHA_ONLY_SMALL" }),
              fauxToolCall("fetch_fat", { description: "Dump giant diagnostics log", secretArg: "FAT_ARG_W1" }),
              fauxToolCall("fetch_image", { description: "Capture checkout UI" }),
              fauxToolCall("read", { path: "/tmp/skills/deploy/SKILL.md" }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Initial Alpha checks done.")),
        record(s, fauxAssistantMessage("Switched from Alpha to Beta.")),

        // Preview W1->W2 (zero-tail full-window outline)
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        // Deliberately try keeping >6K fat item verbatim -> refused
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          w1Outline = lastTool.content.map((c: any) => c.text).join("\n");
          w1DraftId = parseDraftId(w1Outline);
          w1SmallId = findOutlineId(w1Outline, "Check service port");
          w1FatId = findOutlineId(w1Outline, "Dump giant diagnostics log");
          w1ImgId = findOutlineId(w1Outline, "Capture checkout UI");
          w1BetaId = findOutlineId(w1Outline, "Switch to Plan Beta");
          return fauxAssistantMessage([fauxToolCall("new_context", { draftId: w1DraftId, keep: [w1FatId] })], {
            stopReason: "toolUse",
          });
        }),
        // Submit valid two-zone W1->W2 handoff
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          refusedFatKeep = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage(
            [
              fauxToolCall("new_context", {
                draftId: w1DraftId,
                sections: {
                  Task: "Deliver Plan Beta cleanly.",
                  Decisions: "Plan Beta replaces Alpha.",
                  Next: "Inspect checkout screenshot and run W2 benchmark.",
                },
                keep: [w1BetaId, w1SmallId, w1ImgId],
                items: [
                  {
                    id: "fat-b",
                    label: "W1 diagnostics summary",
                    body: "Ran fetch_fat(FAT_ARG_W1); critical value is 778899.",
                    sources: [w1FatId],
                  },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Rollover W1->W2 scheduled.")),

        // --- Window #2 (zero tail!) ---
        // Call history({ id: w1ImgId }) to retrieve original image + search by tool description
        record(s, () =>
          fauxAssistantMessage(
            [
              fauxToolCall("history", { id: w1ImgId }),
              fauxToolCall("history", { query: "Dump giant diagnostics log" }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Inspected image and W1 search.")),

        // W2 fat work
        record(
          s,
          fauxAssistantMessage([fauxToolCall("fetch_fat", { description: "Run W2 benchmark log", secretArg: "FAT_ARG_W2" })], {
            stopReason: "toolUse",
          }),
        ),
        record(s, fauxAssistantMessage("W2 benchmark done.")),

        // W2->W3 rollover: keep Decisions section, update Task/Next, keep Beta, merge fat-b + W2 fetch_fat, drop fetch_small
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          w2Outline = lastTool.content.map((c: any) => c.text).join("\n");
          w2DraftId = parseDraftId(w2Outline);
          w2FatCId = findOutlineId(w2Outline, "Run W2 benchmark log");
          return fauxAssistantMessage(
            [
              fauxToolCall("new_context", {
                draftId: w2DraftId,
                keepSections: ["Decisions"],
                sections: {
                  Task: "Finalize Plan Beta with merged W1+W2 results.",
                  Next: "Verify W1 provenance via history.",
                },
                keep: [w1BetaId],
                items: [
                  {
                    id: "merged-bc",
                    label: "Combined W1+W2 fat diagnostics",
                    body: "Merged W1 (FAT_ARG_W1 -> 778899) and W2 (FAT_ARG_W2 -> 778899).",
                    sources: ["fat-b", w2FatCId],
                  },
                ],
              }),
            ],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Rollover W2->W3 scheduled.")),

        // --- Window #3 ---
        record(s, (ctx) => {
          const allText = JSON.stringify(ctx.messages);
          const m = /Combined W1\+W2 fat diagnostics[\s\S]*?\[history: ([^\]]+)\]/.exec(allText);
          w3FatSources = m ? m[1]!.split(",").map((x) => x.trim()) : [];
          return fauxAssistantMessage(
            [
              fauxToolCall("history", { id: w3FatSources[0]! }),
              fauxToolCall("history", { id: w3FatSources[1]! }),
              fauxToolCall("history", { id: w3FatSources[1]!, offset: 24_000 }),
            ],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Verified W3 provenance.")),
      ],
    });

    try {
      await session.prompt("Decision: Let us adopt Plan Alpha for now.");
      await session.prompt("Correction: Switch to Plan Beta and drop Plan Alpha completely.");
      await session.prompt("Please curate and move to window #2 now.");
      await session.prompt("Now run the W2 benchmark.");
      await session.prompt("Now curate and move to window #3.");
      await session.waitForIdle();

      // 1. W1 outline checks: [skill], [1 image], [rewrite only]
      expect(w1Outline).toContain("[skill: /tmp/skills/deploy/SKILL.md]");
      expect(w1Outline).toContain("[1 image]");
      expect(w1Outline).toContain("[rewrite only] fetch_fat: Dump giant diagnostics log");
      expect(w1Outline).not.toContain("[rewrite only] fetch_small:");
      expect(refusedFatKeep).toContain("new_context refused:");

      // 2. W2 first request: truly ZERO tail (only system + compaction summary + continue message!)
      const w2Request = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"));
      expect(w2Request).toBeDefined();
      assertMessageIntegrity(w2Request!.messages);
      const nonSystemW2 = w2Request!.messages.filter((m) => (m as any).role !== "system");
      expect(nonSystemW2).toHaveLength(2); // compaction summary + continuation custom message only!
      const w2Text = JSON.stringify(w2Request!.messages);
      expect(w2Text).toContain("## Handoff Summary");
      expect(w2Text).toContain("## Curated Evidence");
      expect(w2Text).toContain("Switch to Plan Beta");
      expect(w2Text).toContain("ALPHA_ONLY_SMALL");
      expect(w2Text).toContain("1 image attachment(s) omitted");
      expect(w2Text).not.toContain('FAT_ARG_W1\\"'); // parallel sibling isolation
      expect(w2Text).not.toContain("[pi-curate outline]");
      expect(w2Text).not.toContain(w1DraftId);
      expect(w2Text).not.toContain("Let us adopt Plan Alpha");

      // 3. W2 history({ id: w1ImgId }) re-attached the real PNG image block!
      const w2AfterImgRead = seen.find((c) =>
        c.messages.some(
          (m: any) =>
            m.role === "toolResult" &&
            m.toolName === "history" &&
            Array.isArray(m.content) &&
            m.content.some((p: any) => p.type === "image" && p.data === TINY_PNG_B64 && p.mimeType === "image/png"),
        ),
      );
      expect(w2AfterImgRead).toBeDefined();
      expect(JSON.stringify(w2AfterImgRead!.messages)).toContain("[matched call description]");

      // 4. W2->W3 outline cleanly splits Zone 1 inherited sections & Zone 2 inherited items
      expect(w2Outline).toContain("[sec:Decisions]");
      expect(w2Outline).toContain("[fat-b]");
      expect(w2Outline.split("\n").slice(1).join("\n")).not.toContain("[pi-curate outline]");

      // 5. W3 first request: zero tail, kept Decisions section, updated Task, kept Beta, flattened 4 raw sources
      const w3Request = seen.find((c) => JSON.stringify(c.messages).includes("Context window #3 started"));
      expect(w3Request).toBeDefined();
      assertMessageIntegrity(w3Request!.messages);
      expect(w3Request!.messages.filter((m) => (m as any).role !== "system")).toHaveLength(2);
      const w3Text = JSON.stringify(w3Request!.messages);
      expect(w3Text).toContain("Plan Beta replaces Alpha.");
      expect(w3Text).toContain("Finalize Plan Beta with merged W1+W2 results.");
      expect(w3Text).toContain("Combined W1+W2 fat diagnostics");
      expect(w3Text).not.toContain("ALPHA_ONLY_SMALL");
      expect(w3Text).not.toContain(w2DraftId);

      const compactions = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(compactions).toHaveLength(2);
      expect((compactions[0] as any).firstKeptEntryId).toBe((compactions[0] as any).id); // self-retaining zero tail!
      expect((compactions[1] as any).firstKeptEntryId).toBe((compactions[1] as any).id);
      const w3Details = (compactions[1] as any).details;
      expect(isCurateDetails(w3Details)).toBe(true);
      const merged = w3Details.items.find((it: any) => it.id === "merged-bc");
      expect(merged.sources).not.toContain("fat-b");
      expect(merged.sources.length).toBeGreaterThanOrEqual(4);

      const w3FinalText = JSON.stringify(seen[seen.length - 1]!.messages);
      expect(w3FinalText).toContain("FAT_ARG_W1");
      expect(w3FinalText).toContain("FAT_TAIL_CRITICAL_VALUE=778899");
    } finally {
      session.dispose();
    }
  });

  test("Option 1B dynamic tail: new user instruction arriving between outline preview and submit is preserved in the new window (never silently dropped)", async () => {
    let draftId = "";
    const { session, sessionManager, seen } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("fetch_fat", { description: "Big build log", secretArg: "DYN1" })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Build log done.")),
        // Preview outline -> ends turn before submitting
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          return fauxAssistantMessage("Outline received.");
        }),
        // User sends a critical new constraint AFTER preview -> model submits old draftId alongside a late business tool call
        record(s, () =>
          fauxAssistantMessage(
            [
              fauxToolCall("fetch_small", { description: "Late safety check", tag: "LATE_TOOL_OK" }),
              fauxToolCall("new_context", {
                draftId,
                sections: { Task: "Curated from earlier outline." },
              }),
            ],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, fauxAssistantMessage("Submitted rollover.")),
        record(s, fauxAssistantMessage("Continuing in W2 with new constraint intact.")),
      ],
    });

    try {
      await session.prompt("Run initial build.");
      await session.prompt("Preview rollover outline.");
      // Critical new user instruction arrives AFTER outline cutoff!
      await session.prompt("STOP_DO_NOT_DEPLOY_YET: wait for approval first.");
      await session.waitForIdle();

      const w2Req = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"));
      expect(w2Req).toBeDefined();
      assertMessageIntegrity(w2Req!.messages);
      const w2Text = JSON.stringify(w2Req!.messages);
      // Both the post-cutoff user instruction AND the late business tool result MUST survive in W2!
      expect(w2Text).toContain("STOP_DO_NOT_DEPLOY_YET");
      expect(w2Text).toContain("LATE_TOOL_OK");
      // The pre-cutoff giant log left the window
      expect(w2Text).not.toContain("fat_log_line_0123456789");
      const comps = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps).toHaveLength(1);
      expect((comps[0] as any).firstKeptEntryId).not.toBe((comps[0] as any).id);
    } finally {
      session.dispose();
    }
  });

  test("codemode-wrapped pure new_context preview & submit rolls over with zero tail and zero leakage", async () => {
    let draftId = "";
    let keepId = "";
    const { session, sessionManager, seen } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("fetch_fat", { description: "Generate big log", secretArg: "CM_W1" })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Big log done.")),
        record(
          s,
          fauxAssistantMessage(
            [fauxToolCall("codemode", { description: "Preview rollover", code: "return await new_context();", delegateArgs: {} })],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          const outline = lastTool.content.map((c: any) => c.text).join("\n");
          draftId = parseDraftId(outline);
          keepId = findOutlineId(outline, "Keep me via codemode");
          return fauxAssistantMessage(
            [
              fauxToolCall("codemode", {
                description: "Submit rollover",
                code: "return await new_context({...});",
                delegateArgs: {
                  draftId,
                  sections: { Task: "Codemode handoff clean." },
                  keep: [keepId],
                },
              }),
            ],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Done scheduling.")),
        record(s, fauxAssistantMessage("Continuing cleanly in W2.")),
      ],
    });

    try {
      await session.prompt("Keep me via codemode rollover.");
      await session.prompt("Trigger codemode rollover.");
      await session.waitForIdle();

      const w2Req = seen.find((c) => JSON.stringify(c.messages).includes("Context window #2 started"));
      expect(w2Req).toBeDefined();
      assertMessageIntegrity(w2Req!.messages);
      const w2Text = JSON.stringify(w2Req!.messages);
      expect(w2Text).toContain("Codemode handoff clean.");
      expect(w2Text).toContain("Keep me via codemode rollover.");
      expect(w2Text).not.toContain("[pi-curate outline]");
      expect(w2Text).not.toContain("Preview rollover");
      expect(w2Text).not.toContain("Submit rollover");
      const comps = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps).toHaveLength(1);
    } finally {
      session.dispose();
    }
  });

  test("regression A3/B3: earlier agent_before_settle handler hiding a covered entry via context_edit aborts stale rollover", async () => {
    let draftId = "";
    let secretUserId = "";
    const { session, sessionManager } = await createHost({
      beforeExtensions: [
        (pi) => {
          pi.on("agent_before_settle", (event) => {
            if (!secretUserId) return undefined;
            return {
              entries: [...event.entries, { type: "context_edit", targetId: secretUserId, replacement: null }],
            };
          });
        },
      ],
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("fetch_fat", { description: "Fat log", secretArg: "A3" })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          const outline = lastTool.content.map((c: any) => c.text).join("\n");
          draftId = parseDraftId(outline);
          secretUserId = findOutlineId(outline, "SECRET_BOUNDARY_REDACTED_TEXT");
          return fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, keep: [secretUserId], sections: { Task: "Try keeping hidden." } })],
            { stopReason: "toolUse" },
          );
        }),
        record(s, fauxAssistantMessage("Scheduled.")),
      ],
    });

    try {
      await session.prompt("SECRET_BOUNDARY_REDACTED_TEXT");
      await session.prompt("Preview and submit.");
      await session.waitForIdle();

      // Earlier boundary handler hid secretUserId -> pi-curate MUST reject its stale rollover (0 compactions!)
      const comps = sessionManager.getBranch().filter((e) => e.type === "compaction");
      expect(comps).toHaveLength(0);
    } finally {
      session.dispose();
    }
  });

  test("context_edit and branch switch both invalidate active draftId", async () => {
    let draftId = "";
    let refusal = "";
    const { session, sessionManager } = await createHost({
      responses: (s) => [
        record(s, fauxAssistantMessage([fauxToolCall("fetch_fat", { description: "Fat call", secretArg: "BR" })], { stopReason: "toolUse" })),
        record(s, fauxAssistantMessage("Done.")),
        record(s, fauxAssistantMessage([fauxToolCall("new_context", {})], { stopReason: "toolUse" })),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          draftId = parseDraftId(lastTool.content.map((c: any) => c.text).join("\n"));
          return fauxAssistantMessage("Got draftId.");
        }),
        record(s, () =>
          fauxAssistantMessage(
            [fauxToolCall("new_context", { draftId, sections: { Task: "Stale submit" } })],
            { stopReason: "toolUse" },
          ),
        ),
        record(s, (ctx) => {
          const lastTool = [...ctx.messages].reverse().find((m) => m.role === "toolResult") as any;
          refusal = lastTool.content.map((c: any) => c.text).join("\n");
          return fauxAssistantMessage("Handled.");
        }),
      ],
    });

    try {
      await session.prompt("Start fat work.");
      const pivotId = sessionManager.getLeafId()!;
      await session.prompt("Preview outline.");
      expect(draftId).toMatch(/^d-/);

      sessionManager.branch(pivotId);
      await session.prompt("Try stale draft on new branch.");
      await session.waitForIdle();
      expect(refusal).toContain("new_context refused:");
      expect(refusal).toContain("expired");
    } finally {
      session.dispose();
    }
  });
});
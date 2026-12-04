import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CurateConfig {
  enabled: boolean;
  /** Total pure handoff rendered budget (sections + items + headers + citations + vars snapshot). */
  maxHandoffTokens: number;
  /** Max combined tokens across all Handoff Summary sections. */
  maxSectionsTokens: number;
  /** Max tokens for a single Handoff Summary section. */
  maxSectionTokens: number;
  /** Max number of sections in Handoff Summary. */
  maxSections: number;
  /** Max tokens for a single verbatim-kept item. */
  maxKeepItemTokens: number;
  /** Max tokens for a single model-written rewrite item. */
  maxRewriteItemTokens: number;
  /** Max tokens per outline page shown to the model. */
  maxOutlineTokens: number;
  /** Direct trigger threshold (tokens) for soft rollover reminder; capped for small-window models. */
  reminderThresholdTokens: number;
  /** Direct trigger threshold (tokens) for forced maintenance rollover; capped for small-window models. */
  fallbackThresholdTokens: number;
  /** Minimum net reclaimable tokens for unrequested model-initiated rollover. */
  minReclaimTokens: number;
  historyReadMaxChars: number;
  idleTidyEnabled: boolean;
  idleTidyAfterMinutes: number;
  /** Minimum current window usage (tokens) before idle tidy can fire. */
  idleTidyMinContextTokens: number;
  /** Minimum estimated net reclaimable tokens before idle tidy can fire. */
  idleTidyMinReclaimTokens: number;
  externalCompactionModels: string[];
  /** Non-business custom_message customTypes (e.g. heartbeat/status extensions) excluded from outlines and tail preservation. */
  excludeCustomTypes: string[];
}

export const DEFAULT_CONFIG: CurateConfig = {
  enabled: true,
  maxHandoffTokens: 32_000,
  maxSectionsTokens: 10_000,
  maxSectionTokens: 3_000,
  maxSections: 8,
  maxKeepItemTokens: 6_000,
  maxRewriteItemTokens: 3_000,
  maxOutlineTokens: 16_000,
  reminderThresholdTokens: 480_000,
  fallbackThresholdTokens: 840_000,
  minReclaimTokens: 120_000,
  historyReadMaxChars: 12_000,
  idleTidyEnabled: false,
  idleTidyAfterMinutes: 25,
  idleTidyMinContextTokens: 250_000,
  idleTidyMinReclaimTokens: 180_000,
  externalCompactionModels: [],
  excludeCustomTypes: ["day-pulse"],
};

export function agentDirOf(env: NodeJS.ProcessEnv = process.env): string {
  const home = env["HOME"] || homedir();
  const explicit = env["PI_CODING_AGENT_DIR"];
  if (explicit) {
    if (explicit === "~") return home;
    if (explicit.startsWith("~/") || (process.platform === "win32" && explicit.startsWith("~\\"))) {
      return join(home, explicit.slice(2));
    }
    return explicit;
  }
  return join(home, ".pi", "agent");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(agentDirOf(env), "pi-curate.json");
}

export function readPiCompactionSettings(env: NodeJS.ProcessEnv = process.env): {
  keepRecentTokens?: number;
  reserveTokens?: number;
} {
  try {
    const raw = JSON.parse(readFileSync(join(agentDirOf(env), "settings.json"), "utf8")) as {
      compaction?: { keepRecentTokens?: unknown; reserveTokens?: unknown };
    };
    const keepRecentTokens =
      typeof raw?.compaction?.keepRecentTokens === "number" &&
      Number.isFinite(raw.compaction.keepRecentTokens) &&
      raw.compaction.keepRecentTokens >= 0
        ? raw.compaction.keepRecentTokens
        : undefined;
    const reserveTokens =
      typeof raw?.compaction?.reserveTokens === "number" &&
      Number.isFinite(raw.compaction.reserveTokens) &&
      raw.compaction.reserveTokens >= 0
        ? raw.compaction.reserveTokens
        : undefined;
    return { keepRecentTokens, reserveTokens };
  } catch {
    return {};
  }
}

function num(v: unknown, fallback: number, min = 0): number {
  return typeof v === "number" && Number.isFinite(v) && v >= min ? v : fallback;
}

export function parseConfig(raw: unknown): CurateConfig {
  if (!raw || typeof raw !== "object") return DEFAULT_CONFIG;
  const r = raw as Record<string, unknown>;
  const idleMinutes = num(r["idleTidyAfterMinutes"], DEFAULT_CONFIG.idleTidyAfterMinutes, 1);
  return {
    enabled: typeof r["enabled"] === "boolean" ? r["enabled"] : DEFAULT_CONFIG.enabled,
    maxHandoffTokens: num(r["maxHandoffTokens"], DEFAULT_CONFIG.maxHandoffTokens, 1024),
    maxSectionsTokens: num(r["maxSectionsTokens"], DEFAULT_CONFIG.maxSectionsTokens, 512),
    maxSectionTokens: num(r["maxSectionTokens"], DEFAULT_CONFIG.maxSectionTokens, 256),
    maxSections: num(r["maxSections"], DEFAULT_CONFIG.maxSections, 1),
    maxKeepItemTokens: num(r["maxKeepItemTokens"], DEFAULT_CONFIG.maxKeepItemTokens, 256),
    maxRewriteItemTokens: num(r["maxRewriteItemTokens"], DEFAULT_CONFIG.maxRewriteItemTokens, 256),
    maxOutlineTokens: num(r["maxOutlineTokens"], DEFAULT_CONFIG.maxOutlineTokens, 512),
    reminderThresholdTokens: num(r["reminderThresholdTokens"], DEFAULT_CONFIG.reminderThresholdTokens, 8_000),
    fallbackThresholdTokens: num(r["fallbackThresholdTokens"], DEFAULT_CONFIG.fallbackThresholdTokens, 16_000),
    minReclaimTokens: num(r["minReclaimTokens"], DEFAULT_CONFIG.minReclaimTokens, 0),
    historyReadMaxChars: num(r["historyReadMaxChars"], DEFAULT_CONFIG.historyReadMaxChars, 500),
    idleTidyEnabled: typeof r["idleTidyEnabled"] === "boolean" ? r["idleTidyEnabled"] : DEFAULT_CONFIG.idleTidyEnabled,
    idleTidyAfterMinutes: idleMinutes * 60_000 <= 2_147_483_647 ? idleMinutes : DEFAULT_CONFIG.idleTidyAfterMinutes,
    idleTidyMinContextTokens: num(r["idleTidyMinContextTokens"], DEFAULT_CONFIG.idleTidyMinContextTokens, 0),
    idleTidyMinReclaimTokens: num(r["idleTidyMinReclaimTokens"], DEFAULT_CONFIG.idleTidyMinReclaimTokens, 0),
    externalCompactionModels: Array.isArray(r["externalCompactionModels"])
      ? r["externalCompactionModels"].filter((x): x is string => typeof x === "string")
      : [],
    excludeCustomTypes: Array.isArray(r["excludeCustomTypes"])
      ? r["excludeCustomTypes"].filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [...DEFAULT_CONFIG.excludeCustomTypes],
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CurateConfig {
  try {
    return parseConfig(JSON.parse(readFileSync(configPath(env), "utf8")));
  } catch {
    return DEFAULT_CONFIG;
  }
}
export interface Thresholds {
  /** Effective soft reminder threshold (tokens). */
  reminderTokens: number;
  /** Effective forced maintenance threshold (tokens). */
  fallbackTokens: number;
}

export type PressureZone = "normal" | "reminder" | "fallback";

/**
 * Compute effective soft/hard thresholds from direct config triggers while
 * capping safely for smaller-window models and preserving headroom between
 * reminder and forced maintenance so both never collapse to the same point.
 */
export function resolveThresholds(params: {
  physicalWindow: number;
  reserveTokens: number;
  reminderThresholdTokens: number;
  fallbackThresholdTokens: number;
}): Thresholds {
  const { physicalWindow, reserveTokens, reminderThresholdTokens, fallbackThresholdTokens } = params;
  if (physicalWindow <= 0) return { reminderTokens: 0, fallbackTokens: 0 };

  // Cap unusable reserveTokens on small-window models (e.g. 8K model with 16K global default reserve)
  // so forced maintenance never silently disables itself (fixes B8).
  const effectiveReserve = effectiveReserveTokens(physicalWindow, reserveTokens);
  const minSafetyBuffer = Math.min(8_000, Math.floor(physicalWindow * 0.1));
  const physicalFallbackCap = Math.max(1, physicalWindow - effectiveReserve - minSafetyBuffer);
  const fallbackTokens = Math.min(fallbackThresholdTokens, physicalFallbackCap);

  const minGap = Math.max(1_000, Math.min(24_000, Math.floor(fallbackTokens * 0.15)));
  const maxReminder = Math.max(0, fallbackTokens - minGap);
  const reminderTokens = Math.min(reminderThresholdTokens, maxReminder);

  return { reminderTokens, fallbackTokens };
}

export const MIN_OUTLINE_TOKENS = 512;

export function effectiveReserveTokens(physicalWindow: number, reserveTokens: number): number {
  if (!Number.isFinite(physicalWindow) || physicalWindow <= 0) return 0;
  const safeReserve = Number.isFinite(reserveTokens) ? Math.max(0, reserveTokens) : 0;
  return Math.min(safeReserve, Math.floor(physicalWindow * 0.25));
}

/**
 * Cap outline budget by actual remaining deterministic headroom after effective reply reserve
 * so large single-page outlines never crowd out small-window models or forced maintenance replies.
 */
export function resolveOutlineBudgetTokens(params: {
  configuredMaxOutlineTokens: number;
  physicalWindow: number;
  currentUsageTokens: number | null;
  reserveTokens: number;
}): number {
  const configured =
    Number.isFinite(params.configuredMaxOutlineTokens)
      ? Math.max(MIN_OUTLINE_TOKENS, Math.floor(params.configuredMaxOutlineTokens))
      : MIN_OUTLINE_TOKENS;
  if (
    !Number.isFinite(params.physicalWindow) ||
    params.physicalWindow <= 0 ||
    params.currentUsageTokens === null ||
    !Number.isFinite(params.currentUsageTokens) ||
    params.currentUsageTokens < 0
  ) {
    return configured;
  }
  const effectiveReserve = effectiveReserveTokens(params.physicalWindow, params.reserveTokens);
  const remaining = params.physicalWindow - params.currentUsageTokens - effectiveReserve;
  if (remaining <= MIN_OUTLINE_TOKENS) return MIN_OUTLINE_TOKENS;
  // Keep a small cushion for notice framing / tool wrapper without double-counting fallback's 8K safety buffer.
  const framingCushion = Math.min(1_024, Math.floor(remaining * 0.2));
  return Math.min(configured, Math.max(MIN_OUTLINE_TOKENS, remaining - framingCushion));
}

export function zoneFor(tokens: number | null, t: Thresholds): PressureZone {
  if (tokens === null || t.fallbackTokens <= 0) return "normal";
  if (tokens >= t.fallbackTokens) return "fallback";
  if (t.reminderTokens > 0 && tokens >= t.reminderTokens) return "reminder";
  return "normal";
}

export type MaintenanceState =
  | { kind: "idle" }
  | { kind: "requested"; attempt: number; window: number; draftId: string; lastError?: string };

export const MAX_MAINTENANCE_ATTEMPTS = 2;

export function reminderText(outlineText: string): string {
  return [
    "[pi-curate] Soft context-window reminder (not forced): context usage crossed the soft threshold.",
    "No action is required now. You may finish the current batch of tasks or topic first.",
    "If you choose to roll over now, submit using the draft below in a standalone call (or standalone codemode cell). If you do more work first, call new_context() for a fresh outline when you are ready (an older draft still works, but turns after it stay verbatim in the next window instead of being summarized).",
    "",
    outlineText,
  ].join("\n");
}

export function maintenanceRequestText(attempt: number, outlineText: string, priorError?: string, draftId?: string): string {
  const draftRef = draftId ? `draftId="${draftId}"` : "the draft below";
  const isFinal = attempt >= MAX_MAINTENANCE_ATTEMPTS;
  const head = [
    `[pi-curate maintenance #${attempt}/${MAX_MAINTENANCE_ATTEMPTS}] Host notice (not from the user): context pressure has reached the forced rollover zone.${isFinal ? " This is the final attempt; if it fails, the host will cut context mechanically without model curation." : ""}`,
  ];
  if (priorError) {
    head.push(`Previous submission failed: ${priorError}`);
  } else if (attempt > 1) {
    head.push("Previous attempt did not submit a valid new_context handoff.");
  }
  head.push(
    `Submit your handoff now as your only action using ${draftRef} (do not preview, paginate, start other work, or call other tools; every non-submitting turn counts as an attempt). Use the current conversation for the summary and cite only outline IDs shown below.`,
    "",
    outlineText,
  );
  return head.join("\n");
}
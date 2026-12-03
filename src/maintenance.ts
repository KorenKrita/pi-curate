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
  const effectiveReserve = Math.min(reserveTokens, Math.floor(physicalWindow * 0.25));
  const minSafetyBuffer = Math.min(8_000, Math.floor(physicalWindow * 0.1));
  const physicalFallbackCap = Math.max(1, physicalWindow - effectiveReserve - minSafetyBuffer);
  const fallbackTokens = Math.min(fallbackThresholdTokens, physicalFallbackCap);

  const minGap = Math.max(1_000, Math.min(24_000, Math.floor(fallbackTokens * 0.15)));
  const maxReminder = Math.max(0, fallbackTokens - minGap);
  const reminderTokens = Math.min(reminderThresholdTokens, maxReminder);

  return { reminderTokens, fallbackTokens };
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
    "You do NOT need to roll over immediately—feel free to finish the current batch of tasks or topic first, then call new_context() when you reach a clean stopping point (rollover is only enforced near the hard fallback threshold).",
    "If you want to roll over right now using this snapshot, call new_context({ draftId, keepSections?, sections?, keep?, items? }) in a standalone call (without unrelated prose or tools).",
    "",
    outlineText,
  ].join("\n");
}

export function maintenanceRequestText(attempt: number, outlineText: string, priorError?: string): string {
  const head = [
    `[pi-curate maintenance #${attempt}/${MAX_MAINTENANCE_ATTEMPTS}] Context pressure has reached the forced rollover zone.`,
    "Submit new_context({ draftId, keepSections?, sections?, keep?, items? }) now in a standalone call using the outline below. Do not call other tools.",
  ];
  if (priorError) head.push(`Previous submission failed: ${priorError}`);
  head.push("", outlineText);
  return head.join("\n");
}
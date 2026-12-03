import { randomUUID } from "node:crypto";

export const IDLE_TIDY_CUSTOM_TYPE = "pi-curate/idle-tidy";

export function idleTidyText(outlineText: string): string {
  return [
    "[pi-curate] Idle context tidy: this session has been idle with reclaimable context.",
    "No user is waiting; do not ask questions. If a fresh window would help, submit the supplied draft via new_context in a standalone call (or standalone codemode cell). Otherwise decline with at most one short line and end this run.",
    "In either case, this is housekeeping—do not resume prior work or execute earlier next steps.",
    "",
    outlineText,
  ].join("\n");
}

export type ScheduleIdle = (callback: () => void, delayMs: number) => () => void;
const defaultScheduleIdle: ScheduleIdle = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};

export class IdleTidy {
  private cancelTimer: (() => void) | null = null;
  private generation = 0;
  private eligible = false;
  private requestId: string | null = null;
  private runRequestId: string | null = null;

  constructor(
    private readonly enabled: boolean,
    private readonly delayMs: number,
    private readonly schedule: ScheduleIdle = defaultScheduleIdle,
  ) {}

  get activeRequest(): string | null {
    return this.requestId;
  }

  cancel(): void {
    this.generation++;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  input(genuineUser: boolean): void {
    this.cancel();
    if (!genuineUser) return;
    this.eligible = true;
    this.requestId = null;
  }

  agentStarted(): void {
    this.cancel();
    this.runRequestId = this.requestId;
  }

  agentEnded(interactive: boolean, canSend: () => boolean, send: (requestId: string) => void): void {
    this.cancel();
    if (!this.enabled || !interactive || !this.eligible || this.requestId !== null) return;
    const generation = this.generation;
    this.cancelTimer = this.schedule(() => {
      if (generation !== this.generation) return;
      this.cancelTimer = null;
      try {
        if (!canSend()) return;
        this.eligible = false;
        this.requestId = randomUUID();
        send(this.requestId);
      } catch {
        this.requestId = null;
      }
    }, this.delayMs);
  }

  /** Clear a request that failed before its run ever started (so next idle can retry). */
  abortPending(requestId: string): void {
    if (this.requestId === requestId) {
      this.requestId = null;
      this.eligible = true;
    }
  }

  settled(): void {
    if (this.requestId === this.runRequestId) this.requestId = null;
    this.runRequestId = null;
  }

  reset(): void {
    this.cancel();
    this.eligible = false;
    this.requestId = null;
    this.runRequestId = null;
  }
}
/**
 * Cooperative cancellation & periodic tool-discipline helpers for Mastra agents,
 * modeled on Fenrir's StepProcessor / ensureNotAborted pattern.
 */

export function ensureNotAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) throw reason;
    throw new Error(typeof reason === "string" && reason ? reason : "Analysis aborted");
  }
}

export interface PeriodicNudgeOptions {
  /** Tool the agent should invoke periodically (e.g. "phase" or "ledger_query"). */
  toolName: string;
  /** Remind every N steps (default: 4). */
  interval?: number;
  /** Maximum step budget so a final reminder fires on step maxSteps - 1. */
  maxSteps: number;
  /** Custom system reminder text. */
  message?: string;
}

/**
 * Returns a step-nudge function compatible with `createStepGuard({ decide })` so long-running
 * specialists periodically record checkpoints / phase progress instead of drifting.
 */
export function createPeriodicToolNudge(options: PeriodicNudgeOptions): (step: number) => string | null {
  const interval = Math.max(1, options.interval ?? 4);
  const message =
    options.message ??
    `Call "${options.toolName}" now to record your current progress before continuing.`;
  return (step: number) => {
    if (step > 0 && (step % interval === 0 || step === options.maxSteps - 1)) {
      return message;
    }
    return null;
  };
}

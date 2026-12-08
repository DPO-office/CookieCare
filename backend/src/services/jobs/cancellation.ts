/**
 * Stop for running jobs: each cancellable job registers an AbortController; POST /api/jobs/:id/cancel aborts it. The
 * signal reaches every agent, specialist and model call, which close their work as incomplete (what was done is kept).
 */
const running = new Map<string, { userId: string; controller: AbortController }>();

export function registerCancellable(jobId: string, userId: string): AbortSignal {
  const controller = new AbortController();
  running.set(jobId, { userId, controller });
  return controller.signal;
}

export function unregisterCancellable(jobId: string): void {
  running.delete(jobId);
}

/** True when the job belonged to this user and was running; only its owner can stop it. */
export function cancelJob(jobId: string, userId: string): boolean {
  const entry = running.get(jobId);
  if (!entry || entry.userId !== userId) return false;
  entry.controller.abort(new Error("Stopped by the user"));
  return true;
}

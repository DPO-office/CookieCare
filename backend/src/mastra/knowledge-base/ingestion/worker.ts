import { randomUUID } from "node:crypto";
import { KbJobStore, type JobType } from "./storage/job-store.js";
import { createProcessIngestionWorkflow } from "./workflows/process-ingestion-workflow.js";
import { createPrepareSourceWorkflow } from "./workflows/prepare-source-workflow.js";
import { createBuildRuleDraftsWorkflow } from "./workflows/build-rule-drafts-workflow.js";
import { createPublishApprovedWorkflow } from "./workflows/publish-approved-workflow.js";

type Workflow = ReturnType<typeof createProcessIngestionWorkflow> |
  ReturnType<typeof createPrepareSourceWorkflow> |
  ReturnType<typeof createBuildRuleDraftsWorkflow> |
  ReturnType<typeof createPublishApprovedWorkflow>;
type WorkflowRegistry = Partial<Record<JobType, Workflow>>;

export interface KbWorkerOptions {
  /** Delay between idle queue polls (defaults to KB_WORKER_IDLE_POLL_MS or 5,000 ms). */
  idlePollMs?: number;
  /** Minimum interval between ATTEMPTS_EXHAUSTED / DEPENDENCY_FAILED sweeps (defaults to 60,000 ms). */
  sweepIntervalMs?: number;
  /** Cap for exponential retry backoff after transient DB/network errors (defaults to 30,000 ms). */
  maxErrorBackoffMs?: number;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class KbIngestionWorker {
  private readonly workflows: WorkflowRegistry;
  private readonly idlePollMs: number;
  private readonly sweepIntervalMs: number;
  private readonly maxErrorBackoffMs: number;
  private lastSweepAt = 0;

  constructor(private readonly jobs: KbJobStore, workflows: Workflow | WorkflowRegistry,
    private readonly concurrency = 2, options: KbWorkerOptions = {}) {
    if (concurrency < 1 || concurrency > 4) throw new Error("Worker concurrency must be between 1 and 4");
    this.workflows = "createRun" in workflows ? { intake: workflows } : workflows;
    if (!Object.keys(this.workflows).length) throw new Error("Worker needs a registered workflow");
    const envIdle = Number(process.env.KB_WORKER_IDLE_POLL_MS);
    this.idlePollMs = options.idlePollMs ?? (Number.isFinite(envIdle) && envIdle >= 250 ? envIdle : 5_000);
    this.sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    this.maxErrorBackoffMs = options.maxErrorBackoffMs ?? 30_000;
  }

  /** Returns false when the queue has no claimable job. */
  async runOnce(): Promise<boolean> {
    const leaseOwner = randomUUID();
    const now = Date.now();
    const shouldSweep = now - this.lastSweepAt >= this.sweepIntervalMs;
    if (shouldSweep) this.lastSweepAt = now;
    const job = await this.jobs.claimNext(leaseOwner, 60, Object.keys(this.workflows) as JobType[], shouldSweep);
    if (!job) return false;
    const workflow = this.workflows[job.job_type];
    if (!workflow) throw new Error(`No workflow registered for ${job.job_type}`);
    const heartbeat = setInterval(() => {
      void this.jobs.heartbeat(job.id, leaseOwner).catch(() => undefined);
    }, 15_000);
    try {
      const run = await workflow.createRun();
      const result = await run.start({ inputData: { jobId: job.id, leaseOwner } });
      if (result.status !== "success") {
        const failed = Object.entries((result as { steps?: Record<string, { status?: string; error?: unknown }> }).steps ?? {})
          .find(([, step]) => step?.status === "failed");
        const cause = (result as { error?: unknown }).error ?? failed?.[1]?.error;
        const message = cause instanceof Error ? cause.message : typeof cause === "object" && cause && "message" in cause
          ? String((cause as { message: unknown }).message) : cause ? String(cause) : "no error reported";
        throw new Error(`Ingestion ${failed ? `step ${failed[0]} ` : ""}failed: ${message}`);
      }
      await this.jobs.complete(job.id, leaseOwner, result.result);
    } catch (error) {
      await this.jobs.fail(job.id, leaseOwner, error);
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }

  async runUntilStopped(signal: AbortSignal): Promise<void> {
    const active = new Set<Promise<void>>();
    let consecutiveErrors = 0;
    let queueIdle = false;
    while (!signal.aborted) {
      const targetConcurrency = queueIdle || consecutiveErrors > 0 ? 1 : this.concurrency;
      while (active.size < targetConcurrency && !signal.aborted) {
        const task = this.runOnce().then(async claimed => {
          consecutiveErrors = 0;
          queueIdle = !claimed;
          if (!claimed) await abortableSleep(this.idlePollMs, signal);
        }).catch(async error => {
          consecutiveErrors++;
          const backoffMs = Math.min(this.maxErrorBackoffMs, 2_000 * 2 ** Math.min(consecutiveErrors - 1, 4));
          if (consecutiveErrors === 1 || consecutiveErrors % 5 === 0) {
            const msg = error instanceof Error ? error.message : String(error);
            console.warn(`[kb-worker] poll error (#${consecutiveErrors}, retrying in ${Math.round(backoffMs / 1000)}s): ${msg}`);
          }
          await abortableSleep(backoffMs, signal);
        });
        active.add(task);
        void task.then(() => active.delete(task), () => active.delete(task));
        if (queueIdle || consecutiveErrors > 0) break;
      }
      if (active.size) await Promise.race(active);
    }
    await Promise.allSettled(active);
  }
}

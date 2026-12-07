import { createTool } from "@mastra/core/tools";
import type { z } from "zod";
import type { TraceStep } from "../schemas/trace.js";
import { makeTraceStep } from "../schemas/trace.js";
import type { LeadContext } from "../tools/lead-tools.js";
import type { Checkpoint } from "./checkpoint.js";
import { ensureNotAborted } from "./step-processor.js";

export interface SpecialistToolConfig<TInput extends z.ZodTypeAny, TResult> {
  /** Stable kebab-case tool id (e.g. "run-compliance-check", "run-skill"). */
  id: string;
  description: string;
  inputSchema: TInput;
  ctx: LeadContext;
  abortSignal?: AbortSignal;
  onTrace?: (step: TraceStep) => void;
  /** Trace step id & running label emitted when the specialist starts. */
  trace?: {
    stepId: string;
    stage: TraceStep["stage"];
    runningLabel: (input: z.infer<TInput>) => string;
    doneLabel: (input: z.infer<TInput>, result: TResult) => string;
    detail?: (input: z.infer<TInput>, result: TResult) => string | undefined;
    status?: (result: TResult) => TraceStep["status"];
  };
  /** Optional code-built checkpoint extractor recorded onto `ctx.checkpoints` for `turnStatus` / `noProgress`. */
  checkpoint?: (result: TResult) => Checkpoint | null | undefined;
  execute: (input: z.infer<TInput>) => Promise<TResult>;
}

/**
 * Standard wrapper for exposing a specialist runner to the lead agent as a Mastra tool.
 * Enforces cooperative abort checks, uniform live TraceStep lifecycle, and deterministic
 * code-built checkpoint recording (never model-authored summaries).
 */
export function createSpecialistTool<TInput extends z.ZodTypeAny, TResult>(
  config: SpecialistToolConfig<TInput, TResult>,
) {
  return createTool({
    id: config.id,
    description: config.description,
    inputSchema: config.inputSchema,
    execute: async (input) => {
      ensureNotAborted(config.abortSignal);
      const emit = config.onTrace ?? config.ctx.onTrace;
      if (config.trace && emit) {
        emit(makeTraceStep(config.trace.stepId, config.trace.runningLabel(input), "running", {
          stage: config.trace.stage,
        }));
      }
      const result = await config.execute(input);
      ensureNotAborted(config.abortSignal);

      const cp = config.checkpoint?.(result);
      if (cp) {
        config.ctx.checkpoints = [...(config.ctx.checkpoints ?? []), cp];
      }
      if (config.trace && emit) {
        const detail = config.trace.detail?.(input, result);
        emit(makeTraceStep(
          config.trace.stepId,
          config.trace.doneLabel(input, result),
          config.trace.status ? config.trace.status(result) : "done",
          { stage: config.trace.stage, ...(detail ? { detail } : {}) },
        ));
      }
      return result;
    },
  });
}

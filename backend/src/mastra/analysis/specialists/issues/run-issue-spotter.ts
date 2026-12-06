import type { MastraModelConfig } from "@mastra/core/llm";
import { ANALYSIS_MODELS, doReasoningOptions } from "../../agents/model/index.js";
import { createIssueSpotterAgent } from "../../agents/issue-spotter-agent.js";
import type { SessionContext } from "../../context.js";
import type { AnalysisDocument } from "../../schemas/document.js";
import type { LedgerEntry } from "../../schemas/ledger.js";
import { makeTraceStep } from "../../schemas/trace.js";
import type { IssueRunState } from "../../tools/issue-tools.js";
import { createStepGuard } from "../../utils/step-guard.js";
import { workingContextBudget } from "../../utils/tokens.js";

export interface IssueSpotterDeps {
  model: MastraModelConfig;
  onAgentStep?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; agent?: string; tools?: string[] }) => void;
  abortSignal?: AbortSignal;
  /** Agent steps for one pass (default 14): reading plus recording, bounded so a pass can never run away. */
  maxSteps?: number;
  /** Issues one pass may record (default 8). */
  maxIssues?: number;
}

export interface IssueSpotterResult { issues: LedgerEntry[]; stopReason: string }

/**
 * One issue-spotting pass over one document, after a review graded it against a standard. The agent reads freely with
 * read-only tools and keeps issues only through record_issue (quotes checked by code). Issues are recorded under the
 * review run, so they reach the answer with the graded positions. A failure keeps what was recorded and says why.
 */
export async function runIssueSpotter(deps: IssueSpotterDeps, input: { ctx: SessionContext; doc: AnalysisDocument; runId: string;
  side: string | null; standardTitle: string; gradedTopics: string[] }): Promise<IssueSpotterResult> {
  const { ctx, doc } = input;
  const state: IssueRunState = { store: ctx.store, sessionId: ctx.sessionId, runId: input.runId, doc, side: input.side,
    maxIssues: deps.maxIssues ?? 8, issues: [] };
  const maxSteps = deps.maxSteps ?? 14;
  const agent = createIssueSpotterAgent(ctx, state, deps.model, { standardTitle: input.standardTitle, gradedTopics: input.gradedTopics });
  const guard = createStepGuard({ maxSteps,
    stateKey: () => String(state.issues.length),
    contextBudget: { workingTokens: workingContextBudget(deps.model), maskAtRatio: 0.55 },
    // Near the end only recording is left, so a long read never ends with nothing kept.
    decide: view => view.step >= maxSteps - 3 && view.step < maxSteps - 1
      ? { activeTools: ["record_issue"], message: "Stop reading. Record the issues you found now, most serious first, then reply with one line." }
      : null });
  const stepId = `issues-${input.runId}-${doc.id}`;
  ctx.onTrace?.(makeTraceStep(stepId, `Looking for issues outside the standard in ${doc.name}`, "running",
    { stage: "compliance", detail: "Reading for one-sided terms, hidden obligations and clauses that change each other" }));
  let steps = 0;
  let failure: string | null = null;
  try {
    await agent.generate([{ role: "user" as const, content: `Read ${doc.name} (document id ${doc.id}) and record the issues outside the standard.` }], {
      maxSteps, prepareStep: guard.prepareStep as never,
      ...doReasoningOptions(deps.model, ANALYSIS_MODELS.specialistReasoning),
      ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
      onStepFinish: (step: any) => {
        steps++;
        deps.onAgentStep?.({ inputTokens: step.usage?.inputTokens ?? 0, outputTokens: step.usage?.outputTokens ?? 0,
          cachedInputTokens: step.usage?.cachedInputTokens ?? 0, agent: "issue-spotter",
          tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
      },
    } as never);
  } catch (error) {
    if (!deps.abortSignal?.aborted) failure = `error: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
  }
  const stopReason = failure ?? guard.stopReason({ steps, aborted: !!deps.abortSignal?.aborted });
  ctx.onTrace?.(makeTraceStep(stepId, `Found ${state.issues.length} ${state.issues.length === 1 ? "issue" : "issues"} outside the standard`,
    failure ? "warn" : "done", { stage: "compliance", ...(failure ? { detail: "The search stopped early; the issues recorded are kept" } : {}) }));
  return { issues: state.issues, stopReason };
}

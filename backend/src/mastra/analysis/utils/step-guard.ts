import { maskOldToolOutputs, MASKABLE_READ_TOOLS } from "./observation-masking.js";
import { effectiveInputTokens, estimateMessagesTokens } from "./tokens.js";

export { maskOldToolOutputs, MASKABLE_READ_TOOLS };

/**
 * Step guards: code that runs before every model step of an agent (Mastra's prepareStep), the idea of test-client's
 * StepProcessor. Each agent gets its own rule, and a rule acts on what has actually happened (the step budget, the
 * tools called, the state code keeps), never on a timer: forcing a checklist call every few steps would cost a full
 * context resend each time while our records are already kept by code.
 *
 * A rule can narrow the tools for the next step, add a system message, mask stale read-only tool outputs once a
 * working context watermark is crossed, or end the agent's work (tools off and an instruction to wrap up). The guard
 * also notices stalls: the same call with the same input while nothing in the code state changed.
 */
export interface GuardView {
  /** 0-based number of the step about to run. */
  step: number;
  maxSteps: number;
  /** Tools called so far, in order. */
  tools: string[];
}

export interface GuardDecision {
  /** Tools the next step may use; [] means none (the model must write). */
  activeTools?: string[];
  /** Added as a system message for the next step. */
  message?: string;
  /** Ends the agent's work: tools off, the message tells it to wrap up, and this is recorded as why it stopped. */
  stop?: string;
  /** The next step must call this tool (used when the state shows exactly what has to happen next). */
  forceTool?: string;
}

export interface ContextBudgetOptions {
  /** Target working token budget (e.g. workingContextBudget(modelId) = 100,000). */
  workingTokens: number;
  /** Start masking stale read-only tool outputs at this ratio (default 0.55). */
  maskAtRatio?: number;
  /** Only re-mask after tokens climb another delta ratio (default 0.15) to preserve prompt cache between passes. */
  maskStepRatio?: number;
  /** Optional checkpoint stop trigger (e.g. 0.80) to cleanly end a long round before context overflow. */
  checkpointAtRatio?: number;
  /** Keep the most recent N tool-result steps verbatim (default 3). */
  keepRecentToolSteps?: number;
}

export interface StepGuardOptions {
  maxSteps: number;
  decide?: (view: GuardView) => GuardDecision | null | undefined | void;
  /** A short fingerprint of the code state (e.g. results recorded, scopes set); a repeated call with no change is a stall. */
  stateKey?: () => string;
  /** Enables watermark-based observation masking and optional checkpoint triggers inside prepareStep. */
  contextBudget?: ContextBudgetOptions;
}

export interface StepGuardMetrics {
  maskedPasses: number;
  maskedTools: number;
  lastInputTokens: number;
}

export interface StepGuard {
  /** Pass as `prepareStep` to agent.generate / agent.stream. */
  prepareStep: (args: { stepNumber: number; steps: unknown[]; systemMessages: unknown[]; messages?: unknown[] }) => Record<string, unknown> | undefined;
  /** Why the agent stopped; call after the run with what happened. */
  stopReason: (outcome: { steps: number; aborted?: boolean }) => string;
  /** The reason the guard ended the agent's work, if it did (an end check should not ask for more work after that). */
  stopped: () => string | null;
  /** Context budget and observation-masking metrics for diagnostics and tests. */
  metrics: () => StepGuardMetrics;
}

/** Same call twice with nothing changed: redirect. Three times: stop. */
const STALL_REDIRECT = 2;
const STALL_STOP = 3;

function callsOf(step: unknown): { tool: string; key: string }[] {
  const calls = ((step as { toolCalls?: unknown[] })?.toolCalls ?? []) as Record<string, any>[];
  return calls.map(c => {
    const p = c?.payload ?? c;
    return { tool: String(p?.toolName ?? ""), key: JSON.stringify(p?.args ?? p?.input ?? {}) };
  }).filter(c => c.tool);
}

export function createStepGuard(options: StepGuardOptions): StepGuard {
  let stopped: string | null = null;
  const seen = new Map<string, number>();
  let counted = 0;
  const tools: string[] = [];

  const budget = options.contextBudget;
  const maskAtRatio = budget?.maskAtRatio ?? 0.55;
  const maskStepRatio = budget?.maskStepRatio ?? 0.15;
  const baseMaskAt = budget ? budget.workingTokens * maskAtRatio : Infinity;
  let nextMaskAt = baseMaskAt;
  let maskedPasses = 0;
  let maskedTools = 0;
  let lastInputTokens = 0;

  const prepareStep: StepGuard["prepareStep"] = ({ stepNumber, steps, systemMessages, messages }) => {
    // Count the calls of steps finished since the last look, each with the state code saw after them.
    let stall: { tool: string; times: number } | null = null;
    for (const step of steps.slice(counted)) {
      for (const call of callsOf(step)) {
        tools.push(call.tool);
        const key = `${call.tool}\u0000${call.key}\u0000${options.stateKey?.() ?? ""}`;
        const times = (seen.get(key) ?? 0) + 1;
        seen.set(key, times);
        if (times >= STALL_REDIRECT && (!stall || times > stall.times)) stall = { tool: call.tool, times };
      }
    }
    counted = steps.length;

    const lastUsage = (steps.at(-1) as { usage?: { inputTokens?: number; cachedInputTokens?: number } } | undefined)?.usage;
    const reportedTokens = effectiveInputTokens(lastUsage);
    const currentTokens = reportedTokens > 0
      ? reportedTokens
      : messages?.length ? estimateMessagesTokens(messages as { role?: string; content?: unknown }[]) : 0;
    lastInputTokens = currentTokens;

    if (budget && currentTokens < baseMaskAt) nextMaskAt = baseMaskAt;

    let maskedMessages: unknown[] | undefined;
    let didMaskNow = false;
    const passesBefore = maskedPasses;
    if (budget && !stopped && messages?.length && currentTokens >= nextMaskAt) {
      const masked = maskOldToolOutputs(messages, { keepRecentToolSteps: budget.keepRecentToolSteps });
      if (masked.maskedCount > 0) {
        nextMaskAt = Math.max(currentTokens, nextMaskAt) + budget.workingTokens * maskStepRatio;
        maskedMessages = masked.messages;
        maskedPasses++;
        maskedTools += masked.maskedCount;
        didMaskNow = true;
      }
    }

    let decision: GuardDecision = options.decide?.({ step: stepNumber, maxSteps: options.maxSteps, tools: [...tools] }) || {};
    if (stopped) decision = { stop: stopped };
    else if (
      budget?.checkpointAtRatio &&
      currentTokens >= budget.workingTokens * budget.checkpointAtRatio &&
      (!didMaskNow || passesBefore > 0)
    ) {
      decision = { stop: "context_checkpoint" };
    }
    // A stall with a known next action is steered to that action; only a stall with nothing to do next is stopped.
    else if (stall && stall.times >= STALL_STOP && !decision.forceTool) decision = { stop: `stalled: ${stall.tool} repeated ${stall.times} times without progress` };
    else if (stall && !decision.stop) decision = { ...decision, message: [decision.message, `You called ${stall.tool} again with the same input and ` +
      "nothing changed. Do something different, or finish and say what is unresolved."].filter(Boolean).join("\n") };
    if (!decision.stop && stepNumber >= options.maxSteps - 1) decision = { stop: "step limit" };

    if (decision.stop) {
      stopped ??= decision.stop;
      return {
        ...(maskedMessages ? { messages: maskedMessages } : {}),
        activeTools: [],
        toolChoice: "none",
        systemMessages: [...systemMessages, { role: "system", content: decision.stop === "context_checkpoint"
          ? "Stop calling tools now. Summarize clearly what you completed, what findings or saved notes you recorded, and what remains so work can resume immediately in a clean context."
          : "Stop using tools now. Finish with what you have: give your answer or summary, and say plainly what is unfinished and why." }],
      };
    }
    if (decision.forceTool) return {
      ...(maskedMessages ? { messages: maskedMessages } : {}),
      toolChoice: { type: "tool", toolName: decision.forceTool },
      activeTools: [decision.forceTool],
      systemMessages: [...systemMessages, { role: "system", content: decision.message ?? `Call ${decision.forceTool} now.` }],
    };
    if (!decision.activeTools && !decision.message && !maskedMessages) return undefined;
    return {
      ...(maskedMessages ? { messages: maskedMessages } : {}),
      ...(decision.activeTools ? { activeTools: decision.activeTools, ...(decision.activeTools.length ? {} : { toolChoice: "none" }) } : {}),
      ...(decision.message ? { systemMessages: [...systemMessages, { role: "system", content: decision.message }] } : {}),
    };
  };

  return {
    prepareStep,
    stopped: () => stopped,
    stopReason: ({ steps, aborted }) => aborted ? "aborted (budget or cancel)" : stopped ?? (steps >= options.maxSteps ? "step limit" : "finished"),
    metrics: () => ({ maskedPasses, maskedTools, lastInputTokens }),
  };
}

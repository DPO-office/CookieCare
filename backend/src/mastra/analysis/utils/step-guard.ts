/**
 * Step guards: code that runs before every model step of an agent (Mastra's prepareStep), the idea of test-client's
 * StepProcessor. Each agent gets its own rule, and a rule acts on what has actually happened (the step budget, the
 * tools called, the state code keeps), never on a timer: forcing a checklist call every few steps would cost a full
 * context resend each time while our records are already kept by code.
 *
 * A rule can narrow the tools for the next step, add a system message, or end the agent's work (tools off and an
 * instruction to wrap up). The guard also notices stalls: the same call with the same input while nothing in the
 * code state changed. It records why the agent stopped, so runs and logs can say it.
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

export interface StepGuardOptions {
  maxSteps: number;
  decide?: (view: GuardView) => GuardDecision | null | undefined | void;
  /** A short fingerprint of the code state (e.g. results recorded, scopes set); a repeated call with no change is a stall. */
  stateKey?: () => string;
}

export interface StepGuard {
  /** Pass as `prepareStep` to agent.generate / agent.stream. */
  prepareStep: (args: { stepNumber: number; steps: unknown[]; systemMessages: unknown[] }) => Record<string, unknown> | undefined;
  /** Why the agent stopped; call after the run with what happened. */
  stopReason: (outcome: { steps: number; aborted?: boolean }) => string;
  /** The reason the guard ended the agent's work, if it did (an end check should not ask for more work after that). */
  stopped: () => string | null;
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

  const prepareStep: StepGuard["prepareStep"] = ({ stepNumber, steps, systemMessages }) => {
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

    let decision: GuardDecision = options.decide?.({ step: stepNumber, maxSteps: options.maxSteps, tools: [...tools] }) || {};
    if (stopped) decision = { stop: stopped };
    // A stall with a known next action is steered to that action; only a stall with nothing to do next is stopped.
    else if (stall && stall.times >= STALL_STOP && !decision.forceTool) decision = { stop: `stalled: ${stall.tool} repeated ${stall.times} times without progress` };
    else if (stall && !decision.stop) decision = { ...decision, message: [decision.message, `You called ${stall.tool} again with the same input and ` +
      "nothing changed. Do something different, or finish and say what is unresolved."].filter(Boolean).join("\n") };
    if (!decision.stop && stepNumber >= options.maxSteps - 1) decision = { stop: "step limit" };

    if (decision.stop) {
      stopped ??= decision.stop;
      return { activeTools: [], toolChoice: "none", systemMessages: [...systemMessages, { role: "system", content:
        "Stop using tools now. Finish with what you have: give your answer or summary, and say plainly what is unfinished and why." }] };
    }
    if (decision.forceTool) return { toolChoice: { type: "tool", toolName: decision.forceTool }, activeTools: [decision.forceTool],
      systemMessages: [...systemMessages, { role: "system", content: decision.message ?? `Call ${decision.forceTool} now.` }] };
    if (!decision.activeTools && !decision.message) return undefined;
    return {
      ...(decision.activeTools ? { activeTools: decision.activeTools, ...(decision.activeTools.length ? {} : { toolChoice: "none" }) } : {}),
      ...(decision.message ? { systemMessages: [...systemMessages, { role: "system", content: decision.message }] } : {}),
    };
  };

  return {
    prepareStep,
    stopped: () => stopped,
    stopReason: ({ steps, aborted }) => aborted ? "aborted (budget or cancel)" : stopped ?? (steps >= options.maxSteps ? "step limit" : "finished"),
  };
}

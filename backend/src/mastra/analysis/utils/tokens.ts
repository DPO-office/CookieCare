import { modelIdOf, priceFor } from "../agents/model/index.js";

/** Known context-window sizes (in tokens) for models used in the analysis module. */
export const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "glm-5.3": 1_000_000,
  "glm-5.3-flash": 1_000_000,
  "anthropic-claude-sonnet-5.5": 1_000_000,
  "anthropic-claude-5-sonnet": 1_000_000,
  "anthropic-claude-5.5-haiku": 1_000_000,
  "anthropic-claude-4.6-sonnet": 200_000,
  "deepseek-v4-pro-0813": 1_000_000,
  "deepseek-v4.1-flash": 1_000_000,
};

const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_WORKING_BUDGET = 100_000;

/** Hard API context window for `model`, honoring `ANALYSIS_CONTEXT_WINDOW` when set. */
export function modelContextWindow(model: unknown): number {
  const override = Number(process.env.ANALYSIS_CONTEXT_WINDOW);
  if (Number.isFinite(override) && override > 0) return Math.floor(override);
  const id = modelIdOf(model);
  if (id && MODEL_CONTEXT_WINDOWS[id]) return MODEL_CONTEXT_WINDOWS[id]!;
  return DEFAULT_CONTEXT_WINDOW;
}

/**
 * Practical working token budget for quality, latency, and cost control (even on 1M-window models).
 * Clamped to at most 85% of the model's hard context window.
 */
export function workingContextBudget(model: unknown): number {
  const override = Number(process.env.ANALYSIS_WORKING_CONTEXT_BUDGET);
  const configured = Number.isFinite(override) && override > 0 ? Math.floor(override) : DEFAULT_WORKING_BUDGET;
  return Math.min(configured, Math.floor(modelContextWindow(model) * 0.85));
}

/**
 * Total prompt tokens actually sent on a step.
 * DigitalOcean / OpenAI-compatible usage includes cached tokens inside `inputTokens`, so we take `Math.max`
 * rather than summing `inputTokens + cachedInputTokens`.
 */
export function effectiveInputTokens(usage?: { inputTokens?: number | null; cachedInputTokens?: number | null } | null): number {
  if (!usage) return 0;
  return Math.max(usage.inputTokens ?? 0, usage.cachedInputTokens ?? 0);
}

/** Fast character-based token estimate before a model API call has reported real usage. */
export function estimateTokens(text: string): number {
  return text ? Math.ceil(text.length / 3.8) : 0;
}

/** Estimates input tokens across an array of chat/model messages (string or structured content). */
export function estimateMessagesTokens(messages: ReadonlyArray<{ role?: string; content?: unknown }>): number {
  let total = 0;
  for (const m of messages) {
    const raw = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    total += estimateTokens(raw) + 8;
  }
  return total;
}

/** Estimates USD spend for one model call/run (cached input tokens billed at 10% of standard input rate). */
export function estimateUsdCost(
  model: unknown,
  usage: { inputTokens?: number | null; outputTokens?: number | null; cachedInputTokens?: number | null },
): number {
  const id = modelIdOf(model) || "glm-5.3";
  const price = priceFor(id);
  const totalIn = effectiveInputTokens(usage);
  const cached = Math.min(totalIn, Math.max(0, usage.cachedInputTokens ?? 0));
  const uncached = Math.max(0, totalIn - cached);
  const out = Math.max(0, usage.outputTokens ?? 0);
  return ((uncached + cached * 0.1) * price.input + out * price.output) / 1_000_000;
}

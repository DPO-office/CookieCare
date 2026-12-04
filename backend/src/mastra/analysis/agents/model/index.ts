import type { MastraModelConfig } from "@mastra/core/llm";
import { DigitalOceanInferenceClient } from "../../../../llm/provider/digitalocean-client.js";
import type { ModelCall } from "../../utils/assess.js";
import {
  classifyFallbackError,
  createFallbackLanguageModel,
  DEFAULT_FAST_FALLBACKS,
  DEFAULT_REASONING_FALLBACKS,
  isModelFallbackEnabled,
  modelCooldowns,
  ModelCooldownRegistry,
  resolveFallbackChain,
  type AnalysisModelRole,
  type FallbackLanguageModel,
} from "./fallback.js";

export {
  classifyFallbackError,
  createFallbackLanguageModel,
  DEFAULT_FAST_FALLBACKS,
  DEFAULT_REASONING_FALLBACKS,
  isModelFallbackEnabled,
  modelCooldowns,
  ModelCooldownRegistry,
  resolveFallbackChain,
  type AnalysisModelRole,
  type FallbackLanguageModel,
};

export const DO_BASE_URL = "https://inference.do-ai.run/v1";

/**
 * Per-role models (all overridable by env so evaluations or ops can swap any role without code changes).
 * Prompt caching is intra-agent (each role has its own system prompt and toolset), so assigning each role the
 * best price/quality model preserves cache hit rates within every agent loop and Assessor batch run.
 * - lead / skill / assessor / writer: GLM-5.3 at low reasoning (benchmarked 97% on clear-cut checks at ~$0.018/call + DO cache).
 * - specialist / fast (profiler, compaction): GLM-5.3 Flash (fast, low-cost routing and structured extraction).
 * - Override any role via env (e.g. ANALYSIS_WRITER_MODEL) when other subscription models are enabled.
 */
function fastDefault(): string {
  return process.env.DO_LLM_FAST_MODEL?.trim() || "glm-5.3-flash";
}

export const ANALYSIS_MODELS = {
  get lead() { return process.env.ANALYSIS_LEAD_MODEL ?? "glm-5.3"; },
  get specialist() { return process.env.ANALYSIS_SPECIALIST_MODEL ?? fastDefault(); },
  get skill() { return process.env.ANALYSIS_SKILL_MODEL ?? "glm-5.3"; },
  get assessor() { return process.env.ANALYSIS_ASSESSOR_MODEL ?? "glm-5.3"; },
  get fast() { return process.env.ANALYSIS_FAST_MODEL ?? fastDefault(); },
  /** Presents every answer (lead/run-writer.ts). */
  get writer() { return process.env.ANALYSIS_WRITER_MODEL ?? "glm-5.3"; },
  get leadReasoning() { return (process.env.ANALYSIS_LEAD_REASONING ?? "low") as "low" | "high" | "none"; },
  get specialistReasoning() { return (process.env.ANALYSIS_SPECIALIST_REASONING ?? "low") as "low" | "high" | "none"; },
  get skillReasoning() { return (process.env.ANALYSIS_SKILL_REASONING ?? "low") as "low" | "high" | "none"; },
  get assessorReasoning() { return (process.env.ANALYSIS_ASSESSOR_REASONING ?? "low") as "low" | "high"; },
  get fastReasoning() { return (process.env.ANALYSIS_FAST_REASONING ?? "low") as "low" | "high"; },
  get writerReasoning() { return (process.env.ANALYSIS_WRITER_REASONING ?? "low") as "low" | "high" | "none"; },
};

/** Reference per-million-token pricing on DigitalOcean for eval budgeting and cost logs. */
export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  "glm-5.3": { input: 1.40, output: 4.40 },
  "glm-5.3-flash": { input: 0.25, output: 1.00 },
  "deepseek-v4-pro-0813": { input: 1.32, output: 3.96 },
  "deepseek-v4.1-flash": { input: 0.25, output: 1.00 },
  "kimi-k3.1-pro": { input: 2.00, output: 10.00 },
  "anthropic-claude-sonnet-5.5": { input: 2.00, output: 10.00 },
  "anthropic-claude-5-sonnet": { input: 2.00, output: 10.00 },
  "anthropic-claude-4.6-sonnet": { input: 3.00, output: 15.00 },
  "anthropic-claude-5.5-haiku": { input: 0.80, output: 4.00 },
};

export function priceFor(modelId: string): { input: number; output: number } {
  return MODEL_PRICES[modelId] ?? MODEL_PRICES["glm-5.3"]!;
}

/** Extracts the model id from a MastraModelConfig object or "provider/model" string. */
export function modelIdOf(model: unknown): string {
  if (typeof model === "string") return model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
  if (model && typeof model === "object" && "modelId" in model && typeof (model as { modelId?: unknown }).modelId === "string")
    return (model as { modelId: string }).modelId;
  return "";
}

/** DigitalOcean accepts reasoning_effort on GLM-5.3 and OpenAI GPT-5/6 reasoning models, not Claude models. */
export function supportsReasoningEffort(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return id.startsWith("glm-5.3") || /^openai-gpt-(5|6)/.test(id);
}

/**
 * Provider options for a Mastra agent call. Omits reasoningEffort when disabled or when the target model
 * (such as Claude Sonnet) does not take a DigitalOcean reasoning_effort flag.
 */
export function doReasoningOptions(model: unknown, effort?: string): { providerOptions: { digitalocean: { reasoningEffort: string } } } | Record<string, never> {
  if (!effort || effort === "none" || effort === "off") return {};
  const id = modelIdOf(model);
  if (id && !supportsReasoningEffort(id)) return {};
  return { providerOptions: { digitalocean: { reasoningEffort: effort } } };
}

export interface DoModelFallbackOptions {
  role?: AnalysisModelRole;
  fallbacks?: string[];
  cooldowns?: ModelCooldownRegistry;
  onFallback?: (event: { role: AnalysisModelRole; from: string; to: string; reason: string; cooldownSec: number }) => void;
}

/** Mastra model config for an agent that plans and calls tools, with automatic rate-limit fallback. */
export function doAgentModel(
  modelId: string = ANALYSIS_MODELS.lead,
  options: DoModelFallbackOptions = {},
): MastraModelConfig {
  const role = options.role ?? "lead";
  const chain = resolveFallbackChain(modelId, role, options.fallbacks);
  if (chain.length <= 1) {
    return { providerId: "digitalocean", modelId, url: DO_BASE_URL, apiKey: process.env.DO_MODEL_ACCESS_KEY };
  }
  return createFallbackLanguageModel(chain, {
    role,
    url: DO_BASE_URL,
    supportsReasoning: supportsReasoningEffort,
    ...(options.cooldowns ? { cooldowns: options.cooldowns } : {}),
    ...(options.onFallback ? { onFallback: options.onFallback } : {}),
  });
}

/** Direct structured model call (Assessor, Verifier, Playbook extraction, or fast Profiler/Compactor) with automatic fallback. */
export function doAssessorCall(
  model = ANALYSIS_MODELS.assessor,
  reasoning = ANALYSIS_MODELS.assessorReasoning,
  client = new DigitalOceanInferenceClient(),
  options: DoModelFallbackOptions = {},
): ModelCall {
  const role = options.role ?? "assessor";
  const registry = options.cooldowns ?? modelCooldowns;
  return async ({ system, prompt, schema }) => {
    const chain = resolveFallbackChain(model, role, options.fallbacks);
    const ordered = registry.orderCandidates(chain.length ? chain : [model]);
    let lastError: unknown;

    for (let i = 0; i < ordered.length; i++) {
      const candidate = ordered[i]!;
      const hasNext = i < ordered.length - 1;
      const effort = supportsReasoningEffort(candidate) ? reasoning : undefined;
      const base = {
        model: candidate,
        systemInstruction: system,
        prompt,
        maxCompletionTokens: 16_000,
        timeoutMs: 300_000,
        failFastOnRateLimit: hasNext,
        ...(effort ? { reasoningEffort: effort } : {}),
      };
      try {
        let result;
        try {
          result = await client.chat({ ...base, temperature: 0, responseSchema: schema });
        } catch (error) {
          if (!/HTTP 400|HTTP 422/.test(String(error))) throw error;
          result = await client.chat(base);
        }
        return {
          text: result.text,
          inputTokens: result.usage?.inputTokens ?? 0,
          outputTokens: result.usage?.outputTokens ?? 0,
          cachedInputTokens: result.usage?.cachedInputTokens ?? 0,
        };
      } catch (error) {
        lastError = error;
        const decision = classifyFallbackError(error);
        if (decision.shouldFallback) {
          registry.markUnavailable(candidate, decision.cooldownMs, decision.reason);
          if (hasNext) {
            const nextId = ordered[i + 1]!;
            const cooldownSec = Math.round(decision.cooldownMs / 1000);
            console.warn(
              `[analysis:model] ${role} model "${candidate}" failed (${decision.reason}; cooling ${cooldownSec}s) -> falling back to "${nextId}"`,
            );
            options.onFallback?.({ role, from: candidate, to: nextId, reason: decision.reason, cooldownSec });
            continue;
          }
        }
        throw error;
      }
    }
    throw lastError;
  };
}

/** Low-cost structured model call for document profiling and session compaction, with automatic fallback. */
export function doFastCall(
  model = ANALYSIS_MODELS.fast,
  reasoning = ANALYSIS_MODELS.fastReasoning,
  client = new DigitalOceanInferenceClient(),
  options: DoModelFallbackOptions = {},
): ModelCall {
  return doAssessorCall(model, reasoning, client, { role: "fast", ...options });
}

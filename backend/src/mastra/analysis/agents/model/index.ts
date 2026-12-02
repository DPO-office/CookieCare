import { DigitalOceanInferenceClient } from "../../../../llm/provider/digitalocean-client.js";
import type { ModelCall } from "../../utils/assess.js";

export const DO_BASE_URL = "https://inference.do-ai.run/v1";

/**
 * Models chosen in step 2 (2026-11-30, Bitrix DPA vs GDPR Art 28): GLM-5.3 with low reasoning was 97% right on
 * clear-cut items at ~$0.018 per call. Overridable by env so a later evaluation can swap them without code changes.
 */
export const ANALYSIS_MODELS = {
  specialist: process.env.ANALYSIS_SPECIALIST_MODEL ?? "glm-5.3",
  assessor: process.env.ANALYSIS_ASSESSOR_MODEL ?? "glm-5.3",
  assessorReasoning: (process.env.ANALYSIS_ASSESSOR_REASONING ?? "low") as "low" | "high",
  /** Presents every answer (lead/run-writer.ts); the presentation eval decides whether a stronger model is worth it. */
  writer: process.env.ANALYSIS_WRITER_MODEL ?? "glm-5.3",
};

/** Mastra model config for an agent that plans and calls tools. */
export function doAgentModel(modelId: string = ANALYSIS_MODELS.specialist) {
  return { providerId: "digitalocean", modelId, url: DO_BASE_URL, apiKey: process.env.DO_MODEL_ACCESS_KEY };
}

/** The Assessor's model call: JSON schema when the model accepts it, plain prompt otherwise; code validates either way. */
export function doAssessorCall(model = ANALYSIS_MODELS.assessor, reasoning = ANALYSIS_MODELS.assessorReasoning,
  client = new DigitalOceanInferenceClient()): ModelCall {
  return async ({ system, prompt, schema }) => {
    const base = { model, systemInstruction: system, prompt, maxCompletionTokens: 16_000, timeoutMs: 300_000, reasoningEffort: reasoning };
    let result;
    try { result = await client.chat({ ...base, temperature: 0, responseSchema: schema }); }
    catch (error) {
      if (!/HTTP 400|HTTP 422/.test(String(error))) throw error;
      result = await client.chat(base);
    }
    return { text: result.text, inputTokens: result.usage?.inputTokens ?? 0, outputTokens: result.usage?.outputTokens ?? 0,
      cachedInputTokens: result.usage?.cachedInputTokens ?? 0 };
  };
}

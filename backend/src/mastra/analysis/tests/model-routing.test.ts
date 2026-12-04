import assert from "node:assert/strict";
import test from "node:test";
import { DigitalOceanHttpError, DigitalOceanInferenceClient } from "../../../llm/provider/digitalocean-client.js";
import {
  ANALYSIS_MODELS,
  classifyFallbackError,
  createFallbackLanguageModel,
  doAgentModel,
  doAssessorCall,
  doReasoningOptions,
  ModelCooldownRegistry,
  modelIdOf,
  priceFor,
  resolveFallbackChain,
  supportsReasoningEffort,
  type FallbackLanguageModel,
} from "../agents/model/index.js";
import { InMemoryRuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { scriptedModel, textStep } from "./helpers.js";

test("per-role model defaults segregate fast, reasoning, and writer tiers", () => {
  assert.equal(ANALYSIS_MODELS.lead, process.env.ANALYSIS_LEAD_MODEL ?? "glm-5.3");
  assert.equal(ANALYSIS_MODELS.assessor, process.env.ANALYSIS_ASSESSOR_MODEL ?? "glm-5.3");
  assert.equal(ANALYSIS_MODELS.skill, process.env.ANALYSIS_SKILL_MODEL ?? "glm-5.3");
  assert.equal(ANALYSIS_MODELS.specialist, process.env.ANALYSIS_SPECIALIST_MODEL ?? (process.env.DO_LLM_FAST_MODEL?.trim() || "glm-5.3-flash"));
  assert.equal(ANALYSIS_MODELS.fast, process.env.ANALYSIS_FAST_MODEL ?? (process.env.DO_LLM_FAST_MODEL?.trim() || "glm-5.3-flash"));
  assert.equal(ANALYSIS_MODELS.writer, process.env.ANALYSIS_WRITER_MODEL ?? "glm-5.3");
  assert.ok(priceFor("glm-5.3-flash").input < priceFor("glm-5.3").input);
  assert.ok(priceFor("anthropic-claude-sonnet-5.5").output > priceFor("glm-5.3").output);
});

test("ANALYSIS_MODELS reflects runtime env overrides dynamically (safe when imported before dotenv)", () => {
  const prevLead = process.env.ANALYSIS_LEAD_MODEL;
  const prevWriter = process.env.ANALYSIS_WRITER_MODEL;
  try {
    process.env.ANALYSIS_LEAD_MODEL = "deepseek-v4-pro-0813";
    process.env.ANALYSIS_WRITER_MODEL = "anthropic-claude-5-sonnet";
    assert.equal(ANALYSIS_MODELS.lead, "deepseek-v4-pro-0813");
    assert.equal(ANALYSIS_MODELS.writer, "anthropic-claude-5-sonnet");
  } finally {
    if (prevLead === undefined) delete process.env.ANALYSIS_LEAD_MODEL; else process.env.ANALYSIS_LEAD_MODEL = prevLead;
    if (prevWriter === undefined) delete process.env.ANALYSIS_WRITER_MODEL; else process.env.ANALYSIS_WRITER_MODEL = prevWriter;
  }
});

test("doReasoningOptions sends reasoningEffort only on models that support it", () => {
  assert.equal(modelIdOf(doAgentModel("glm-5.3")), "glm-5.3");
  assert.equal(modelIdOf("digitalocean/anthropic-claude-sonnet-5.5"), "anthropic-claude-sonnet-5.5");
  assert.equal(supportsReasoningEffort("glm-5.3"), true);
  assert.equal(supportsReasoningEffort("glm-5.3-flash"), true);
  assert.equal(supportsReasoningEffort("anthropic-claude-sonnet-5.5"), false);
  assert.equal(supportsReasoningEffort("deepseek-v4-pro-0813"), false);

  assert.deepEqual(doReasoningOptions(doAgentModel("glm-5.3"), "low"), { providerOptions: { digitalocean: { reasoningEffort: "low" } } });
  assert.deepEqual(doReasoningOptions(doAgentModel("glm-5.3-flash"), "low"), { providerOptions: { digitalocean: { reasoningEffort: "low" } } });
  assert.deepEqual(doReasoningOptions(doAgentModel("anthropic-claude-sonnet-5.5"), "low"), {});
  assert.deepEqual(doReasoningOptions(doAgentModel("glm-5.3"), "none"), {});
});

test("runLeadAgent uses the dedicated fast profiler call when supplied instead of assessor", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "doc1", sessionId, name: "Agreement.pdf", order: 1,
    text: "1. Term\nEither party may end this agreement with 30 days' written notice." }));
  let profilerCalls = 0;
  let assessorCalls = 0;
  const profiler: ModelCall = async () => {
    profilerCalls++;
    return {
      text: JSON.stringify({
        documentType: "service agreement", title: "Agreement", summary: "Short test agreement.", governingLaw: null,
        parties: [], regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false,
      }),
      inputTokens: 100, outputTokens: 40,
    };
  };
  const assessor: ModelCall = async () => {
    assessorCalls++;
    throw new Error("assessor should not be called for profiling when profiler is supplied");
  };
  const result = await runLeadAgent({
    store, catalog: new InMemoryRuleCatalog([], {}),
    leadModel: scriptedModel([() => textStep("The notice period is 30 days.")], []) as never,
    specialistModel: scriptedModel([], []) as never,
    assessor, profiler,
  }, { actorId: "alice", sessionId, message: "What is the notice period?" });

  assert.equal(profilerCalls, 1);
  assert.equal(assessorCalls, 0);
  assert.equal(result.profiled, 1);
  assert.match(result.text, /30 days/);
});

test("resolveFallbackChain builds deduplicated role chains and honours env overrides", () => {
  const prevRole = process.env.ANALYSIS_LEAD_FALLBACKS;
  const prevDisable = process.env.ANALYSIS_MODEL_FALLBACK;
  try {
    delete process.env.ANALYSIS_LEAD_FALLBACKS;
    delete process.env.ANALYSIS_MODEL_FALLBACK;
    const flagship = resolveFallbackChain("glm-5.3", "lead");
    assert.equal(flagship[0], "glm-5.3");
    assert.ok(flagship.includes("deepseek-v4-pro-0813"));
    assert.equal(new Set(flagship).size, flagship.length);

    const fast = resolveFallbackChain("glm-5.3-flash", "fast");
    assert.equal(fast[0], "glm-5.3-flash");
    assert.ok(fast.includes("deepseek-v4.1-flash"));

    process.env.ANALYSIS_LEAD_FALLBACKS = "kimi-k3.1-pro, glm-5.3, deepseek-v4-pro-0813";
    // A fallback never costs more than the model it replaces (live 2026-12-03): the pricier model is left out.
    assert.deepEqual(resolveFallbackChain("glm-5.3", "lead"), ["glm-5.3", "deepseek-v4-pro-0813"]);
    process.env.ANALYSIS_ALLOW_PRICIER_FALLBACK = "true";
    assert.deepEqual(resolveFallbackChain("glm-5.3", "lead"), ["glm-5.3", "kimi-k3.1-pro", "deepseek-v4-pro-0813"]);
    delete process.env.ANALYSIS_ALLOW_PRICIER_FALLBACK;
    assert.deepEqual(resolveFallbackChain("glm-5.3-flash", "fast").filter(m => m === "deepseek-v4-pro-0813"), [],
      "a cheap model never falls back to an expensive one");

    process.env.ANALYSIS_MODEL_FALLBACK = "false";
    assert.deepEqual(resolveFallbackChain("glm-5.3", "lead"), ["glm-5.3"]);
  } finally {
    if (prevRole === undefined) delete process.env.ANALYSIS_LEAD_FALLBACKS; else process.env.ANALYSIS_LEAD_FALLBACKS = prevRole;
    if (prevDisable === undefined) delete process.env.ANALYSIS_MODEL_FALLBACK; else process.env.ANALYSIS_MODEL_FALLBACK = prevDisable;
  }
});

test("classifyFallbackError distinguishes rate limits/outages from bad requests and aborts", () => {
  const daily = classifyFallbackError(new DigitalOceanHttpError({
    status: 429, model: "glm-5.3", body: "Rate limit exceeded: tokens_per_day.",
    isDailyLimit: true, retryAfterSec: 53, resetAtMs: null,
  }));
  assert.equal(daily.shouldFallback, true);
  assert.ok(daily.cooldownMs >= 90_000 && daily.cooldownMs <= 600_000);

  const rpm = classifyFallbackError(Object.assign(new Error("Too Many Requests"), {
    statusCode: 429, responseHeaders: { "retry-after": "25" },
  }));
  assert.equal(rpm.shouldFallback, true);
  assert.equal(rpm.cooldownMs, 25_000);

  const tier = classifyFallbackError(Object.assign(new Error("Forbidden"), {
    statusCode: 403, responseBody: "this model is not available for your subscription tier",
  }));
  assert.equal(tier.shouldFallback, true);
  assert.ok(tier.cooldownMs >= 600_000);

  const badReq = classifyFallbackError(Object.assign(new Error("Bad Request"), { statusCode: 400 }));
  assert.equal(badReq.shouldFallback, false);

  const abortErr = new Error("Aborted");
  abortErr.name = "AbortError";
  assert.equal(classifyFallbackError(abortErr).shouldFallback, false);
});

test("createFallbackLanguageModel fails over on 429, strips unsupported reasoningEffort, and shares cooldown across calls", async () => {
  const registry = new ModelCooldownRegistry();
  const attempted: { model: string; hasReasoning: boolean; method: string }[] = [];
  const events: { from: string; to: string; reason: string }[] = [];

  const mockBuilder = (id: string): FallbackLanguageModel => ({
    specificationVersion: "v2",
    provider: "digitalocean",
    modelId: id,
    defaultObjectGenerationMode: "json",
    supportsStructuredOutputs: true,
    supportsImageUrls: true,
    supportedUrls: Promise.resolve({}),
    doGenerate: async (opts) => {
      const po = opts.providerOptions as { digitalocean?: { reasoningEffort?: string } } | undefined;
      attempted.push({ model: id, hasReasoning: !!po?.digitalocean?.reasoningEffort, method: "doGenerate" });
      if (id === "glm-5.3") {
        throw Object.assign(new Error("Rate limit exceeded: tokens_per_day."), {
          statusCode: 429,
          responseHeaders: { "x-ratelimit-remaining-tokens-per-day": "0", "retry-after": "53" },
        });
      }
      return { content: [{ type: "text", text: `ok from ${id}` }], finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] } as never;
    },
    doStream: async (opts) => {
      const po = opts.providerOptions as { digitalocean?: { reasoningEffort?: string } } | undefined;
      attempted.push({ model: id, hasReasoning: !!po?.digitalocean?.reasoningEffort, method: "doStream" });
      if (id === "glm-5.3") {
        throw Object.assign(new Error("Rate limit exceeded"), { statusCode: 429 });
      }
      return { stream: new ReadableStream({ start(c) { c.close(); } }) } as never;
    },
  });

  const model = createFallbackLanguageModel(["glm-5.3", "deepseek-v4-pro-0813", "kimi-k3.1-pro"], {
    role: "lead",
    url: "https://inference.do-ai.run/v1",
    cooldowns: registry,
    supportsReasoning: supportsReasoningEffort,
    buildModel: mockBuilder,
    onFallback: (e) => events.push({ from: e.from, to: e.to, reason: e.reason }),
  });

  const opts = { prompt: [], providerOptions: { digitalocean: { reasoningEffort: "low" } } } as never;
  const first = await model.doGenerate(opts) as unknown as { content: { text: string }[] };
  assert.equal(first.content[0]!.text, "ok from deepseek-v4-pro-0813");
  assert.equal(events.length, 1);
  assert.equal(events[0]!.from, "glm-5.3");
  assert.equal(events[0]!.to, "deepseek-v4-pro-0813");
  assert.deepEqual(attempted, [
    { model: "glm-5.3", hasReasoning: true, method: "doGenerate" },
    { model: "deepseek-v4-pro-0813", hasReasoning: false, method: "doGenerate" },
  ]);

  // Second call skips glm-5.3 upfront because it is already cooling down in the shared registry.
  await model.doStream(opts);
  assert.equal(attempted.length, 3);
  assert.deepEqual(attempted[2], { model: "deepseek-v4-pro-0813", hasReasoning: false, method: "doStream" });
  assert.equal(registry.isCoolingDown("glm-5.3"), true);
});

test("doAssessorCall fails fast on daily 429 without sleeping and falls back to the next healthy model", async () => {
  const registry = new ModelCooldownRegistry();
  const seenModels: { model: string; hasReasoning: boolean }[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { model: string; reasoning_effort?: string };
    seenModels.push({ model: body.model, hasReasoning: !!body.reasoning_effort });
    if (body.model === "glm-5.3") {
      return new Response(
        JSON.stringify({ error: { message: "Rate limit exceeded: tokens_per_day." } }),
        { status: 429, headers: { "x-ratelimit-remaining-tokens-per-day": "0", "retry-after": "53" } },
      );
    }
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const client = new DigitalOceanInferenceClient("test-key", fakeFetch);
  const call = doAssessorCall("glm-5.3", "low", client, {
    role: "assessor",
    fallbacks: ["deepseek-v4-pro-0813", "kimi-k3.1-pro"],
    cooldowns: registry,
  });

  const start = Date.now();
  const res = await call({ system: "sys", prompt: "hi", schema: {} });
  const elapsed = Date.now() - start;
  assert.equal(res.text, "{\"ok\":true}");
  assert.ok(elapsed < 2000, `must fail fast without retry sleep (took ${elapsed}ms)`);
  assert.deepEqual(seenModels, [
    { model: "glm-5.3", hasReasoning: true },
    { model: "deepseek-v4-pro-0813", hasReasoning: false },
  ]);
  assert.equal(registry.isCoolingDown("glm-5.3"), true);

  // Subsequent call uses deepseek immediately (zero wasted 429 call to glm-5.3).
  await call({ system: "sys", prompt: "hi again", schema: {} });
  assert.equal(seenModels.length, 3);
  assert.equal(seenModels[2]!.model, "deepseek-v4-pro-0813");
});

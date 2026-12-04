/** DigitalOcean serverless inference uses an OpenAI-compatible chat endpoint. */
export const DO_CHAT_URL = "https://inference.do-ai.run/v1/chat/completions";
/** OpenAI-compatible embeddings on the same key, e.g. qwen3-embedding-0.6b. */
export const DO_EMBEDDINGS_URL = "https://inference.do-ai.run/v1/embeddings";

export interface DoEmbedResult {
  /** One vector per input, in input order. */
  vectors: number[][];
  usage: { inputTokens: number | null } | null;
}

export interface DoChatRequest {
  model: string;
  systemInstruction: string;
  prompt: string;
  temperature?: number;
  maxCompletionTokens?: number;
  reasoningEffort?: "low" | "high" | "max";
  responseSchema?: unknown;
  responseSchemaStrict?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  retryOnTimeout?: boolean;
  /** When true (e.g. a fallback model is waiting), skip multi-minute retry sleeps on 429/503/529 and throw immediately. */
  failFastOnRateLimit?: boolean;
}

export class DigitalOceanHttpError extends Error {
  readonly status: number;
  readonly model: string;
  readonly body: string;
  readonly isDailyLimit: boolean;
  readonly retryAfterSec: number | null;
  readonly resetAtMs: number | null;

  constructor(opts: {
    status: number;
    model: string;
    body: string;
    isDailyLimit: boolean;
    retryAfterSec: number | null;
    resetAtMs: number | null;
  }) {
    const suffix = opts.isDailyLimit ? " (tokens_per_day exhausted)" : opts.body ? `: ${opts.body.slice(0, 200)}` : "";
    super(`DigitalOcean inference failed with HTTP ${opts.status} on ${opts.model}${suffix}`);
    this.name = "DigitalOceanHttpError";
    this.status = opts.status;
    this.model = opts.model;
    this.body = opts.body;
    this.isDailyLimit = opts.isDailyLimit;
    this.retryAfterSec = opts.retryAfterSec;
    this.resetAtMs = opts.resetAtMs;
  }
}

export interface DoChatResult {
  text: string;
  finishReason: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null; cachedInputTokens?: number | null } | null;
  rawResponse: unknown;
}

export class DigitalOceanInferenceClient {
  constructor(private readonly apiKey = process.env.DO_MODEL_ACCESS_KEY,
    private readonly fetcher: typeof fetch = fetch) {}

  async chat(input: DoChatRequest): Promise<DoChatResult> {
    if (!this.apiKey?.trim()) throw new Error("DO_MODEL_ACCESS_KEY is required for DigitalOcean inference");
    if (!input.model.trim()) throw new Error("DigitalOcean model ID is required");
    const messages = [
      ...(input.systemInstruction.trim() ? [{ role: "system", content: input.systemInstruction }] : []),
      { role: "user", content: input.prompt },
    ];
    const body: Record<string, unknown> = { model: input.model, messages, stream: false,
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      ...(input.maxCompletionTokens === undefined ? {} : { max_completion_tokens: input.maxCompletionTokens }),
      ...(input.reasoningEffort === undefined ? {} : { reasoning_effort: input.reasoningEffort }),
      // Existing task schemas include bounds and optional properties beyond the strict subset.
      // Their callers retain the final Zod checks; use the schema to guide generation here.
      ...(input.responseSchema === undefined ? {} : { response_format: { type: "json_schema",
        json_schema: { name: "structured_output", strict: input.responseSchemaStrict ?? false,
          schema: input.responseSchema } } }),
    };
    const defaultTimeout = process.env.DO_INFERENCE_TIMEOUT_MS ? Number(process.env.DO_INFERENCE_TIMEOUT_MS) : 600_000;
    const maxRetries = process.env.DO_INFERENCE_MAX_RETRIES ? Number(process.env.DO_INFERENCE_MAX_RETRIES) : 6;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const deadline = AbortSignal.timeout(input.timeoutMs ?? defaultTimeout);
        const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
        const response = await this.fetcher(DO_CHAT_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
            Connection: "close",
          },
          body: JSON.stringify(body),
          signal,
        });

        if (!response.ok) {
          const bodyText = await response.text().catch(() => "");
          const retryAfterRaw = Number(response.headers.get("retry-after"));
          const retryAfterSec = Number.isFinite(retryAfterRaw) && retryAfterRaw > 0 ? retryAfterRaw : null;
          const resetDailyRaw = Number(response.headers.get("x-ratelimit-reset-tokens-per-day"));
          const resetReqRaw = Number(response.headers.get("x-ratelimit-reset-requests"));
          const resetEpochSec = Number.isFinite(resetDailyRaw) && resetDailyRaw > 0
            ? resetDailyRaw
            : Number.isFinite(resetReqRaw) && resetReqRaw > 0 ? resetReqRaw : null;
          const resetAtMs = resetEpochSec ? (resetEpochSec > 1e12 ? resetEpochSec : resetEpochSec * 1000) : null;
          const isDailyLimit = response.status === 429 && (
            response.headers.get("x-ratelimit-remaining-tokens-per-day") === "0" ||
            /tokens_per_day/i.test(bodyText)
          );
          const httpError = new DigitalOceanHttpError({
            status: response.status,
            model: input.model,
            body: bodyText,
            isDailyLimit,
            retryAfterSec,
            resetAtMs,
          });
          // Never sleep through 6 retries when daily quota is exhausted or when a caller has a fallback model ready.
          if (isDailyLimit || (input.failFastOnRateLimit && [429, 502, 503, 504, 529].includes(response.status))) {
            throw httpError;
          }
          if ([429, 500, 502, 503, 504, 529].includes(response.status) && attempt < maxRetries) {
            const delayMs = retryAfterSec !== null
              ? Math.min(retryAfterSec * 1000, 60000)
              : Math.min(attempt * 4000, 30000);
            process.stdout.write(`      ⚠ DigitalOcean returned HTTP ${response.status} on ${input.model} (overload/transient); retrying in ${(delayMs / 1000).toFixed(1)}s (attempt ${attempt}/${maxRetries})...\n`);
            await new Promise(resolve => setTimeout(resolve, delayMs));
            continue;
          }
          throw httpError;
        }

        const raw = await response.json() as {
          choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }>;
          usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown; cache_read_input_tokens?: unknown;
            cached_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } };
        };
        const choice = raw.choices?.[0];
        const message = choice?.message as { content?: unknown; reasoning_content?: unknown } | undefined;
        const text = message?.content;
        const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
        const isTruncated = finishReason?.toLowerCase() === "length" ||
          finishReason?.toLowerCase() === "max_tokens" ||
          (Boolean(message?.reasoning_content) && (typeof text !== "string" || !text.trim()));

        const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
        const usage = raw.usage ? { inputTokens: number(raw.usage.prompt_tokens),
          outputTokens: number(raw.usage.completion_tokens), totalTokens: number(raw.usage.total_tokens),
          // Input tokens served from the provider's prompt cache (field name differs between API styles).
          cachedInputTokens: number(raw.usage.cache_read_input_tokens) ?? number(raw.usage.prompt_tokens_details?.cached_tokens) ??
            number(raw.usage.cached_tokens) } : null;

        if (isTruncated) {
          return {
            text: typeof text === "string" ? text : "",
            finishReason: "length",
            usage,
            rawResponse: raw,
          };
        }

        if (typeof text !== "string" || !text.trim()) {
          const summary = JSON.stringify(raw).slice(0, 500);
          throw new Error(`DigitalOcean inference returned no text. Finish reason: ${finishReason}. Details: ${summary}`);
        }
        if (text.length > 10_000_000) throw new Error("DigitalOcean inference output exceeds 10 MB");
        return { text, finishReason, usage, rawResponse: raw };
      } catch (err: unknown) {
        lastError = err;
        if (input.signal?.aborted) throw err;
        const isTimeout = err instanceof Error && err.name === "TimeoutError";
        const isNetworkOrTransient =
          err instanceof TypeError ||
          (err instanceof Error && (
            (isTimeout && input.retryOnTimeout !== false) ||
            err.message.includes("fetch failed") ||
            err.message.includes("ECONNRESET") ||
            err.message.includes("ETIMEDOUT") ||
            err.message.includes("undici")
          ));

        if (isNetworkOrTransient && attempt < maxRetries) {
          const delayMs = Math.min(attempt * 4000, 30000);
          const detail = (err as { cause?: { message?: string } })?.cause?.message ?? (err instanceof Error ? err.message : String(err));
          process.stdout.write(`      ⚠ DigitalOcean request transient error (${detail}); retrying in ${(delayMs / 1000).toFixed(1)}s (attempt ${attempt}/${maxRetries})...\n`);
          await new Promise(resolve => setTimeout(resolve, delayMs));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  /** Embeds a batch; retries rate limits and transient failures, and throws rather than returning gaps. */
  async embed(input: { model: string; texts: string[]; dimensions?: number; signal?: AbortSignal;
    timeoutMs?: number }): Promise<DoEmbedResult> {
    if (!this.apiKey?.trim()) throw new Error("DO_MODEL_ACCESS_KEY is required for DigitalOcean inference");
    if (!input.model.trim()) throw new Error("DigitalOcean embedding model ID is required");
    if (!input.texts.length) return { vectors: [], usage: null };
    const maxRetries = process.env.DO_INFERENCE_MAX_RETRIES ? Number(process.env.DO_INFERENCE_MAX_RETRIES) : 6;
    const body = JSON.stringify({ model: input.model, input: input.texts,
      ...(input.dimensions ? { dimensions: input.dimensions } : {}) });
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const deadline = AbortSignal.timeout(input.timeoutMs ?? 120_000);
        const response = await this.fetcher(DO_EMBEDDINGS_URL, { method: "POST",
          headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" }, body,
          signal: input.signal ? AbortSignal.any([input.signal, deadline]) : deadline });
        if (!response.ok) {
          if ([429, 500, 502, 503, 504, 529].includes(response.status) && attempt < maxRetries) {
            const retryAfter = Number(response.headers.get("retry-after"));
            await new Promise(resolve => setTimeout(resolve, retryAfter > 0
              ? Math.min(retryAfter * 1000, 60_000) : Math.min(attempt * 2000, 30_000)));
            continue;
          }
          throw new Error(`DigitalOcean embeddings failed with HTTP ${response.status}`);
        }
        const raw = await response.json() as { data?: Array<{ index?: number; embedding?: unknown }>;
          usage?: { prompt_tokens?: unknown } };
        const vectors: number[][] = new Array(input.texts.length);
        for (const [position, item] of (raw.data ?? []).entries()) {
          const index = typeof item.index === "number" ? item.index : position;
          if (Array.isArray(item.embedding) && index >= 0 && index < vectors.length) vectors[index] = item.embedding as number[];
        }
        if (vectors.some(vector => !vector) || vectors.length !== input.texts.length || (raw.data ?? []).length !== input.texts.length) {
          throw new Error("DigitalOcean embeddings returned an incomplete batch");
        }
        const tokens = raw.usage?.prompt_tokens;
        return { vectors, usage: { inputTokens: typeof tokens === "number" ? tokens : null } };
      } catch (err: unknown) {
        lastError = err;
        if (input.signal?.aborted) throw err;
        const transient = err instanceof TypeError || (err instanceof Error && (err.name === "TimeoutError" ||
          /fetch failed|ECONNRESET|ETIMEDOUT|undici/.test(err.message)));
        if (transient && attempt < maxRetries) {
          await new Promise(resolve => setTimeout(resolve, Math.min(attempt * 2000, 30_000)));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  async chatStream(input: DoChatRequest, onDelta: (delta: string) => void): Promise<DoChatResult> {
    if (!this.apiKey?.trim()) throw new Error("DO_MODEL_ACCESS_KEY is required for DigitalOcean inference");
    const defaultTimeout = process.env.DO_INFERENCE_TIMEOUT_MS ? Number(process.env.DO_INFERENCE_TIMEOUT_MS) : 600_000;
    const deadline = AbortSignal.timeout(input.timeoutMs ?? defaultTimeout);
    const response = await this.fetcher(DO_CHAT_URL, { method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: input.model, stream: true,
        messages: [
          ...(input.systemInstruction.trim() ? [{ role: "system", content: input.systemInstruction }] : []),
          { role: "user", content: input.prompt },
        ],
        ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
        ...(input.maxCompletionTokens === undefined ? {} : { max_completion_tokens: input.maxCompletionTokens }),
        ...(input.reasoningEffort === undefined ? {} : { reasoning_effort: input.reasoningEffort }),
      }),
      signal: input.signal ? AbortSignal.any([input.signal, deadline]) : deadline });
    if (!response.ok) throw new Error(`DigitalOcean inference failed with HTTP ${response.status}`);
    if (!response.body) throw new Error("DigitalOcean inference returned no stream");
    let buffer = "", text = "", finishReason: string | null = null;
    let usage: DoChatResult["usage"] = null;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const consume = (line: string) => {
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") return;
      const event = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: unknown };
        finish_reason?: unknown }>; usage?: { prompt_tokens?: number; completion_tokens?: number;
        total_tokens?: number } };
      const choice = event.choices?.[0];
      const delta = choice?.delta?.content;
      if (typeof delta === "string" && delta) {
        text += delta;
        if (text.length > 10_000_000) throw new Error("DigitalOcean inference output exceeds 10 MB");
        onDelta(delta);
      }
      if (typeof choice?.finish_reason === "string") finishReason = choice.finish_reason;
      if (event.usage) usage = { inputTokens: event.usage.prompt_tokens ?? null,
        outputTokens: event.usage.completion_tokens ?? null,
        totalTokens: event.usage.total_tokens ?? null };
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let split: number;
        while ((split = buffer.indexOf("\n")) >= 0) {
          consume(buffer.slice(0, split).trimEnd());
          buffer = buffer.slice(split + 1);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) consume(buffer.trim());
    } finally { reader.releaseLock(); }
    if (!text.trim()) throw new Error("DigitalOcean inference returned no streamed text");
    return { text, finishReason, usage, rawResponse: { streamed: true } };
  }
}

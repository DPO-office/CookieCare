import { ModelRouterLanguageModel } from "@mastra/core/llm";
import { DigitalOceanHttpError } from "../../../../llm/provider/digitalocean-client.js";
import { MODEL_PRICES } from "./index.js";

/** Exact v2 language-model surface implemented by Mastra's ModelRouterLanguageModel (compatible with MastraModelConfig). */
export type FallbackLanguageModel = Pick<
  ModelRouterLanguageModel,
  | "specificationVersion"
  | "provider"
  | "modelId"
  | "defaultObjectGenerationMode"
  | "supportsStructuredOutputs"
  | "supportsImageUrls"
  | "supportedUrls"
  | "doGenerate"
  | "doStream"
>;

export type AnalysisModelRole = "lead" | "specialist" | "skill" | "assessor" | "fast" | "writer";

/** Verified, cost-bounded fallback order for flagship reasoning/tool-calling models on DigitalOcean. */
export const DEFAULT_REASONING_FALLBACKS = [
  "glm-5.3",
  "deepseek-v4-pro-0813",
  "glm-5.3-flash",
  "deepseek-v4.1-flash",
] as const;

/** Verified fallback order for fast/low-cost roles (profiler, compactor, compliance specialist). */
export const DEFAULT_FAST_FALLBACKS = [
  "glm-5.3-flash",
  "deepseek-v4.1-flash",
  "deepseek-v4-pro-0813",
] as const;

const ROLE_ENV: Record<AnalysisModelRole, string> = {
  lead: "ANALYSIS_LEAD_FALLBACKS",
  specialist: "ANALYSIS_SPECIALIST_FALLBACKS",
  skill: "ANALYSIS_SKILL_FALLBACKS",
  assessor: "ANALYSIS_ASSESSOR_FALLBACKS",
  fast: "ANALYSIS_FAST_FALLBACKS",
  writer: "ANALYSIS_WRITER_FALLBACKS",
};

const FAST_ROLES = new Set<AnalysisModelRole>(["specialist", "fast"]);

function parseList(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True unless ANALYSIS_MODEL_FALLBACK is explicitly turned off. */
export function isModelFallbackEnabled(): boolean {
  const raw = (process.env.ANALYSIS_MODEL_FALLBACK ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

/**
 * Resolves the ordered, deduplicated list of models to try for a role (primary first).
 * Supports per-role env (`ANALYSIS_LEAD_FALLBACKS`), tier env (`ANALYSIS_FALLBACK_MODELS` /
 * `ANALYSIS_FAST_FALLBACK_MODELS`), or explicit overrides.
 */
export function resolveFallbackChain(
  primaryModel: string,
  role: AnalysisModelRole = "lead",
  explicitFallbacks?: string[],
): string[] {
  const primary = primaryModel.trim();
  if (!primary) return [];
  if (!isModelFallbackEnabled() && !explicitFallbacks) return [primary];

  const isFast = FAST_ROLES.has(role);
  const envRole = parseList(process.env[ROLE_ENV[role]]);
  const envTier = parseList(
    isFast ? process.env.ANALYSIS_FAST_FALLBACK_MODELS : process.env.ANALYSIS_FALLBACK_MODELS,
  );
  const tail = explicitFallbacks
    ?? (envRole.length ? envRole : envTier.length ? envTier : [...(isFast ? DEFAULT_FAST_FALLBACKS : DEFAULT_REASONING_FALLBACKS)]);

  const out: string[] = [];
  for (const id of [primary, ...tail]) {
    const clean = id.trim();
    if (clean && !out.includes(clean) && (clean === primary || affordableFallback(primary, clean))) out.push(clean);
  }
  return out;
}

/** What a call of typical shape costs on a model: 10 input tokens per output token (the analysis module's usual mix). */
const blendedPrice = (p: { input: number; output: number }) => p.input * 10 + p.output;

/**
 * A fallback may cost the same or less than the model it replaces, never more (live 2026-12-03: falling back to a
 * model 2.5–10x the price turned one message into $5). A model with no known price is not used as a fallback.
 * ANALYSIS_ALLOW_PRICIER_FALLBACK=true lifts the rule.
 */
export function affordableFallback(primary: string, candidate: string): boolean {
  if (/^(1|true|yes)$/i.test(process.env.ANALYSIS_ALLOW_PRICIER_FALLBACK ?? "")) return true;
  const base = MODEL_PRICES[primary], next = MODEL_PRICES[candidate];
  if (!next) return false;
  return !base || blendedPrice(next) <= blendedPrice(base) * 1.05;
}

export interface FallbackDecision {
  shouldFallback: boolean;
  cooldownMs: number;
  reason: string;
}

const MIN_DAILY_COOLDOWN_MS = 90_000;
const MAX_DAILY_COOLDOWN_MS = 10 * 60_000;
const MIN_MINUTE_COOLDOWN_MS = 15_000;
const MAX_MINUTE_COOLDOWN_MS = 90_000;
const FORBIDDEN_COOLDOWN_MS = 30 * 60_000;
const OVERLOAD_COOLDOWN_MS = 60_000;

function readHeader(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") return null;
  if ("get" in headers && typeof (headers as { get?: unknown }).get === "function") {
    return (headers as Headers).get(name);
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === target && v != null) return String(v);
  }
  return null;
}

function unwrapError(error: unknown): {
  status: number | null;
  body: string;
  headers: unknown;
  isDailyLimit: boolean;
  retryAfterSec: number | null;
  resetAtMs: number | null;
  isAbort: boolean;
} {
  let status: number | null = null;
  let body = "";
  let headers: unknown = null;
  let isDailyLimit = false;
  let retryAfterSec: number | null = null;
  let resetAtMs: number | null = null;
  let isAbort = false;

  const visited = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || visited.has(cur)) continue;
    visited.add(cur);

    if (cur instanceof DigitalOceanHttpError) {
      status ??= cur.status;
      body ||= cur.body || cur.message;
      isDailyLimit = isDailyLimit || cur.isDailyLimit;
      retryAfterSec ??= cur.retryAfterSec;
      resetAtMs ??= cur.resetAtMs;
      continue;
    }

    if (cur instanceof Error) {
      if (cur.name === "AbortError") isAbort = true;
      if (!body) body = cur.message;
      const rec = cur as unknown as Record<string, unknown>;
      const sc = rec.statusCode ?? rec.status;
      if (status === null && typeof sc === "number") status = sc;
      if (!headers && rec.responseHeaders) headers = rec.responseHeaders;
      if (typeof rec.responseBody === "string" && rec.responseBody) body = `${body} ${rec.responseBody}`;
      if (rec.lastError) queue.push(rec.lastError);
      if (rec.cause) queue.push(rec.cause);
      if (Array.isArray(rec.errors)) queue.push(...rec.errors);
    } else if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      const sc = rec.statusCode ?? rec.status;
      if (status === null && typeof sc === "number") status = sc;
      if (!headers && rec.responseHeaders) headers = rec.responseHeaders;
      if (typeof rec.responseBody === "string") body = `${body} ${rec.responseBody}`;
      if (typeof rec.message === "string" && !body) body = rec.message;
      if (rec.lastError) queue.push(rec.lastError);
      if (rec.cause) queue.push(rec.cause);
    } else if (typeof cur === "string" && !body) {
      body = cur;
    }
  }

  if (status === null) {
    const m = /\b(?:HTTP|status(?:\s*code)?)\s*[:=]?\s*(429|403|500|502|503|504|529)\b/i.exec(body);
    if (m) status = Number(m[1]);
    else if (/rate[_\s-]?limit|too many requests|tokens_per_day/i.test(body)) status = 429;
  }

  if (headers) {
    const remDaily = readHeader(headers, "x-ratelimit-remaining-tokens-per-day");
    if (remDaily === "0") isDailyLimit = true;
    if (retryAfterSec === null) {
      const ra = Number(readHeader(headers, "retry-after"));
      if (Number.isFinite(ra) && ra > 0) retryAfterSec = ra;
    }
    if (resetAtMs === null) {
      const rd = Number(readHeader(headers, "x-ratelimit-reset-tokens-per-day"));
      if (Number.isFinite(rd) && rd > 0) resetAtMs = rd > 1e12 ? rd : rd * 1000;
    }
  }

  if (/tokens_per_day|daily.*limit|quota.*exceeded/i.test(body)) isDailyLimit = true;

  return { status, body, headers, isDailyLimit, retryAfterSec, resetAtMs, isAbort };
}

/**
 * Classifies an LLM error to decide whether we should transparently fail over to the next model in the chain
 * and how long the failed model should cool down before being retried as primary.
 */
export function classifyFallbackError(error: unknown, now = Date.now()): FallbackDecision {
  const info = unwrapError(error);
  if (info.isAbort) return { shouldFallback: false, cooldownMs: 0, reason: "aborted" };

  if (info.status === 429) {
    if (info.isDailyLimit) {
      const fromReset = info.resetAtMs && info.resetAtMs > now ? info.resetAtMs - now : 0;
      const fromRetry = info.retryAfterSec ? info.retryAfterSec * 1000 : 0;
      const cooldownMs = Math.min(
        MAX_DAILY_COOLDOWN_MS,
        Math.max(MIN_DAILY_COOLDOWN_MS, fromReset || fromRetry || 5 * 60_000),
      );
      return { shouldFallback: true, cooldownMs, reason: "HTTP 429 tokens_per_day" };
    }
    const rawMs = info.retryAfterSec ? info.retryAfterSec * 1000 : 30_000;
    const cooldownMs = Math.min(MAX_MINUTE_COOLDOWN_MS, Math.max(MIN_MINUTE_COOLDOWN_MS, rawMs));
    return { shouldFallback: true, cooldownMs, reason: "HTTP 429 rate limit" };
  }

  if (info.status === 403 && /not available|subscription|tier|forbidden|model/i.test(info.body)) {
    return { shouldFallback: true, cooldownMs: FORBIDDEN_COOLDOWN_MS, reason: "HTTP 403 model unavailable" };
  }

  if (info.status !== null && [500, 502, 503, 504, 529].includes(info.status)) {
    return { shouldFallback: true, cooldownMs: OVERLOAD_COOLDOWN_MS, reason: `HTTP ${info.status} provider error` };
  }

  return { shouldFallback: false, cooldownMs: 0, reason: info.status ? `HTTP ${info.status}` : "non-retryable" };
}

interface CooldownEntry {
  until: number;
  reason: string;
}

/**
 * Shared in-memory cooldown table across all Mastra agents and direct assessor/fast calls.
 * When `glm-5.3` hits its daily limit in one agent, every other role immediately skips it until cooldown expires.
 */
export class ModelCooldownRegistry {
  private readonly entries = new Map<string, CooldownEntry>();

  markUnavailable(modelId: string, cooldownMs: number, reason: string, now = Date.now()): void {
    if (cooldownMs <= 0) return;
    const until = now + cooldownMs;
    const existing = this.entries.get(modelId);
    if (!existing || until > existing.until) {
      this.entries.set(modelId, { until, reason });
    }
  }

  isCoolingDown(modelId: string, now = Date.now()): boolean {
    const entry = this.entries.get(modelId);
    if (!entry) return false;
    if (entry.until <= now) {
      this.entries.delete(modelId);
      return false;
    }
    return true;
  }

  cooldownUntil(modelId: string, now = Date.now()): number | null {
    return this.isCoolingDown(modelId, now) ? this.entries.get(modelId)!.until : null;
  }

  /** Healthy models first (in configured order), then cooled-down models sorted by soonest expiry as last resort. */
  orderCandidates(chain: string[], now = Date.now()): string[] {
    const healthy: string[] = [];
    const cooling: { id: string; until: number }[] = [];
    for (const id of chain) {
      const until = this.cooldownUntil(id, now);
      if (until === null) healthy.push(id);
      else cooling.push({ id, until });
    }
    cooling.sort((a, b) => a.until - b.until);
    return [...healthy, ...cooling.map((c) => c.id)];
  }

  snapshot(now = Date.now()): Record<string, { untilIso: string; remainingSec: number; reason: string }> {
    const out: Record<string, { untilIso: string; remainingSec: number; reason: string }> = {};
    for (const [id, entry] of this.entries) {
      if (entry.until <= now) {
        this.entries.delete(id);
        continue;
      }
      out[id] = {
        untilIso: new Date(entry.until).toISOString(),
        remainingSec: Math.ceil((entry.until - now) / 1000),
        reason: entry.reason,
      };
    }
    return out;
  }

  clear(): void {
    this.entries.clear();
  }
}

export const modelCooldowns = new ModelCooldownRegistry();

type CallOptions = Parameters<FallbackLanguageModel["doGenerate"]>[0];

function sanitizeOptionsForModel(
  options: CallOptions,
  modelId: string,
  supportsReasoning: (id: string) => boolean,
): CallOptions {
  const po = options.providerOptions as Record<string, Record<string, unknown>> | undefined;
  if (!po?.digitalocean || !("reasoningEffort" in po.digitalocean) || supportsReasoning(modelId)) {
    return options;
  }
  const { reasoningEffort: _, ...restDo } = po.digitalocean;
  const nextPo: Record<string, Record<string, unknown>> = { ...po };
  if (Object.keys(restDo).length) nextPo.digitalocean = restDo;
  else delete nextPo.digitalocean;
  return { ...options, providerOptions: nextPo as CallOptions["providerOptions"] };
}

export interface FallbackModelOptions {
  role?: AnalysisModelRole;
  url: string;
  apiKey?: string;
  cooldowns?: ModelCooldownRegistry;
  supportsReasoning: (modelId: string) => boolean;
  /** Optional model builder for deterministic tests (defaults to Mastra's ModelRouterLanguageModel). */
  buildModel?: (modelId: string) => FallbackLanguageModel;
  onFallback?: (event: { role: AnalysisModelRole; from: string; to: string; reason: string; cooldownSec: number }) => void;
}

/**
 * Mastra LanguageModelV2 wrapper that transparently fails over across an ordered list of DigitalOcean models
 * on 429 / 403 / 5xx errors and shares cooldown state across agents and direct assessor calls.
 */
export function createFallbackLanguageModel(
  chain: string[],
  opts: FallbackModelOptions,
): FallbackLanguageModel {
  if (!chain.length) throw new Error("createFallbackLanguageModel requires at least one model id");
  const primaryId = chain[0]!;
  const role = opts.role ?? "lead";
  const registry = opts.cooldowns ?? modelCooldowns;
  const cache = new Map<string, FallbackLanguageModel>();

  const modelFor = (id: string): FallbackLanguageModel => {
    let m = cache.get(id);
    if (!m) {
      m = opts.buildModel
        ? opts.buildModel(id)
        : new ModelRouterLanguageModel({
            providerId: "digitalocean",
            modelId: id,
            url: opts.url,
            apiKey: opts.apiKey ?? process.env.DO_MODEL_ACCESS_KEY,
          });
      cache.set(id, m);
    }
    return m;
  };

  async function runWithFallback<T>(
    method: "doGenerate" | "doStream",
    options: CallOptions,
  ): Promise<T> {
    const ordered = registry.orderCandidates(chain);
    let lastError: unknown;
    for (let i = 0; i < ordered.length; i++) {
      const candidateId = ordered[i]!;
      const hasNext = i < ordered.length - 1;
      const callOpts = sanitizeOptionsForModel(options, candidateId, opts.supportsReasoning);
      try {
        const candidate = modelFor(candidateId);
        return (await candidate[method](callOpts)) as T;
      } catch (error) {
        lastError = error;
        const decision = classifyFallbackError(error);
        if (decision.shouldFallback) {
          registry.markUnavailable(candidateId, decision.cooldownMs, decision.reason);
          if (hasNext) {
            const nextId = ordered[i + 1]!;
            const cooldownSec = Math.round(decision.cooldownMs / 1000);
            console.warn(
              `[analysis:model] ${role} model "${candidateId}" failed (${decision.reason}; cooling ${cooldownSec}s) -> falling back to "${nextId}"`,
            );
            opts.onFallback?.({ role, from: candidateId, to: nextId, reason: decision.reason, cooldownSec });
            continue;
          }
        }
        throw error;
      }
    }
    throw lastError;
  }

  return {
    specificationVersion: "v2",
    provider: "digitalocean",
    modelId: primaryId,
    defaultObjectGenerationMode: "json",
    supportsStructuredOutputs: true,
    supportsImageUrls: true,
    supportedUrls: Promise.resolve({}),
    doGenerate: (options: CallOptions) => runWithFallback("doGenerate", options),
    doStream: (options: CallOptions) => runWithFallback("doStream", options),
  };
}

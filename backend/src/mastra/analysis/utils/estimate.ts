import { ANALYSIS_MODELS, priceFor } from "../agents/model/index.js";
import type { ComplianceRunState } from "../context.js";

/**
 * What a check will cost BEFORE it runs, so a large one can be shown to the user and confirmed instead of being cut off
 * by a budget halfway (live 2026-12-03: one message started 49 calls with no warning). Rough by design: it decides
 * whether to ask, while the runaway ceiling still caps what is actually spent.
 */
export interface Estimate { modelCalls: number; usd: number; minutes: number; batches: number }

const OUTPUT_TOKENS_PER_CALL = 2_500;
/** Share of a batch prompt expected to be served from the provider's cache after the first batch (measured: 57%). */
const CACHED_SHARE = 0.5;
/** Cached input is billed at this share of the normal price (assumption until the provider's rate is confirmed). */
const CACHED_PRICE_RATIO = Number(process.env.ANALYSIS_CACHED_PRICE_RATIO ?? 0.5);
/** Share of results that go to the second check (gaps and doubtful readings). */
const VERIFY_SHARE = 0.4;
const SECONDS_PER_ROUND = 30;
const PARALLEL = 4;

export function estimateBatches(state: ComplianceRunState, batches: { ruleIds: string[]; docIds: string[] }[]): Estimate {
  if (!batches.length) return { modelCalls: 0, usd: 0, minutes: 0, batches: 0 };
  const docTokens = (docId: string) => {
    const doc = state.documents.find(d => d.id === docId);
    if (!doc) return 10_000;
    const chars = doc.readingMode === "full" ? doc.text.length : Number(process.env.ANALYSIS_PACK_CHARACTERS ?? 60_000);
    return Math.ceil(chars / 4);
  };
  const price = priceFor(ANALYSIS_MODELS.assessor);
  let calls = 0, usd = 0;
  for (const b of batches) for (const docId of b.docIds) {
    const input = docTokens(docId) + 1_500 * b.ruleIds.length;
    const perCall = (input * (1 - CACHED_SHARE) + input * CACHED_SHARE * CACHED_PRICE_RATIO) * price.input / 1e6 + OUTPUT_TOKENS_PER_CALL * price.output / 1e6;
    const verify = VERIFY_SHARE;
    calls += 1 + verify;
    usd += perCall * (1 + verify);
  }
  const rounds = Math.ceil(calls / PARALLEL);
  return { modelCalls: Math.round(calls), usd: Math.round(usd * 100) / 100, minutes: Math.max(1, Math.round(rounds * SECONDS_PER_ROUND / 60)), batches: batches.length };
}

/** Ask before running when the estimate is above this (ANALYSIS_CONFIRM_ABOVE_USD, default $0.75). */
export const confirmAboveUsd = () => Number(process.env.ANALYSIS_CONFIRM_ABOVE_USD ?? 0.75);

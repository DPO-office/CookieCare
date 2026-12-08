import { z } from "zod";
import { hashRevision } from "../schemas/common.js";
import type { LlmStructureClient } from "./outline-structure.js";
import type { StructureProviderInput, StructureProviderUsage } from "./structure-provider.js";

/** Previous answers up to this size are shown on a re-ask; about 6k tokens. */
const MAX_REPAIR_ECHO = 24_000;

export const emptyUsage =(): StructureProviderUsage => ({ inputTokens: null, outputTokens: null, totalTokens: null });
export function addUsage(total: StructureProviderUsage, usage: StructureProviderUsage | null) {
  for (const key of ["inputTokens", "outputTokens", "totalTokens"] as const)
    if (usage?.[key] != null) total[key] = (total[key] ?? 0) + usage[key]!;
}

interface Attempt {
  number: number;
  status: "started" | "received" | "incomplete" | "error";
  finishReason?: string | null;
  hasAnswer?: boolean;
  usage?: StructureProviderUsage | null;
  error?: string;
}
export interface StepResult<T> {
  value: T;
  issues: string[];
  usage: StructureProviderUsage;
  calls: number;
}
interface Journal<T> {
  attempts: Attempt[];
  best?: { value: T; issues: string[] };
  repair?: string;
  done?: boolean;
}

/** Write the attempt before sending it. A process interrupted in flight consumes an attempt on resume. */
export async function requestStructure<T>(input: StructureProviderInput, client: LlmStructureClient,
  step: string, address: string[], schema: z.ZodType<T>, systemInstruction: string, prompt: string,
  check: (value: T) => string[], repairRounds: number, fallback: T): Promise<StepResult<T>> {
  const responseSchema = z.toJSONSchema(schema);
  const hash = hashRevision({ configuration: input.configuration.configurationHash, text: input.textHash,
    step, address, prompt, systemInstruction, responseSchema, recoveryVersion: 1 });
  const store = input.checkpoints;
  const saved = await store?.load(step, hash) as StepResult<T> | null;
  if (saved) return saved;
  // The production artifact store is immutable. An intent and its outcome each get a distinct key.
  let journal: Journal<T> = { attempts: [] };
  for (let number = 1; store; number++) {
    const key = step + "_attempt_" + number;
    const previous = (await store.load(key + "_result", hash) ?? await store.load(key + "_started", hash)) as Journal<T> | null;
    if (!previous) break;
    journal = previous;
  }
  const persist = (phase: "started" | "result") => store?.save(step + "_attempt_" + journal.attempts.length + "_" + phase,
    hash, { ...journal, step, address, model: input.configuration.model });
  const incomplete = () => journal.attempts.filter(a => a.status === "incomplete" || a.status === "started").length;
  // Transport errors propagate (e.g. an unpaid account). Only completed and uncertain in-flight calls use the recovery budget.
  while (!journal.done && journal.attempts.filter(a => a.status !== "error").length <= repairRounds && incomplete() < 2) {
    if (incomplete() && journal.best) break;
    const focused = incomplete() > 0;
    const request = focused ? prompt + "\nReturn only compact, complete JSON. Use the shortest exact quotes allowed." :
      prompt + (journal.repair ?? "");
    const attempt: Attempt = { number: journal.attempts.length + 1, status: "started" };
    journal.attempts.push(attempt);
    await persist("started");
    let completion;
    try {
      completion = await client.generate({ model: input.configuration.model, systemInstruction, prompt: request,
        responseSchema, signal: input.signal });
    } catch (error) {
      attempt.status = "error";
      attempt.error = error instanceof Error ? error.message : String(error);
      await persist("result");
      throw error;
    }
    const raw = completion.rawResponse as { choices?: { finish_reason?: string; message?: { content?: string } }[] } | null;
    const choice = raw?.choices?.[0];
    attempt.finishReason = choice ? choice.finish_reason ?? null : completion.finishReason ?? null;
    attempt.hasAnswer = choice ? Boolean(choice.message?.content?.trim()) : completion.output != null;
    attempt.usage = completion.usage;
    if (completion.finishReason === "length" || completion.output == null) {
      attempt.status = "incomplete";
    } else {
      attempt.status = "received";
      const parsed = schema.safeParse(completion.output);
      const issues = parsed.success ? check(parsed.data) : ["invalid_response: " + z.prettifyError(parsed.error)];
      if (parsed.success && (!journal.best || issues.length <= journal.best.issues.length))
        journal.best = { value: parsed.data, issues };
      journal.done = !issues.length || focused;
      // The model corrects what it can see. Long answers are left out rather than cut mid-JSON.
      const previous = parsed.success ? JSON.stringify(parsed.data) : null;
      journal.repair = (previous && previous.length <= MAX_REPAIR_ECHO ? "\nYour previous answer:\n" + previous : "") +
        "\nYour previous answer has these problems:\n" + issues.join("\n").slice(0, 4000) +
        "\nReturn the complete corrected answer.";
    }
    await persist("result");
  }
  const usage = emptyUsage();
  for (const attempt of journal.attempts) addUsage(usage, attempt.usage ?? null);
  const result = { ...(journal.best ?? { value: fallback, issues: ["incomplete_structure: " + step] }),
    usage, calls: journal.attempts.length };
  await store?.save(step, hash, result);
  return result;
}

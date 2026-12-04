import { z } from "zod";
import { COMPACTION_SYSTEM_PROMPT, SKILL_CHECKPOINT_PROMPT } from "../prompts/compaction.js";
import type { SkillPhase } from "../specialists/skill/run-skill.js";
import type { AnalysisStore, ConversationMessage, SessionMemory } from "../storage.js";
import { callForJson } from "./assess.js";
import type { ModelCall } from "./assess.js";
import { stubAssistantMessage } from "./history-window.js";
import { estimateMessagesTokens, estimateTokens } from "./tokens.js";

export const SessionMemoryStructuredSchema = z.strictObject({
  userSideAndPreferences: z.array(z.string()).describe(
    "Party or side represented, entity names, user-stated limits, and preferred language, tone, or output format"),
  userDecisionsAndClarifications: z.array(z.string()).describe(
    "Confirmed or narrowed scopes, excluded sections, user-provided facts, disputes, or overrides"),
  documentsAndArtifacts: z.array(z.string()).describe(
    "Document names and IDs, whether checked or reference, hypothetical copies, fetched links, and saved suggested changes"),
  completedWorkPointers: z.array(z.string()).describe(
    "Run IDs or skill names with short one-line outcome tallies only; never legal conclusions or clause quotes"),
  openItems: z.array(z.string()).describe(
    "Pending scope confirmations, unresolved user questions, or unfinished tasks"),
});

export type SessionMemoryStructured = z.infer<typeof SessionMemoryStructuredSchema>;

export const SkillCheckpointSchema = z.strictObject({
  summary: z.string().describe("Concise current state and key outcomes so far"),
  completedPhases: z.array(z.string()).describe("Phases already completed or marked not done"),
  remainingWork: z.array(z.string()).describe("Next phases, pending checks, and required deliverables"),
  keyNotesAndIds: z.array(z.string()).describe("Document IDs, saved working note keys, run IDs, and key constraints"),
});

export const COMPACTION_DEFAULTS = {
  asyncTriggerTokens: 18_000,
  asyncTriggerMessages: 16,
  syncTriggerRatio: 0.45,
  keepTailMessages: 4,
  maxBatchTokens: 25_000,
} as const;

export type CompactionUsage = { inputTokens: number; outputTokens: number; cachedInputTokens?: number };

const sessionMemoryJsonSchema = z.toJSONSchema(SessionMemoryStructuredSchema) as Record<string, unknown>;
const skillCheckpointJsonSchema = z.toJSONSchema(SkillCheckpointSchema) as Record<string, unknown>;

const inFlightCompactions = new Map<string, Promise<CompactionOutcome>>();

/** Awaits any currently running background compactions (useful for graceful shutdown and deterministic tests). */
export async function drainPendingCompactions(): Promise<void> {
  await Promise.allSettled([...inFlightCompactions.values()]);
}

function selectCompactionBatch(candidates: ConversationMessage[], maxBatchTokens: number): ConversationMessage[] {
  const minCount = candidates.length >= 2 ? 2 : 1;
  const batch: ConversationMessage[] = [];
  let tokens = 0;
  for (const msg of candidates) {
    const body = msg.role === "assistant" && msg.text.length > 4_000 ? stubAssistantMessage(msg) : msg.text;
    const cost = estimateTokens(body) + 12;
    if (batch.length >= minCount && tokens + cost > maxBatchTokens) break;
    batch.push(msg);
    tokens += cost;
  }
  return batch;
}

function withAbortRace<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      v => { signal.removeEventListener("abort", onAbort); resolve(v); },
      e => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

export interface CompactionOutcome {
  compacted: boolean;
  throughSeq: number;
  memory: SessionMemory | null;
}

/** Renders a structured 5-section Session Brief cleanly into markdown. */
export function renderSessionMemory(s: SessionMemoryStructured): string {
  const sections: [string, string[]][] = [
    ["User side, role & preferences", s.userSideAndPreferences],
    ["User decisions & clarifications", s.userDecisionsAndClarifications],
    ["Documents & artifacts", s.documentsAndArtifacts],
    ["Completed checks & skills (pointers only)", s.completedWorkPointers],
    ["Open items & pending work", s.openItems],
  ];
  return sections
    .filter(([, items]) => items.length > 0)
    .map(([heading, items]) => `### ${heading}\n${items.map(item => `- ${item}`).join("\n")}`)
    .join("\n\n");
}

function formatTurnsForCompactor(messages: ConversationMessage[]): string {
  return messages.map((m, idx) => {
    const label = m.role === "user" ? "User" : "Assistant";
    const body = m.role === "assistant"
      ? (m.text.length > 4_000 ? stubAssistantMessage(m) : m.text)
      : (m.text.length > 8_000 ? `${m.text.slice(0, 6_000)}\n[...trimmed for compaction]` : m.text);
    const seqTag = typeof m.seq === "number" ? ` (#${m.seq})` : ` (#idx-${idx + 1})`;
    return `[${label}${seqTag}]:\n${body}`;
  }).join("\n\n");
}

/**
 * Incrementally folds older conversation turns (everything before the most recent `keepTail` messages)
 * into `analysis_session_memory`, merging into any previous brief so Turn-1 constraints never vanish.
 * Deduplicated per `sessionId` and fails gracefully so compaction never breaks a user request.
 */
export function compactSessionIfNeeded(deps: {
  store: AnalysisStore;
  call: ModelCall;
  sessionId: string;
  force?: boolean;
  triggerTokens?: number;
  triggerMessages?: number;
  keepTail?: number;
  maxBatchTokens?: number;
  abortSignal?: AbortSignal;
  onUsage?: (usage: CompactionUsage) => void;
}): Promise<CompactionOutcome> {
  const existingJob = inFlightCompactions.get(deps.sessionId);
  if (existingJob && !deps.force) return existingJob;

  const job = (async (): Promise<CompactionOutcome> => {
    if (existingJob) await existingJob.catch(() => {});
    const existing = await deps.store.getSessionMemory(deps.sessionId);
    if (deps.abortSignal?.aborted) return { compacted: false, throughSeq: existing?.compactedThroughSeq ?? 0, memory: existing };
    const all = await deps.store.listMessages(deps.sessionId, 500);
    const throughSeq = existing?.compactedThroughSeq ?? 0;
    const uncompacted = all.filter(m => typeof m.seq !== "number" || m.seq > throughSeq);
    const keepTail = Math.max(2, deps.keepTail ?? COMPACTION_DEFAULTS.keepTailMessages);
    const candidateCount = Math.max(0, uncompacted.length - keepTail);
    const rawCandidates = uncompacted.slice(0, candidateCount);
    const toCompact = selectCompactionBatch(rawCandidates, deps.maxBatchTokens ?? COMPACTION_DEFAULTS.maxBatchTokens);
    if (!toCompact.length) return { compacted: false, throughSeq, memory: existing };

    const triggerTokens = deps.triggerTokens ?? COMPACTION_DEFAULTS.asyncTriggerTokens;
    const triggerMessages = deps.triggerMessages ?? COMPACTION_DEFAULTS.asyncTriggerMessages;
    const uncompactedTokens = estimateMessagesTokens(
      uncompacted.map(m => ({ role: m.role, content: m.role === "assistant" ? stubAssistantMessage(m) : m.text })),
    );
    if (!deps.force && uncompactedTokens < triggerTokens && uncompacted.length < triggerMessages) {
      return { compacted: false, throughSeq, memory: existing };
    }

    const prompt = [
      "## Existing session brief",
      existing?.summary?.trim() || "(none yet — first compaction)",
      "## Newly aged conversation turns",
      formatTurnsForCompactor(toCompact),
    ].join("\n\n");

    try {
      const { output, usage } = await withAbortRace(
        callForJson(
          deps.call,
          { system: COMPACTION_SYSTEM_PROMPT, prompt, schema: sessionMemoryJsonSchema },
          SessionMemoryStructuredSchema,
        ),
        deps.abortSignal,
      );
      deps.onUsage?.({
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        ...(usage.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
      });
      if (deps.abortSignal?.aborted) return { compacted: false, throughSeq, memory: existing };
      const summary = renderSessionMemory(output);
      if (!summary.trim()) return { compacted: false, throughSeq, memory: existing };
      const last = toCompact.at(-1)!;
      const nextSeq = typeof last.seq === "number" ? last.seq : throughSeq + toCompact.length;
      const saved: SessionMemory = {
        sessionId: deps.sessionId,
        compactedThroughSeq: nextSeq,
        summary,
        structured: output as Record<string, unknown>,
        updatedAt: new Date().toISOString(),
      };
      await deps.store.saveSessionMemory(saved);
      const latest = await deps.store.getSessionMemory(deps.sessionId);
      return { compacted: true, throughSeq: latest?.compactedThroughSeq ?? nextSeq, memory: latest ?? saved };
    } catch (error) {
      if (!deps.abortSignal?.aborted) console.warn("[analysis] session compaction failed:", error);
      return { compacted: false, throughSeq, memory: existing };
    }
  })().finally(() => {
    if (inFlightCompactions.get(deps.sessionId) === job) inFlightCompactions.delete(deps.sessionId);
  });

  inFlightCompactions.set(deps.sessionId, job);
  return job;
}

function truncateValue(value: unknown, max = 800): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return raw.length <= max ? raw : `${raw.slice(0, max)}… (+${raw.length - max} chars)`;
}

function formatSkillSteps(steps: unknown[]): string {
  return steps.map((step, idx) => {
    const s = step as { text?: string; toolResults?: Array<{ toolName?: string; args?: unknown; input?: unknown; result?: unknown; output?: unknown; payload?: any }> };
    const results = (s.toolResults ?? []).map(item => {
      const p = item?.payload ?? item;
      const name = String(p?.toolName ?? "tool");
      return `  - ${name}(${truncateValue(p?.args ?? p?.input ?? {}, 300)}) => ${truncateValue(p?.result ?? p?.output ?? {}, 800)}`;
    }).join("\n");
    return [
      `--- Step ${idx + 1} ---`,
      s.text ? `Text: ${truncateValue(s.text, 800)}` : null,
      results || null,
    ].filter(Boolean).join("\n");
  }).join("\n\n");
}

function deterministicSkillFallback(input: {
  skillName: string;
  previousCheckpoint: string | null;
  phases: SkillPhase[];
  noteKeys: string[];
  runIds: string[];
}): string {
  const done = input.phases.filter(p => p.status !== "started").map(p => `${p.name} (${p.status}${p.note ? `: ${p.note}` : ""})`);
  return [
    input.previousCheckpoint ? `### Previous checkpoint\n${input.previousCheckpoint}` : null,
    `### State for "${input.skillName}"`,
    `- Recorded phases: ${done.join("; ") || "none yet"}`,
    `- Saved working note keys (use read_note): ${input.noteKeys.join(", ") || "none"}`,
    `- Recorded check run IDs: ${input.runIds.join(", ") || "none"}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * Merges `[previousCheckpoint + truncated current round steps + phases + noteKeys + runIds]` into a compact
 * continuation brief when a long Skill Runner round crosses the 80% checkpoint watermark.
 */
export async function summarizeSkillCheckpoint(call: ModelCall, input: {
  skillName: string;
  task: string;
  previousCheckpoint: string | null;
  steps: unknown[];
  phases: SkillPhase[];
  noteKeys: string[];
  runIds: string[];
  abortSignal?: AbortSignal;
  onUsage?: (usage: CompactionUsage) => void;
}): Promise<string> {
  const prompt = [
    `## Skill & task\nSkill: ${input.skillName}\nTask: ${input.task.slice(0, 1_500)}`,
    `## Previous checkpoint\n${input.previousCheckpoint?.trim() || "(none — first checkpoint)"}`,
    `## Recorded phases\n${input.phases.map(p => `- ${p.name}: ${p.status}${p.note ? ` (${p.note})` : ""}`).join("\n") || "(none)"}`,
    `## Saved note keys & run IDs\nNotes: ${input.noteKeys.join(", ") || "none"}\nRuns: ${input.runIds.join(", ") || "none"}`,
    `## Current round steps (${input.steps.length})\n${formatSkillSteps(input.steps) || "(no steps recorded)"}`,
  ].join("\n\n");

  try {
    const { output, usage } = await withAbortRace(
      callForJson(
        call,
        { system: SKILL_CHECKPOINT_PROMPT, prompt, schema: skillCheckpointJsonSchema },
        SkillCheckpointSchema,
      ),
      input.abortSignal,
    );
    input.onUsage?.({
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      ...(usage.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
    });
    return [
      `### Summary\n${output.summary}`,
      output.completedPhases.length ? `### Completed phases (do not repeat)\n${output.completedPhases.map(x => `- ${x}`).join("\n")}` : null,
      output.remainingWork.length ? `### Remaining work\n${output.remainingWork.map(x => `- ${x}`).join("\n")}` : null,
      output.keyNotesAndIds.length ? `### Keys, IDs & constraints\n${output.keyNotesAndIds.map(x => `- ${x}`).join("\n")}` : null,
    ].filter(Boolean).join("\n\n");
  } catch (error) {
    if (!input.abortSignal?.aborted) console.warn("[analysis] skill checkpoint summarization failed, using deterministic fallback:", error);
    return deterministicSkillFallback(input);
  }
}

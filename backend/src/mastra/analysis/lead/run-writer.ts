import type { MastraModelConfig } from "@mastra/core/llm";
import { createWriterAgent } from "../agents/writer-agent.js";
import type { PresentationSkill } from "../skills/presentation/index.js";
import type { FactsPacket } from "../utils/facts-packet.js";
import { expandMarkers, MarkerStream } from "../utils/markers.js";
import type { AnswerProblem } from "../utils/validate-answer.js";
import { presentationProblems } from "../utils/validate-answer.js";
import { createStepGuard } from "../utils/step-guard.js";

export interface WriterDeps {
  model: MastraModelConfig;
  skills: PresentationSkill[];
  /** Pieces of the answer as they are written, with facts already filled in (live typing in the app). */
  onToken?: (delta: string) => void;
  onAgentStep?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; agent?: string; tools?: string[] }) => void;
  abortSignal?: AbortSignal;
}

export interface WriterResult {
  text: string;
  problems: AnswerProblem[];
  revisions: number;
  skills: string[];
  /** What the check found in each draft that was sent back (for evaluation and logs). */
  sentBack: AnswerProblem[][];
  /** Why the writer's last call ended (finished, step limit, stalled…). */
  stopReason: string;
}

/** Times the writer may be sent back to fix what the truth check found. */
const MAX_REVISIONS = 1;

/** Text of a finished step, whichever shape the model layer reports. */
type Step = { text?: string; usage?: { inputTokens?: number; outputTokens?: number }; toolCalls?: unknown[] };

/**
 * Writes the answer from the facts packet. The first draft streams; the truth check runs on the finished text (with
 * facts filled in); one revision, quietly, if it finds something; what is still wrong is returned for the caller to
 * disclose. Layout is never checked: only facts, references and internal ids.
 */
export async function runWriter(deps: WriterDeps, packet: FactsPacket, check: (text: string) => Promise<AnswerProblem[]>): Promise<WriterResult> {
  const loaded: string[] = [];
  const agent = createWriterAgent(deps.model, deps.skills, loaded);
  const request = { role: "user" as const, content: `${packet.text}\n\nWrite the answer now.` };
  let lastText = "";
  const options = {
    maxSteps: 4,
    // Writing is not a reasoning task: at the default effort the model spent ~30k hidden tokens on one answer (G3,
    // 2026-12-01, $0.15). Low effort plus a hard cap keeps an answer to cents; the facts come from the packet anyway.
    providerOptions: { digitalocean: { reasoningEffort: process.env.ANALYSIS_WRITER_REASONING ?? "low" } },
    modelSettings: { maxOutputTokens: 12_000 },
    ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
    onStepFinish: (step: Step) => {
      stepsThisCall++;
      if (step.text?.trim()) lastText = step.text;
      deps.onAgentStep?.({ inputTokens: step.usage?.inputTokens ?? 0, outputTokens: step.usage?.outputTokens ?? 0, cachedInputTokens: (step.usage as { cachedInputTokens?: number } | undefined)?.cachedInputTokens ?? 0, agent: "writer", tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
    },
  };

  // Step guard: at most two skill loads, then tools off, so the writer never spends its last step on a tool.
  let guard = createStepGuard({ maxSteps: 4 });
  let stepsThisCall = 0;
  const guarded = () => {
    stepsThisCall = 0;
    guard = createStepGuard({ maxSteps: options.maxSteps,
      decide: view => view.step >= 2 || loaded.length >= 2 ? { activeTools: [], message: "Write the answer now from the facts given." } : null });
    return { ...options, prepareStep: guard.prepareStep };
  };

  let raw: string;
  if (deps.onToken) {
    const live = new MarkerStream(packet.facts);
    const out = await agent.stream([request], guarded() as never);
    for await (const delta of out.textStream) { const piece = live.push(delta); if (piece) deps.onToken(piece); }
    const rest = live.flush();
    if (rest) deps.onToken(rest);
    raw = lastText || await out.text;
  } else {
    const out = await agent.generate([request], guarded() as never);
    raw = lastText || out.text;
  }

  const review = async (draft: string) => {
    const { text, unknown } = expandMarkers(draft, packet.facts);
    return { text, problems: [...presentationProblems(text, unknown), ...await check(text)] };
  };
  let result = await review(raw);
  let revisions = 0;
  const sentBack: AnswerProblem[][] = [];
  while (result.problems.length && revisions < MAX_REVISIONS) {
    revisions++;
    sentBack.push(result.problems);
    lastText = "";
    const feedback = { role: "user" as const, content: "Before this answer is shown, the system checked it against the facts and " +
      `found:\n${result.problems.map(p => `- ${p.detail}`).join("\n")}\nFix only these points and give the whole answer again, ` +
      "in full and in the same language. Keep everything else as it was." };
    const messages = raw.trim() ? [request, { role: "assistant" as const, content: raw }, feedback] : [request, feedback];
    const out = await agent.generate(messages, guarded() as never);
    const revised = lastText || out.text;
    // An empty or broken revision never replaces a draft that had content.
    if (!revised.trim() && raw.trim()) break;
    const next = await review(revised);
    if (!raw.trim() || next.problems.length <= result.problems.length) { raw = revised; result = next; }
  }
  return { text: result.text, problems: result.problems, revisions, skills: [...new Set(loaded)], sentBack,
    stopReason: guard.stopReason({ steps: stepsThisCall, aborted: !!deps.abortSignal?.aborted }) };
}

import type { MastraModelConfig } from "@mastra/core/llm";
import { ANALYSIS_MODELS, doReasoningOptions } from "../agents/model/index.js";
import { createWriterAgent } from "../agents/writer-agent.js";
import type { PresentationSkill } from "../skills/presentation/index.js";
import type { FactsPacket } from "../utils/facts-packet.js";
import { expandMarkers, MarkerStream, usedQuoteCitations } from "../utils/markers.js";
import type { EvidenceCitation } from "../schemas/trace.js";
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
  /** The writer may send work back to the lead once per answer (request_more_work); off for the second writing. */
  allowSendBack?: boolean;
}

export interface WriterResult {
  text: string;
  citations?: EvidenceCitation[];
  problems: AnswerProblem[];
  revisions: number;
  skills: string[];
  /** What the check found in each draft that was sent back (for evaluation and logs). */
  sentBack: AnswerProblem[][];
  /** Why the writer's last call ended (finished, step limit, stalled…). */
  stopReason: string;
  /** Set when the writer found a part of the request with no facts and sent it back to the lead (no text then). */
  sendBack?: { what: string; why: string };
}

/** Times the writer may be sent back to fix what the truth check found. */
const MAX_REVISIONS = 1;

/** Text of a finished step, whichever shape the model layer reports. */
type Step = { text?: string; usage?: { inputTokens?: number; outputTokens?: number }; toolCalls?: unknown[] };

/**
 * Writes the answer from the facts packet. The first draft streams; the truth check runs on the finished text (with
 * facts filled in) alongside checks supplied by the caller, such as an explicit format requirement.
 * One revision is available. Any remaining problems are returned for the caller to disclose.
 */
export async function runWriter(deps: WriterDeps, packet: FactsPacket, check: (text: string) => Promise<AnswerProblem[]>): Promise<WriterResult> {
  const loaded: string[] = [];
  const sendBack = { request: null as { what: string; why: string } | null };
  const agent = createWriterAgent(deps.model, deps.skills, loaded, deps.allowSendBack ? sendBack : undefined);
  const request = { role: "user" as const, content: `${packet.text}\n\nWrite the answer now.` };
  const hasCustomSkill = deps.skills.some(s => s.custom);
  const maxSkillLoads = hasCustomSkill ? 4 : 2;
  const maxSteps = hasCustomSkill ? 6 : 4;
  let lastText = "";
  const options = {
    maxSteps,
    // Writing is not a reasoning task: on GLM-5.3, low effort avoids burning hidden thinking tokens;
    // on Claude models (such as anthropic-claude-sonnet-5.5), reasoningEffort is omitted automatically.
    ...doReasoningOptions(deps.model, ANALYSIS_MODELS.writerReasoning),
    modelSettings: { maxOutputTokens: 12_000 },
    ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
    onStepFinish: (step: Step) => {
      stepsThisCall++;
      if (step.text?.trim()) lastText = step.text;
      deps.onAgentStep?.({ inputTokens: step.usage?.inputTokens ?? 0, outputTokens: step.usage?.outputTokens ?? 0, cachedInputTokens: (step.usage as { cachedInputTokens?: number } | undefined)?.cachedInputTokens ?? 0, agent: "writer", tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
    },
  };

  // Step guard: cap skill loads (2 normally, up to 4 when a multi-file custom skill is active), then tools off,
  // so the writer never spends its last step on a tool.
  let guard = createStepGuard({ maxSteps });
  let stepsThisCall = 0;
  const guarded = () => {
    stepsThisCall = 0;
    guard = createStepGuard({ maxSteps: options.maxSteps,
      decide: view => view.step >= maxSkillLoads || loaded.length >= maxSkillLoads ? { activeTools: [], message: "Write the answer now from the facts given." } : null });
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
  if (sendBack.request) return { text: "", problems: [], revisions: 0, skills: [...new Set(loaded)], sentBack: [], sendBack: sendBack.request,
    stopReason: "sent back to the analyst" };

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
  return { text: result.text, citations: usedQuoteCitations(raw, packet.facts), problems: result.problems, revisions, skills: [...new Set(loaded)], sentBack,
    stopReason: guard.stopReason({ steps: stepsThisCall, aborted: !!deps.abortSignal?.aborted }) };
}

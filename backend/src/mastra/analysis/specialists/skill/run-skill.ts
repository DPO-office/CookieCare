import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { createSkill } from "@mastra/core/skills";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { makeTraceStep } from "../../schemas/trace.js";
import type { TraceStep } from "../../schemas/trace.js";
import type { SkillVersion } from "../../skills/user/types.js";
import { SKILL_PACKAGE_LIMITS } from "../../skills/user/types.js";
import { createDocumentTools } from "../../tools/document-tools.js";
import { createKnowledgeTools } from "../../tools/kb-tools.js";
import type { LeadContext } from "../../tools/lead-tools.js";
import { createLeadTools } from "../../tools/lead-tools.js";
import { createSessionTools } from "../../tools/session-tools.js";
import { createRedlineTools } from "../../tools/redline-tools.js";
import { createStepGuard } from "../../utils/step-guard.js";
import type { ComplianceDeps } from "../compliance/run-compliance-check.js";
import { skillRunnerPrompt } from "./runner-prompt.js";
import { outcomeLabels, rulebookDocument } from "../../skills/user/rulebook.js";

/** A skill as a run uses it: the approved version and every skill in its pinned chain. */
export interface LoadedSkill { root: SkillVersion; used: SkillVersion[] }

export interface SkillPhase { skill: string; name: string; status: "started" | "done" | "not_done"; note: string | null }

/** Shared by every skill in one chain: one budget, one set of notes, one progress record. */
export interface SkillRunState {
  stepsLeft: number;
  inputTokensLeft: number;
  phases: SkillPhase[];
  notes: Map<string, string>;
  /** Skills that actually ran, in order (the root first). */
  ran: { skillId: string; version: number; name: string; depth: number }[];
}

export interface SkillRunDeps {
  ctx: LeadContext;
  model: MastraModelConfig;
  compliance: Omit<ComplianceDeps, "store" | "catalog">;
  loaded: LoadedSkill;
  onTrace?: (step: TraceStep) => void;
  onAgentStep?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; agent?: string; tools?: string[] }) => void;
  abortSignal?: AbortSignal;
}

export interface SkillRunResult { text: string; stopReason: string }

const MAX_NOTES = 30;
const MAX_NOTE_CHARS = 50_000;
/** Defaults for one whole chain; env overrides for live tuning. */
export function newSkillRunState(): SkillRunState {
  return { stepsLeft: Number(process.env.ANALYSIS_SKILL_MAX_STEPS ?? 40), inputTokensLeft: Number(process.env.ANALYSIS_SKILL_INPUT_TOKENS ?? 1_500_000),
    phases: [], notes: new Map(), ran: [] };
}

/** The texts a skill_rule criterion may quote: every instruction and reference file of every skill in the chain. */
export function skillTexts(loaded: LoadedSkill) {
  return [loaded.root, ...loaded.used].map(v => ({ name: v.name, texts: v.files.filter(f => f.role !== "unsupported").map(f => f.content) }));
}

/** Mastra's skill object for one version: the instructions, and its reference files for skill_read. */
function toMastraSkill(version: SkillVersion) {
  const references = Object.fromEntries(version.files.filter(f => f.role === "reference")
    .map(f => [f.path.replace(/^references\//, ""), f.content]));
  return createSkill({ name: version.name, description: version.description, instructions: version.instructions, references });
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "step";

/**
 * Runs one skill of the chain (depth 1 = the skill the user picked). The runner follows the skill's phases with the
 * shared document, knowledge, session and compliance tools, plus progress, notes and use_skill for the skills it
 * declared. Judgements go through run_compliance_check, so they are verified and recorded like any other check.
 */
export async function runSkill(deps: SkillRunDeps, skill: SkillVersion, task: string, state: SkillRunState, depth = 1): Promise<SkillRunResult> {
  const { ctx } = deps;
  state.ran.push({ skillId: skill.skillId, version: skill.version, name: skill.name, depth });
  const pinned = skill.uses.map(u => deps.loaded.used.find(v => v.skillId === u.skillId && v.version === u.version))
    .filter((v): v is SkillVersion => !!v);
  const traceKey = `skill-${slug(skill.name)}-${depth}`;
  // The skill's own rules, read and checked when it was approved, join the session as a playbook (rules already read).
  let rulebook = ctx.documents.find(d => d.id === rulebookDocument(skill, ctx.sessionId, 0)?.id) ?? null;
  if (!rulebook && skill.rulebook) {
    rulebook = rulebookDocument(skill, ctx.sessionId, Math.max(0, ...ctx.documents.map(d => d.order)) + 1);
    if (rulebook) { await ctx.store.saveDocument(rulebook); ctx.documents.push(rulebook); }
  }
  deps.onTrace?.(makeTraceStep(traceKey, `Following the skill "${skill.name}"`, "running", { stage: "skill" }));

  const phase = createTool({
    id: "phase",
    description: "Report progress through the skill: a phase or major step started, done, or not done (with the reason).",
    inputSchema: z.object({ name: z.string().min(1).max(120), status: z.enum(["started", "done", "not_done"]),
      note: z.string().max(500).optional().describe("For not_done: why. For done: one line on the outcome.") }),
    execute: async ({ name, status, note }) => {
      state.phases.push({ skill: skill.name, name, status, note: note ?? null });
      deps.onTrace?.(makeTraceStep(`${traceKey}-${slug(name)}`, name, status === "started" ? "running" : status === "done" ? "done" : "warn",
        { stage: "skill", ...(note ? { detail: note.slice(0, 200) } : {}) }));
      return { recorded: true };
    },
  });
  const saveNote = createTool({
    id: "save_note",
    description: "Keep working material the skill asks for (a scratchpad, an audit table, a draft) under a short key. Never shown to the user.",
    inputSchema: z.object({ key: z.string().min(1).max(80), text: z.string().max(MAX_NOTE_CHARS) }),
    execute: async ({ key, text }) => {
      if (!state.notes.has(key) && state.notes.size >= MAX_NOTES) return { error: `At most ${MAX_NOTES} notes; overwrite an existing key.` };
      state.notes.set(key, text);
      return { saved: key, characters: text.length };
    },
  });
  const readNote = createTool({
    id: "read_note",
    description: "Read back a working note saved earlier in this piece of work.",
    inputSchema: z.object({ key: z.string().min(1).max(80) }),
    execute: async ({ key }) => state.notes.has(key) ? { key, text: state.notes.get(key) } : { error: `No note "${key}". Saved: ${[...state.notes.keys()].join(", ") || "none"}` },
  });
  const useSkill = createTool({
    id: "use_skill",
    description: "Run one of the skills this skill uses, for one part of the work. Returns its hand-over notes; its checks are recorded like yours.",
    inputSchema: z.object({ name: z.string().min(1), task: z.string().min(1).max(4_000).describe("What that skill should do, with the specifics it needs") }),
    execute: async ({ name, task: subTask }) => {
      const target = pinned.find(v => v.name === name);
      if (!target) return { error: `"${name}" is not one of the skills this skill uses. Available: ${pinned.map(v => v.name).join(", ") || "none"}` };
      if (depth + 1 > SKILL_PACKAGE_LIMITS.maxChainDepth) return { error: "Skills cannot be nested this deep." };
      if (state.stepsLeft <= 2) return { error: "The budget for this piece of work is used up." };
      const result = await runSkill(deps, target, subTask, state, depth + 1);
      return { skill: name, notes: result.text, stoppedBecause: result.stopReason };
    },
  });

  const shared = createLeadTools(ctx, { ...deps.compliance, skills: skillTexts(deps.loaded) });
  const tools = {
    ...createDocumentTools(ctx), ...createKnowledgeTools(ctx, { compact: true }), ...createSessionTools(ctx),
    run_compliance_check: shared.run_compliance_check, continue_compliance_check: shared.continue_compliance_check,
    ...createRedlineTools(ctx),
    phase, save_note: saveNote, read_note: readNote, ...(pinned.length ? { use_skill: useSkill } : {}),
  };
  // Mastra adds skill, skill_search and skill_read for the skill; the instructions are already in the prompt, so only
  // skill_read (reference files on demand) is offered.
  const offered = [...Object.keys(tools), "skill_read"];
  const agent = new Agent({ id: `skill-runner-${depth}`, name: "Skill runner", instructions: skillRunnerPrompt(skill, pinned, depth, { rulebook: rulebook ? { id: rulebook.id, name: rulebook.name, rules: skill.rulebook?.positions ?? 0 } : null,
      outcomes: outcomeLabels(skill) }),
    model: deps.model, tools, skills: [toMastraSkill(skill)] } as ConstructorParameters<typeof Agent>[0]);

  const maxSteps = Math.max(1, state.stepsLeft);
  const guard = createStepGuard({
    maxSteps,
    stateKey: () => `${state.phases.length}|${state.notes.size}|${ctx.runsTouched.length}`,
    decide: () => state.stepsLeft <= 0 || state.inputTokensLeft <= 0
      ? { stop: "the budget for this piece of work was used up" }
      : { activeTools: offered },
  });
  let steps = 0;
  try {
    const result = await agent.generate([{ role: "user", content: `${task}\n\nFollow the skill "${skill.name}" for this.` }], {
      maxSteps,
      prepareStep: guard.prepareStep as never,
      providerOptions: { digitalocean: { reasoningEffort: process.env.ANALYSIS_SKILL_REASONING ?? "low" } },
      ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
      onStepFinish: (step: any) => {
        steps++;
        state.stepsLeft--;
        state.inputTokensLeft -= step.usage?.inputTokens ?? 0;
        deps.onAgentStep?.({ inputTokens: step.usage?.inputTokens ?? 0, outputTokens: step.usage?.outputTokens ?? 0,
          cachedInputTokens: step.usage?.cachedInputTokens ?? 0, agent: "skill",
          tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
      },
    } as never);
    const stopReason = guard.stopReason({ steps });
    deps.onTrace?.(makeTraceStep(traceKey, `Followed the skill "${skill.name}"`, guard.stopped() ? "warn" : "done",
      { stage: "skill", ...(guard.stopped() ? { detail: `Stopped: ${guard.stopped()}` } : {}) }));
    return { text: (result as { text?: string }).text ?? "", stopReason };
  } catch (error) {
    const aborted = deps.abortSignal?.aborted ?? false;
    deps.onTrace?.(makeTraceStep(traceKey, `Could not finish the skill "${skill.name}"`, "warn", { stage: "skill" }));
    if (aborted) return { text: "", stopReason: guard.stopReason({ steps, aborted: true }) };
    throw error;
  }
}

/** What a turn keeps about the skill it ran (for the writer's "Not done" list, the answer record and the result). */
export interface SkillTurn { loaded: LoadedSkill; state: SkillRunState; stopReason: string | null; ran: boolean }

/**
 * The lead agent's tool for a skill the user picked. Only the picked skill can run (no silent auto-selection), once per
 * message; its checks land in this turn's results like any other check.
 */
export function createRunSkillTool(deps: SkillRunDeps, turn: SkillTurn) {
  return createTool({
    id: "run_skill",
    description: `Do the work the user asked for by following the skill they picked ("${deps.loaded.root.name}"). A separate runner follows ` +
      "the skill step by step, with verified checks. Returns its hand-over notes, the steps done and the steps not done.",
    inputSchema: z.object({ task: z.string().min(1).max(4_000).describe("The user's request in their words, with any specifics (side, focus, documents)") }),
    execute: async ({ task }) => {
      if (turn.ran) return { error: "The skill already ran for this message; use its results." };
      turn.ran = true;
      try {
        const result = await runSkill(deps, deps.loaded.root, task, turn.state);
        turn.stopReason = result.stopReason;
        return { handOver: result.text, stoppedBecause: result.stopReason,
          stepsDone: turn.state.phases.filter(p => p.status === "done").map(p => p.name),
          stepsNotDone: turn.state.phases.filter(p => p.status === "not_done").map(p => `${p.name}: ${p.note ?? "not done"}`) };
      } catch (error) {
        turn.stopReason = "failed";
        return { error: `The skill could not run: ${String(error).slice(0, 300)}` };
      }
    },
  });
}

/** The steps of a skill run the reader must be told were not done. */
export function skillNotDone(turn: SkillTurn | undefined): string[] {
  if (!turn) return [];
  const out = turn.state.phases.filter(p => p.status === "not_done").map(p => `${p.name} (skill "${p.skill}"): ${p.note ?? "not done"}`);
  if (!turn.ran) out.push(`The skill "${turn.loaded.root.name}" the user picked was not run`);
  else if (turn.stopReason && turn.stopReason !== "finished") out.push(`The skill "${turn.loaded.root.name}" stopped before finishing: ${turn.stopReason}`);
  return out;
}

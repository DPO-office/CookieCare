import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { ANALYSIS_MODELS, doReasoningOptions } from "../../agents/model/index.js";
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
import { createCalcTools, createTrackedChangeTools } from "../../tools/calc-tools.js";
import { checkQuote } from "../../utils/quote.js";
import { sectionLabel } from "../../utils/render.js";
import { createStepGuard } from "../../utils/step-guard.js";
import type { ModelCall } from "../../utils/assess.js";
import { summarizeSkillCheckpoint } from "../../utils/compaction.js";
import { effectiveInputTokens, workingContextBudget } from "../../utils/tokens.js";
import type { ComplianceDeps } from "../compliance/run-compliance-check.js";
import { skillRunnerPrompt } from "../../prompts/skill-runner.js";
import { createPeriodicToolNudge, ensureNotAborted } from "../../orchestration/step-processor.js";
import { outcomeLabels, rulebookDocument } from "../../skills/user/rulebook.js";

/** A skill as a run uses it: the approved version and every skill in its pinned chain. */
export interface LoadedSkill { root: SkillVersion; used: SkillVersion[] }

export interface SkillPhase { skill: string; name: string; status: "started" | "done" | "not_done"; note: string | null }

/** One item a skill extracted (an obligation, a term, a matrix cell, an escalation), with its quote checked by code. */
export interface ExtractedItem {
  category: string;
  item: string;
  value: string;
  party: string | null;
  due: string | null;
  section: string | null;
  label: string | null;
  document: string | null;
  /** The document's exact words when the quote was found; null when none was given or it was not found. */
  quote: string | null;
  quoteChecked: boolean;
  skill: string;
}

/** Shared by every skill in one chain: one budget, one set of notes, one progress record. */
export interface SkillRunState {
  stepsLeft: number;
  inputTokensLeft: number;
  phases: SkillPhase[];
  notes: Map<string, string>;
  /** Skills that actually ran, in order (the root first). */
  ran: { skillId: string; version: number; name: string; depth: number }[];
  /** Items recorded with record_extraction, for the answer's tables and the download. */
  extractions?: ExtractedItem[];
}

export interface SkillRunDeps {
  ctx: LeadContext;
  model: MastraModelConfig;
  compliance: Omit<ComplianceDeps, "store" | "catalog">;
  loaded: LoadedSkill;
  /** Low-cost model call used for mid-run checkpoint summaries when context fills up. */
  compactor?: ModelCall;
  /** Working context budget in tokens for masking and checkpointing (defaults to model budget). */
  workingTokens?: number;
  onTrace?: (step: TraceStep) => void;
  onAgentStep?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; agent?: string; tools?: string[] }) => void;
  abortSignal?: AbortSignal;
}

export interface SkillRunResult { text: string; stopReason: string }

const MAX_NOTES = 30;
const MAX_NOTE_CHARS = 50_000;
const MAX_EXTRACTIONS = 600;
/** Extra budget per document beyond the first (a skill comparing or consolidating several documents reads each one). */
const STEPS_PER_EXTRA_DOCUMENT = 12;
const TOKENS_PER_EXTRA_DOCUMENT = 500_000;
const MAX_SCALED_STEPS = 120;
const MAX_SCALED_TOKENS = 4_000_000;

/** Defaults for one whole chain; env overrides for live tuning. Scales with the number of documents, within caps. */
export function newSkillRunState(documentCount = 1): SkillRunState {
  const baseSteps = Number(process.env.ANALYSIS_SKILL_MAX_STEPS ?? 40);
  const baseTokens = Number(process.env.ANALYSIS_SKILL_INPUT_TOKENS ?? 1_500_000);
  const extra = Math.max(0, Math.min(11, Math.floor(Number.isFinite(documentCount) ? documentCount : 1) - 1));
  return { stepsLeft: extra ? Math.max(baseSteps, Math.min(MAX_SCALED_STEPS, baseSteps + extra * STEPS_PER_EXTRA_DOCUMENT)) : baseSteps,
    inputTokensLeft: extra ? Math.max(baseTokens, Math.min(MAX_SCALED_TOKENS, baseTokens + extra * TOKENS_PER_EXTRA_DOCUMENT)) : baseTokens,
    phases: [], notes: new Map(), ran: [], extractions: [] };
}

/** Documents a skill works on: uploads and imports, not the system's own rule documents or what-if copies. */
export function workDocumentCount(documents: { id: string; derivedFrom?: unknown }[]): number {
  return documents.filter(d => !/^(?:skillrules-|standard-|standardgen-)/.test(d.id) && !d.derivedFrom).length;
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

  const recordExtraction = createTool({
    id: "record_extraction",
    description: "Record items you extract for the skill's tables, logs or JSON (an obligation, a deadline, a payment or SLA term, a party, " +
      "an amount, a matrix cell, a 'None specified' entry, or an escalation or warning that needs no change). They reach the answer and " +
      "the download exactly as recorded. Up to 40 items per call. For an item taken from a document give the quote (exact words): code " +
      "checks it. Put dates and figures from calculate, not your own arithmetic.",
    inputSchema: z.object({ items: z.array(z.object({
      docId: z.string().optional().describe("The document the item is from"),
      category: z.string().min(1).max(80).describe("The skill's heading for it, e.g. 'Financial Terms', 'Obligation Log', 'Escalation'"),
      item: z.string().min(1).max(300).describe("What it is, e.g. 'Net payment days', 'Deliver SOC 2 report'"),
      value: z.string().max(1_500).describe("The extracted value or description; 'None specified' when the document is silent"),
      party: z.string().max(120).optional().describe("Responsible party"),
      due: z.string().max(200).optional().describe("Due date or trigger"),
      section: z.string().max(80).optional().describe("Clause or section, e.g. '8.4' or 'Exhibit B'"),
      quote: z.string().max(1_500).optional().describe("Exact words from the document that support it"),
      label: z.string().max(60).optional().describe("The skill's own status, risk or cell label, e.g. 'High', 'ESCALATED_OMISSION', 'Yes'"),
    })).min(1).max(40) }),
    execute: async ({ items }) => {
      const list = (state.extractions ??= []);
      const notFound: string[] = [];
      let recorded = 0;
      for (const it of items) {
        if (list.length >= MAX_EXTRACTIONS) break;
        const candidates = it.docId ? ctx.documents.filter(d => d.id === it.docId) : ctx.documents.filter(d => !d.derivedFrom);
        let quote: string | null = null;
        let section = it.section?.trim() || null;
        let document = candidates.length === 1 ? candidates[0]!.name : null;
        if (it.quote?.trim()) {
          for (const doc of candidates) {
            let hit: ReturnType<typeof checkQuote> | null = null;
            try { hit = checkQuote(doc, { blockId: "", text: it.quote }); } catch { hit = null; }
            if (!hit || hit.status === "missing") continue;
            quote = hit.quote.text;
            document = doc.name;
            if (!section) {
              const block = doc.blocks.find(b => b.start <= hit!.quote.start && hit!.quote.start < b.end);
              const sec = block ? doc.sections.find(s => s.id === block.sectionId) : null;
              section = sec ? sectionLabel(sec) : null;
            }
            break;
          }
          if (!quote) notFound.push(`${it.item}: "${it.quote.slice(0, 60)}"`);
        }
        list.push({ category: it.category.trim(), item: it.item.trim(), value: it.value.trim() || "None specified",
          party: it.party?.trim() || null, due: it.due?.trim() || null, section, label: it.label?.trim() || null, document,
          quote, quoteChecked: !!quote, skill: skill.name });
        recorded++;
      }
      return { recorded, total: list.length,
        ...(recorded < items.length ? { note: `Only ${MAX_EXTRACTIONS} items can be kept; the rest were not recorded.` } : {}),
        ...(notFound.length ? { quotesNotFound: notFound.slice(0, 10),
          warning: "These quotes are not in the documents: the items were kept without a quote. Record them again with the exact words if needed." } : {}) };
    },
  });

  const shared = createLeadTools(ctx, { ...deps.compliance, skills: skillTexts(deps.loaded) });
  const tools = {
    ...createDocumentTools(ctx), ...createKnowledgeTools(ctx, { compact: true }), ...createSessionTools(ctx),
    run_compliance_check: shared.run_compliance_check, continue_compliance_check: shared.continue_compliance_check,
    ...createRedlineTools(ctx), ...createCalcTools(), ...createTrackedChangeTools(ctx),
    phase, save_note: saveNote, read_note: readNote, record_extraction: recordExtraction, ...(pinned.length ? { use_skill: useSkill } : {}),
  };
  // Mastra adds skill, skill_search and skill_read for the skill. The instructions are already in the prompt, so the
  // runner gets search (find the rule it needs in a long reference file) and read (those lines only), not activation.
  const offered = [...Object.keys(tools), "skill_search", "skill_read"];
  const agent = new Agent({ id: `skill-runner-${depth}`, name: "Skill runner", instructions: skillRunnerPrompt(skill, pinned, depth, { rulebook: rulebook ? { id: rulebook.id, name: rulebook.name, rules: skill.rulebook?.positions ?? 0 } : null,
      outcomes: outcomeLabels(skill) }),
    model: deps.model, tools, skills: [toMastraSkill(skill)] } as ConstructorParameters<typeof Agent>[0]);

  const MAX_CHECKPOINT_ROUNDS = 3;
  const workingTokens = deps.workingTokens ?? workingContextBudget(deps.model);
  const sessionDocs = ctx.documents.filter(d => !/^(?:skillrules-|standard-|standardgen-)/.test(d.id));
  const selectedPbId = ctx.settings?.playbookDocId ?? null;
  const docContext = sessionDocs.length
    ? `\n\nDocuments uploaded in this session:\n${sessionDocs.map(d => {
        const isPb = d.id === selectedPbId || Boolean(d.profile?.isPlaybook);
        const type = d.profile?.documentType ? `type: ${d.profile.documentType}` : "type: unprofiled";
        const role = isPb ? "COMPANY PLAYBOOK (use as playbookDocId / rule source, NOT as the agreement under review)" : "agreement/document under review";
        const tracked = d.trackedChanges?.length ? `; ${d.trackedChanges.length} tracked change(s)/comment(s) by the other side: list_tracked_changes` : "";
        const link = d.sourceUrl ? `; link for clickable references: ${d.sourceUrl}` : "";
        return `- ${d.id}: ${d.name} (${type}; role: ${role}${tracked}${link})`;
      }).join("\n")}`
    : "";
  let promptContent = `${task}${docContext}\n\nFollow the skill "${skill.name}" for this.`;
  let previousCheckpoint: string | null = null;
  let lastText = "";

  try {
    let stopReason = "finished";
    let stoppedBy: string | null = null;

    for (let round = 0; round < MAX_CHECKPOINT_ROUNDS; round++) {
      ensureNotAborted(deps.abortSignal);
      const maxSteps = Math.max(1, state.stepsLeft);
      const phaseNudge = createPeriodicToolNudge({
        toolName: "phase",
        interval: 6,
        maxSteps,
        message: "Keep progress recorded: call `phase` if you have moved to a new phase or completed one.",
      });
      const guard = createStepGuard({
        maxSteps,
        contextBudget: { workingTokens, maskAtRatio: 0.55, maskStepRatio: 0.15, checkpointAtRatio: 0.80, keepRecentToolSteps: 3 },
        stateKey: () => `${state.phases.length}|${state.notes.size}|${ctx.runsTouched.length}`,
        decide: view => {
          if (state.stepsLeft <= 0 || state.inputTokensLeft <= 0) {
            return { stop: "the budget for this piece of work was used up" };
          }
          const nudge = phaseNudge(view.step);
          return nudge ? { activeTools: offered, message: nudge } : { activeTools: offered };
        },
      });
      let roundSteps = 0;
      const recordedRoundSteps: unknown[] = [];

      const result = await agent.generate([{ role: "user", content: promptContent }], {
        maxSteps,
        prepareStep: guard.prepareStep as never,
        ...doReasoningOptions(deps.model, ANALYSIS_MODELS.skillReasoning),
        ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
        onStepFinish: (step: any) => {
          roundSteps++;
          recordedRoundSteps.push(step);
          state.stepsLeft--;
          state.inputTokensLeft -= effectiveInputTokens(step.usage);
          deps.onAgentStep?.({ inputTokens: step.usage?.inputTokens ?? 0, outputTokens: step.usage?.outputTokens ?? 0,
            cachedInputTokens: step.usage?.cachedInputTokens ?? 0, agent: "skill",
            tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
        },
      } as never);

      lastText = (result as { text?: string }).text ?? lastText;
      stoppedBy = guard.stopped();
      stopReason = guard.stopReason({ steps: roundSteps });

      const canResume = stoppedBy === "context_checkpoint" && round < MAX_CHECKPOINT_ROUNDS - 1 &&
        state.stepsLeft > 2 && state.inputTokensLeft > 0 && !deps.abortSignal?.aborted;
      if (!canResume) break;

      const nextCheckpoint = await summarizeSkillCheckpoint(deps.compactor ?? deps.compliance.assessor, {
        skillName: skill.name,
        task,
        previousCheckpoint,
        steps: recordedRoundSteps,
        phases: state.phases,
        noteKeys: [...state.notes.keys()],
        runIds: [...new Set(ctx.runsTouched)],
        ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
        onUsage: u => {
          state.inputTokensLeft -= effectiveInputTokens(u);
          deps.onAgentStep?.({ ...u, agent: "compactor" });
        },
      });
      deps.onTrace?.(makeTraceStep(`${traceKey}-checkpoint-${round + 1}`, "Compacted working context to continue skill", "done", { stage: "skill" }));
      if (previousCheckpoint && nextCheckpoint.trim() === previousCheckpoint.trim()) break;
      previousCheckpoint = nextCheckpoint;
      promptContent = `Continue following the skill "${skill.name}" for this task:\n${task}\n\n` +
        `## Progress checkpoint from earlier steps\n${previousCheckpoint}\n\n` +
        "Continue from where you left off. Do not repeat phases already marked done; use read_note for saved working notes.";
    }

    deps.onTrace?.(makeTraceStep(traceKey, `Followed the skill "${skill.name}"`, stoppedBy ? "warn" : "done",
      { stage: "skill", ...(stoppedBy ? { detail: `Stopped: ${stoppedBy}` } : {}) }));
    return { text: lastText, stopReason };
  } catch (error) {
    const aborted = deps.abortSignal?.aborted ?? false;
    deps.onTrace?.(makeTraceStep(traceKey, `Could not finish the skill "${skill.name}"`, "warn", { stage: "skill" }));
    if (aborted) return { text: "", stopReason: "aborted (budget or cancel)" };
    throw error;
  }
}

/** What a turn keeps about the skill it ran (for the writer's "Not done" list, the answer record and the result). */
export interface SkillTurn { loaded: LoadedSkill; state: SkillRunState; stopReason: string | null; ran: boolean; resumed?: boolean }

/** The checkpoint of a skill run: phases done and left, and what the lead can do next (built by code). */
function skillCheckpoint(turn: SkillTurn, handOver: string) {
  const finished = turn.stopReason === "finished";
  const started = turn.state.phases.filter(p => p.status === "started").map(p => p.name);
  const done = new Set(turn.state.phases.filter(p => p.status === "done").map(p => p.name));
  const open = [...new Set(started.filter(n => !done.has(n)))];
  const canResume = !finished && !turn.resumed && turn.stopReason !== "failed";
  return {
    status: finished ? "done" : turn.stopReason === "failed" ? "failed" : "partial",
    done: [...done], remaining: open, stoppedBecause: finished ? undefined : turn.stopReason ?? undefined,
    next: canResume ? ["continue", "accept_partial"] : ["accept_partial"],
    how: canResume ? { continue: "Call run_skill again once with task \"continue\": it resumes from where it stopped (notes, steps and " +
      "changes so far are kept).", accept_partial: "Hand over what was done; the answer lists the steps not done." }
      : { accept_partial: "Hand over what was done; the answer lists the steps not done." },
    handOverChars: handOver.length,
  };
}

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
      // A finished skill runs once per message. One that stopped early (budget, stall) can be resumed ONCE from its
      // checkpoint, with a fresh half budget and everything it did so far (notes, steps, changes) kept.
      let resumeTask: string | null = null;
      if (turn.ran) {
        if (turn.stopReason === "finished" || turn.stopReason === "failed" || turn.resumed)
          return { error: "The skill already ran for this message; use its results." };
        turn.resumed = true;
        turn.state.stepsLeft = Math.max(turn.state.stepsLeft, Math.ceil(newSkillRunState().stepsLeft / 2));
        turn.state.inputTokensLeft = Math.max(turn.state.inputTokensLeft, Math.ceil(newSkillRunState().inputTokensLeft / 2));
        const done = turn.state.phases.filter(p => p.status === "done").map(p => p.name);
        resumeTask = `Continue the skill from where it stopped. Already done: ${done.join(", ") || "nothing recorded"}. ` +
          `Your working notes are saved (read_note). Do the remaining phases only.${task && task !== "continue" ? ` ${task}` : ""}`;
      }
      turn.ran = true;
      try {
        const result = await runSkill(deps, deps.loaded.root, resumeTask ?? task, turn.state);
        turn.stopReason = result.stopReason;
        return { handOver: result.text, stoppedBecause: result.stopReason, checkpoint: skillCheckpoint(turn, result.text),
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

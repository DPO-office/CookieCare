import { complianceCheckpoint } from "../orchestration/checkpoint.js";
import type { Checkpoint } from "../orchestration/checkpoint.js";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SessionContext } from "../context.js";
import { BriefDocumentSchema, ComplianceCheckInputSchema } from "../schemas/brief.js";
import { VerdictSchema } from "../schemas/common.js";
import type { ComplianceResult, ComplianceDeps } from "../specialists/compliance/run-compliance-check.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";
import { buildDocument } from "../utils/build-document.js";

/** The lead agent's session: the shared context plus the message being answered, exactly as the user wrote it. */
export interface LeadContext extends SessionContext {
  userMessage: string;
  /** Compliance runs started or continued while answering this message. */
  runsTouched: string[];
  /** Same-turn run fingerprints ("docIds|side|role|hypothetical") → runId, preventing duplicate full re-runs. */
  /** Checkpoints received from specialists in this message, in order (the lead's turn status reads them). */
  checkpoints?: Checkpoint[];
  /** The parts of a multi-part request (track_tasks); what is not done reaches the writer as unfinished. */
  tasks?: TrackedTask[];
  /** The skill the user picked for this message, and what its run did. */
  skillTurn?: import("../specialists/skill/run-skill.js").SkillTurn;
  /** Documents whose suggested changes were added or withdrawn while answering this message. */
  redlinesTouched?: Set<string>;
}

export interface TrackedTask { id: string; deliverable: string; status: "open" | "done" | "blocked"; evidence: string | null; reason: string | null }

const MAX_RESULTS = 60;

/** Keeps the checkpoint of a summary for the lead's turn status, and returns the summary unchanged. */
function remember<T extends { checkpoint: Checkpoint }>(ctx: LeadContext, summary: T): T {
  (ctx.checkpoints ??= []).push(summary.checkpoint);
  return summary;
}

/** What the lead agent sees of a run: the recorded verdicts and verified quotes. The full record stays in the ledger. */
export function summarizeRun(result: ComplianceResult) {
  const { run, ledger } = result;
  const counts: Record<string, number> = {};
  ledger.forEach(e => { counts[e.verdict] = (counts[e.verdict] ?? 0) + 1; });
  const checkpoint = complianceCheckpoint(run, result.ledger);
  return {
    runId: run.id, status: run.status, checkpoint,
    ...(run.status === "awaiting_scope_confirmation" ? { next: checkpoint.how.ask_user } : {}),
    scope: run.scope.map(s => ({ regimeId: s.regimeId, rules: s.items.map(i => i.citationLabel),
      notFound: s.unmatched.map(u => `${u.citation}: ${u.reason}`), dropped: s.dropped.map(d => `${d.citationLabel}: ${d.reason}`), notes: s.notes })),
    counts,
    results: ledger.slice(0, MAX_RESULTS).map(e => {
      const seenQuotes = new Set<string>();
      const quotes: { docId: string; text: string }[] = [];
      for (const el of e.elements) for (const q of el.quotes) {
        const key = `${q.docId}:${q.start}:${q.end}`;
        if (seenQuotes.has(key) || quotes.length >= 4) continue;
        seenQuotes.add(key);
        quotes.push({ docId: q.docId, text: q.text.slice(0, 300) });
      }
      return { citation: e.citationLabel, document: e.documentIds[0], verdict: e.verdict,
        status: e.status, ...(e.position ? { position: e.position } : {}), why: e.reasoning.slice(0, 300),
        ...(quotes.length ? { quotes } : {}),
        ...(e.conflicts.length ? { conflicts: e.conflicts } : {}), ...(e.hypothetical ? { hypothetical: true } : {}) };
    }),
    ...(ledger.length > MAX_RESULTS ? { more: `${ledger.length - MAX_RESULTS} more results: use ledger_query.` } : {}),
    ...(run.notChecked.length ? { notChecked: run.notChecked.length } : {}),
    ...((run.linked ?? []).length ? { linked: run.linked!.map(l => `${l.url}: ${l.status}${l.reason ? ` (${l.reason})` : ""}`) } : {}),
    ...(run.openWork?.length ? { notDone: run.openWork } : {}),
    ...(run.stopReason && run.stopReason !== "finished" ? { stoppedBecause: run.stopReason } : {}),
    reminder: "These verdicts are final as recorded. Report them unchanged; explain them in the user's words." +
      (run.openWork?.length ? " Tell the user what was not done." : ""),
  };
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export function createLeadTools(ctx: LeadContext, compliance: Omit<ComplianceDeps, "store" | "catalog">) {
  const deps: ComplianceDeps = { ...compliance, store: ctx.store, catalog: ctx.catalog };

  const addTextDocument = createTool({
    id: "add_text_document",
    description: "Turn text the user pasted into their message (a clause, a section, a whole agreement) into a document, so it can be " +
      "read, quoted and checked like an upload. The text must be copied exactly from the user's message.",
    inputSchema: z.object({ name: z.string().min(1).max(80).describe("A short name, e.g. 'Pasted clause'"), text: z.string().min(1) }),
    execute: async ({ name, text }) => {
      // Only the user's own words can become a document: the agent cannot write the text it is about to check.
      if (!squash(ctx.userMessage).includes(squash(text)))
        return { error: "That text is not in the user's message. Copy the pasted text exactly, or ask the user to paste it." };
      const n = ctx.documents.filter(d => d.id.startsWith("pasted-")).length + 1;
      const doc = buildDocument({ id: `pasted-${n}`, sessionId: ctx.sessionId, name: name.slice(0, 80),
        order: Math.max(0, ...ctx.documents.map(d => d.order)) + 1, text: text.trim() });
      await ctx.store.saveDocument(doc);
      ctx.documents.push(doc);
      return { docId: doc.id, name: doc.name, blocks: doc.blocks.length };
    },
  });

  const runCheck = createTool({
    id: "run_compliance_check",
    description: "Check documents against laws from the knowledge base and/or a playbook. The ONLY way to give a verdict on whether " +
      "something complies or a requirement is met: a separate checker reads the documents, every quote is verified and every " +
      "result is recorded. The user's own words are attached automatically.",
    inputSchema: ComplianceCheckInputSchema,
    execute: async input => {
      const unknown = [...input.documents.map(d => d.docId), ...(input.criteria ?? []).flatMap(c => c.docId ? [c.docId] : []),
        ...(input.playbookDocId ? [input.playbookDocId] : [])].filter(id => !ctx.documents.some(x => x.id === id));
      if (unknown.length) return { error: `Unknown document(s): ${unknown.join(", ")}. Call documents_list.` };
      // A second check in the same message that names no law, playbook, criteria or provisions can only repeat the first
      // (live 2026-12-03: an empty second brief re-scoped and re-assessed the same 60 provisions). It is refused with the
      // existing check's checkpoint. A check naming something (another law, other provisions) runs; recorded results are
      // reused by code either way, so no rule is paid for twice.
      const empty = !input.regimes?.length && !input.playbookDocId && !input.criteria?.length && !input.scope?.include?.length &&
        !input.documents.some(d => d.role === "playbook");
      const earlier = ctx.runsTouched.at(-1);
      if (empty && earlier) {
        const run = await ctx.store.getRun(ctx.sessionId, earlier);
        if (run) return { error: "A check already ran for this message, and this request names nothing new (no law, playbook, criteria or provisions). " +
          "Do not start another check: decide from its checkpoint.", checkpoint: complianceCheckpoint(run, await ctx.store.listLedger(ctx.sessionId, { runId: run.id })) };
      }
      try {
        const result = await runComplianceCheck(deps, { actorId: ctx.actorId, sessionId: ctx.sessionId,
          brief: { ...input, verbatim: ctx.userMessage } });
        ctx.runsTouched.push(result.run.id);
        return remember(ctx, summarizeRun(result));
      } catch (error) {
        return { error: `The check could not run: ${String(error).slice(0, 300)}` };
      }
    },
  });

  const continueCheck = createTool({
    id: "continue_compliance_check",
    description: "Continue an earlier compliance check: confirm or edit its scope (add/remove/focus rules), add documents (to check or " +
      "read as references), or re-check recorded results with a pointer note (e.g. a clause the user pointed to or after uploading a missing file).",
    inputSchema: z.object({
      runId: z.string(),
      confirmScope: z.boolean().optional(),
      scopeChanges: z.strictObject({
        add: z.array(z.string()).optional().describe("Citations or topics to add to the scope"),
        remove: z.array(z.string()).optional().describe("Citations or topics to remove from the scope"),
        focus: z.array(z.string()).optional().describe("Citations or topics to check more closely"),
      }).optional().describe("Edits to the run's scope before or after confirmation"),
      addDocuments: z.array(BriefDocumentSchema).optional(),
      recheck: z.object({ verdicts: z.array(VerdictSchema).optional(), citations: z.array(z.string()).optional(),
        docIds: z.array(z.string()).optional() }).optional().describe("Which recorded results to check again; filters combine"),
      note: z.string().optional().describe("Short pointer for the re-check (e.g. which clause or evidence the user wants checked closely)"),
    }),
    execute: async ({ runId, confirmScope, scopeChanges, addDocuments, recheck, note }) => {
      try {
        const result = await runComplianceCheck(deps, { actorId: ctx.actorId, sessionId: ctx.sessionId, runId,
          userMessage: ctx.userMessage,
          ...(confirmScope ? { confirmScope } : {}), ...(scopeChanges ? { scopeChanges } : {}),
          ...(addDocuments ? { addDocuments } : {}), ...(recheck ? { recheck } : {}), ...(note ? { note } : {}) });
        ctx.runsTouched.push(result.run.id);
        return remember(ctx, summarizeRun(result));
      } catch (error) {
        return { error: `The check could not continue: ${String(error).slice(0, 300)}` };
      }
    },
  });

  const trackTasks = createTool({
    id: "track_tasks",
    description: "Only for a request with two or more parts (e.g. compare, check, then draft an email): list the parts first, then " +
      "mark each done (with evidence: the run id of a check, or what was verified) or blocked (with the reason). You cannot " +
      "finish while a part is still open.",
    inputSchema: z.object({ tasks: z.array(z.object({ id: z.string(), deliverable: z.string().optional(),
      status: z.enum(["open", "done", "blocked"]), evidence: z.string().optional(), reason: z.string().optional() })).min(1).max(10) }),
    execute: async ({ tasks }) => {
      ctx.tasks ??= [];
      const errors: string[] = [];
      for (const t of tasks) {
        const known = ctx.tasks.find(x => x.id === t.id);
        if (!known && !t.deliverable) { errors.push(`${t.id}: say what the deliverable is`); continue; }
        if (t.status === "done") {
          const cited = t.evidence?.match(/\brun-[0-9a-f]{8}\b/g) ?? [];
          if (!t.evidence?.trim()) { errors.push(`${t.id}: done needs evidence (a check's run id, or what was verified)`); continue; }
          const unknown = cited.filter(r => !ctx.runsTouched.includes(r));
          if (unknown.length) { errors.push(`${t.id}: ${unknown.join(", ")} was not run in this answer`); continue; }
        }
        if (t.status === "blocked" && !t.reason?.trim()) { errors.push(`${t.id}: blocked needs a reason`); continue; }
        const next: TrackedTask = { id: t.id, deliverable: t.deliverable ?? known!.deliverable, status: t.status,
          evidence: t.evidence ?? known?.evidence ?? null, reason: t.reason ?? known?.reason ?? null };
        if (known) Object.assign(known, next); else ctx.tasks.push(next);
      }
      return { tasks: ctx.tasks, ...(errors.length ? { errors } : {}), open: ctx.tasks.filter(t => t.status === "open").map(t => t.id) };
    },
  });

  return { add_text_document: addTextDocument, run_compliance_check: runCheck, continue_compliance_check: continueCheck, track_tasks: trackTasks };
}

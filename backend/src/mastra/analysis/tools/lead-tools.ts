import { complianceCheckpoint } from "../orchestration/checkpoint.js";
import type { Checkpoint } from "../orchestration/checkpoint.js";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SessionContext } from "../context.js";
import { BriefDocumentSchema, ComplianceCheckInputSchema } from "../schemas/brief.js";
import type { ComplianceCheckInput } from "../schemas/brief.js";
import type { SessionSettings } from "../storage.js";
import { VerdictSchema } from "../schemas/common.js";
import type { ComplianceResult, ComplianceDeps } from "../specialists/compliance/run-compliance-check.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";
import { buildDocument } from "../utils/build-document.js";
import { chooseStandard } from "../utils/review-standard.js";
import { runIssueSpotter } from "../specialists/issues/run-issue-spotter.js";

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
  /** What holds for the whole conversation (side, role, country, strictness); set_session_facts updates it. */
  settings?: SessionSettings;
  /** The user's connected Google Drive for this message, when connected (tools/drive-tools.ts). */
  drive?: import("./drive-tools.js").DriveTurn;
  /** The user's connected apps (MCP) for this message (tools/app-tools.ts). */
  apps?: import("./app-tools.js").AppsTurn;
  /** External write/create/edit/delete proposals held for explicit user approval (tools/pending-actions.ts). */
  pendingActions?: import("./pending-actions.js").PendingExternalAction[];
}

/**
 * Tier 1-F: the saved side, role and strictness fill a check's request when the agent leaves them out, so a check
 * never silently loses whose side the user is on. What the agent passes explicitly (the user changed it) wins.
 */
export function withSessionDefaults<T extends ComplianceCheckInput>(input: T, settings: SessionSettings | undefined):
  T & Pick<ComplianceCheckInput, "facts" | "standard"> {
  if (!settings) return input;
  const facts = { statements: [], ...(input.facts ?? {}) } as NonNullable<ComplianceCheckInput["facts"]>;
  if (!facts.ourSide && settings.ourSide) facts.ourSide = settings.ourSide;
  if (!facts.ourRole && settings.ourRole) facts.ourRole = settings.ourRole;
  if (settings.country) facts.statements = [...(facts.statements ?? []), `The jurisdiction selected for this review is ${settings.country}.`];
  const standard = input.standard?.strictness || !settings.strictness ? input.standard : { strictness: settings.strictness };
  return { ...input, facts, ...(standard ? { standard } : {}) };
}

/** The saved settings as one line for the agent and the writer, or null when nothing is saved. */
export function settingsNote(settings: SessionSettings | undefined): string | null {
  if (!settings) return null;
  const parts = [settings.ourSide ? `the user's side: ${settings.ourSide}${settings.ourRole ? ` (${settings.ourRole})` : ""}`
    : settings.ourRole ? `the user's role: ${settings.ourRole}` : null,
  settings.country ? `country that matters: ${settings.country}` : null,
    settings.strictness ? `strictness: ${settings.strictness}` : null,
    settings.playbookDocId ? `selected playbook document: ${settings.playbookDocId}. Use it for playbook reviews and treat it as the rule source, not as an agreement under review` : null].filter(Boolean);
  return parts.length ? `Saved for this conversation (${settings.setBy === "user" ? "set by the user in the app" : "from what the user said"}): ` +
    `${parts.join("; ")}. Read and judge from this side unless the user now says otherwise.` : null;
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
    execute: async requested => {
      const selected = ctx.settings?.playbookDocId;
      const useSelected = selected && !requested.playbookDocId && !requested.regimes?.length &&
        !requested.criteria?.length && !requested.scope?.include?.length && !requested.documents.some(d => d.role === "playbook");
      const input = useSelected ? { ...requested, playbookDocId: selected } : requested;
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
          brief: { ...withSessionDefaults({
            ...input, documents: input.documents.map(doc => doc.role === "subject" && doc.docId === selected
              ? { ...doc, role: doc.docId === input.playbookDocId ? "playbook" : "reference" } : doc),
          }, ctx.settings), verbatim: ctx.userMessage } });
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

  const setSessionFacts = createTool({
    id: "set_session_facts",
    description: "Save what the user says holds for the whole conversation: which party they represent (as the document names it), " +
      "their role, the country whose law and practice matter, or how strictly to judge. Call it as soon as the user states or " +
      "changes one of these, so later answers and checks keep it. Never guess: save only what the user said.",
    inputSchema: z.object({
      ourSide: z.string().max(120).optional().describe("The party the user represents, as named in the document"),
      ourRole: z.string().max(80).optional().describe("The user's role in their own words"),
      country: z.string().max(80).optional().describe("The country or jurisdiction that matters"),
      strictness: z.enum(["lenient", "standard", "strict"]).optional(),
    }),
    execute: async patch => {
      const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => typeof v === "string" && v.trim()));
      if (!Object.keys(given).length) return { error: "Nothing to save: give at least one of ourSide, ourRole, country, strictness." };
      ctx.settings = await ctx.store.saveSessionSettings(ctx.sessionId, { ...given, setBy: "agent", updatedAt: new Date().toISOString() });
      return { saved: ctx.settings };
    },
  });

  // Step 3 (plan): grade a document position by position against a standard (a built-in review standard, or a checklist written
  // for the document). The standard is a playbook document, so the same checker, verifier and ledger apply.
  const runReview = createTool({
    id: "run_review",
    description: "Grade a document against a standard, position by position: green (acceptable), yellow (negotiate), red " +
      "(escalate) or missing. The standard is a built-in review standard that fits the document and the user's side, or a checklist written for it. Use it for " +
      "'is this safe to sign', 'what are the top risks', 'what should we push back on', or a full review. Results are recorded " +
      "like a compliance check; report them unchanged.",
    inputSchema: z.object({
      docId: z.string(),
      standard: z.string().max(60).optional()
        .describe("Leave out to use the built-in standard that fits the document; give a standard's id to choose one (an unknown id " +
          "returns the list); 'generated' writes a checklist for this document instead"),
      issues: z.boolean().optional().describe("false skips the search for issues outside the standard (only when the user asks for the standard alone)"),
    }),
    execute: async ({ docId, standard: standardId, issues: spotIssues }) => {
      const doc = ctx.documents.find(d => d.id === docId);
      if (!doc) return { error: `No document "${docId}". Call documents_list.` };
      if (doc.profile?.isPlaybook) return { error: "That is a standard, not a document to review." };
      const order = Math.max(0, ...ctx.documents.map(d => d.order)) + 1;
      // Everything known about the user's side: the saved side and role, and that party's roles in the document.
      const side = ctx.settings?.ourSide ?? null;
      const party = side ? doc.profile?.parties.find(p => p.name.toLowerCase().includes(side.toLowerCase()) ||
        side.toLowerCase().includes(p.name.toLowerCase())) : undefined;
      const who = [side, ctx.settings?.ourRole, ...(party?.roles ?? [])].filter(Boolean).join(" ");
      const standard = await chooseStandard({ call: compliance.assessor, sessionId: ctx.sessionId, doc, order,
        existing: ctx.documents, standardId: standardId ?? null, side, who });
      if ("error" in standard) return standard;
      if (!ctx.documents.some(d => d.id === standard.document.id)) {
        await ctx.store.saveDocument(standard.document);
        ctx.documents.push(standard.document);
      }
      const input = withSessionDefaults({ documents: [{ docId, role: "subject" as const, sectionRefs: [] },
        { docId: standard.document.id, role: "playbook" as const, sectionRefs: [] }],
      playbookDocId: standard.document.id, regimes: [], regimeSource: "recipe" as const, confirmScope: false }, ctx.settings);
      try {
        const result = await runComplianceCheck(deps, { actorId: ctx.actorId, sessionId: ctx.sessionId,
          brief: { ...input, verbatim: ctx.userMessage } as never });
        ctx.runsTouched.push(result.run.id);
        // A second reading for what the standard does not list (separate agent, quotes checked by code).
        const spotted = spotIssues === false || result.run.status === "awaiting_scope_confirmation" ? null
          : await runIssueSpotter({ model: compliance.specialistModel, ...(compliance.onAgentStep ? { onAgentStep: compliance.onAgentStep } : {}),
            ...(compliance.abortSignal ? { abortSignal: compliance.abortSignal } : {}) },
          { ctx, doc, runId: result.run.id, side: input.facts?.ourSide ?? side, standardTitle: standard.title,
            gradedTopics: standard.document.playbook?.positions.map(p => p.topic) ?? [] });
        return remember(ctx, { ...summarizeRun(result),
          ...(spotted ? { issuesOutsideStandard: spotted.issues.map(e => ({ citation: e.citationLabel,
            severity: e.position === "unacceptable" ? "Red (escalate)" : "Yellow (negotiate)", why: e.reasoning.slice(0, 300),
            quotes: e.elements.flatMap(el => el.quotes).map(q => q.text.slice(0, 200)), fix: e.suggestedFix })),
            ...(spotted.stopReason !== "finished" ? { issueSearchStopped: spotted.stopReason } : {}) } : {}),
          standard: { title: standard.title, source: standard.source,
          writtenFromSideOf: standard.side,
          ...(standard.sideAssumed ? { sideAssumed: `No side is known: the review assumed ${standard.side}. Say so, and ask the user to confirm their side.` } : {}),
          ...(standard.note ? { note: standard.note } : {}),
          labels: "Positions are graded: preferred = Green (acceptable), fallback = Yellow (negotiate), unacceptable = Red (escalate), not covered = Missing.",
          caveat: "This standard is drafted from general practice and is not reviewed by a lawyer: say so in the answer." } });
      } catch (error) {
        return { error: `The review could not run: ${String(error).slice(0, 300)}` };
      }
    },
  });

  return { add_text_document: addTextDocument, run_compliance_check: runCheck, continue_compliance_check: continueCheck, track_tasks: trackTasks, run_review: runReview,
    set_session_facts: setSessionFacts };
}

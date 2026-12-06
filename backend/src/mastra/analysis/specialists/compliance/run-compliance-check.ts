import type { MastraModelConfig } from "@mastra/core/llm";
import { ANALYSIS_MODELS, doReasoningOptions } from "../../agents/model/index.js";
import { estimateUsdCost, workingContextBudget } from "../../utils/tokens.js";
import type { RuleCatalog } from "../../catalog.js";
import type { ComplianceRunState } from "../../context.js";
import { cardsFor, pendingBatches, pendingFor } from "../../context.js";
import { createStepGuard } from "../../utils/step-guard.js";

/** Tools before a scope exists: find and read the provisions, then propose them (no whole pages, no fetching yet). */
const PRE_SCOPE_TOOLS = ["documents_list", "document_outline", "search_document", "find_phrases", "read_definitions", "read_section",
  "follow_references", "list_regimes", "find_rules", "lookup_provision", "set_scope", "progress"];
/** Tools while batches are pending: assess them (fetching a linked document the rules depend on is still allowed). */
const ASSESS_TOOLS = ["assess_batches", "progress", "reassess_rule", "fetch_reference", "read_section", "find_phrases",
  // Another law may still need a scope (the brief can leave the choice of laws to the agent).
  "set_scope", "find_rules", "lookup_provision", "list_regimes"];
import { createComplianceAgent } from "../../agents/compliance-agent.js";
import { createComplianceTools } from "../../tools/compliance-tools.js";
import { BriefDocumentSchema, BriefSchema, hypotheticalEdits } from "../../schemas/brief.js";
import type { BriefInput } from "../../schemas/brief.js";
import { newId } from "../../schemas/common.js";
import type { AnalysisDocument } from "../../schemas/document.js";
import type { ComplianceRun, LedgerEntry, LinkedDocument } from "../../schemas/ledger.js";
import type { AnalysisStore } from "../../storage.js";
import { buildTopicResolver, complianceBudgetStatus } from "../../tools/compliance-tools.js";
import { linkKey } from "../../tools/document-tools.js";
import type { ModelCall } from "../../utils/assess.js";
import { deriveHypotheticalMany } from "../../utils/build-document.js";
import { parseCitation } from "../../utils/citation.js";
import { fetchReference } from "../../utils/fetch-reference.js";
import type { FetchResult } from "../../utils/fetch-reference.js";
import { notCheckedEntry } from "../../utils/ledger.js";
import { SessionRuleCatalog } from "../../catalog.js";
import { criteriaCards, knowledgeBaseRegimeFor, provisionInKnowledgeBase, suppliedScope } from "../../utils/criteria.js";
import { playbookToCards, readPlaybook } from "../../utils/playbook.js";
import { editScopeDecision } from "../../utils/scope.js";
import type { Verdict } from "../../schemas/common.js";
import type { TraceStep } from "../../schemas/trace.js";
import { formatVerdictCounts, joinShort, makeTraceStep } from "../../schemas/trace.js";
import type { z } from "zod";

export interface ComplianceDeps {
  store: AnalysisStore;
  catalog: RuleCatalog;
  specialistModel: MastraModelConfig;
  assessor: ModelCall;
  /** Agent steps (tool rounds) before the run is cut off; whatever is left is recorded as needs_review. */
  maxSteps?: number;
  /** How many times the end check may send the agent back to finish. */
  maxNudges?: number;
  /** Called with the specialist's own token use after each of its steps (for cost tracking and caps). */
  onAgentStep?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; agent?: string; tools?: string[] }) => void;
  /** Follows a document's own links. Defaults to the guarded network fetcher; tests pass a fake. */
  fetchReference?: (url: string) => Promise<FetchResult>;
  /** Stops the specialist mid-run; whatever is unassessed is then recorded as needs_review. */
  abortSignal?: AbortSignal;
  /** Optional safety caps for one compliance run (defaults to generous $2.50 / 80 calls runaway protection). */
  maxCostUsd?: number;
  maxAssessorCalls?: number;
  /** Optional live user-facing trace step emitter (verified code-level work steps). */
  onTrace?: (step: TraceStep) => void;
  /** The approved skills being followed in this turn: a skill_rule criterion must be their exact words. */
  skills?: { name: string; texts: string[] }[];
}

export interface ComplianceResult {
  run: ComplianceRun;
  ledger: LedgerEntry[];
  agentText: string;
  usage: ComplianceRunState["usage"];
}

export interface ScopeChanges { add?: string[]; remove?: string[]; focus?: string[] }

export type ContinueInput = { runId: string; confirmScope?: boolean;
  /** Documents added to the check after it ran (e.g. "now check the second one too"); only they are assessed. */
  addDocuments?: z.input<typeof BriefDocumentSchema>[];
  /** User edits to the scope (citations or topics to add, remove or focus on). */
  scopeChanges?: ScopeChanges;
  /**
   * Reopen recorded results so they are assessed again (e.g. after the user uploaded the agreement they depended on).
   * Filters combine; each given one must match. The old entries stay in the ledger as superseded.
   */
  recheck?: RecheckFilter;
  /** Short pointer for a re-check (e.g. "user says clause 12.4 covers this"), delivered directly to the Assessor. */
  note?: string;
  /** The user's follow-up message verbatim, attached by code so it reaches the Assessor too. */
  userMessage?: string };

export interface RecheckFilter { verdicts?: Verdict[]; citations?: string[]; docIds?: string[] }

/**
 * The run's rule sources: the KB, plus playbooks the brief names (read once and cached on the document) and the
 * request's own criteria. Playbook positions and criteria are put in scope by code, because the user supplied them.
 */
async function runCatalog(deps: ComplianceDeps, run: ComplianceRun, documents: AnalysisDocument[],
  usage: { calls: number; inputTokens: number; outputTokens: number }): Promise<RuleCatalog> {
  const catalog = new SessionRuleCatalog(deps.catalog);
  const playbookIds = [...new Set([run.brief.playbookDocId, ...run.brief.documents.filter(d => d.role === "playbook").map(d => d.docId)]
    .filter((id): id is string => !!id))];
  for (const id of playbookIds) {
    const doc = documents.find(d => d.id === id);
    if (!doc) throw new Error(`Playbook ${id} is not in this session`);
    const pbStepId = `comp-playbook-${run.id}-${doc.id}`;
    if (!doc.playbook) {
      deps.onTrace?.(makeTraceStep(pbStepId, `Reading playbook (${doc.name})`, "running", {
        stage: "compliance", detail: "Extracting checkable positions and requirements",
      }));
      const { extraction, usage: u } = await readPlaybook(deps.assessor, doc);
      usage.calls++; usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens;
      doc.playbook = extraction;
      await deps.store.saveDocument(doc);
    }
    const { regime, cards, rejected } = playbookToCards(doc, doc.playbook);
    catalog.add(regime, cards);
    if (!run.scope.some(s => s.regimeId === regime.id))
      run.scope.push(suppliedScope(regime.id, cards, rejected.map(r => ({ title: r.topic, reason: r.reason }))));
    deps.onTrace?.(makeTraceStep(pbStepId, `Loaded playbook (${doc.name})`, rejected.length ? "warn" : "done", {
      stage: "compliance",
      detail: `${cards.length} checkable ${cards.length === 1 ? "position" : "positions"}${rejected.length ? ` · ${rejected.length} could not be structured` : ""}`,
    }));
  }
  if (run.brief.criteria.length) {
    const { regime, cards, rejected } = criteriaCards(run.brief.criteria, documents, deps.skills ?? []);
    catalog.add(regime, cards);
    if (!run.scope.some(s => s.regimeId === regime.id)) run.scope.push(suppliedScope(regime.id, cards, rejected));
    deps.onTrace?.(makeTraceStep(
      `comp-criteria-${run.id}`,
      `Prepared ${cards.length} custom ${cards.length === 1 ? "requirement" : "requirements"}`,
      rejected.length ? "warn" : "done",
      {
        stage: "compliance",
        detail: rejected.length ? `${rejected.length} could not be checked as written` : "Added to review scope",
      },
    ));
  }
  return catalog;
}

function citationMatchesLabel(query: string, label: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  if (norm(query) === norm(label)) return true;
  const parsedQuery = parseCitation(query);
  const parsedLabel = parseCitation(label);
  if (!parsedQuery.length || !parsedLabel.length) return false;
  return parsedQuery.some(q => parsedLabel.some(l =>
    (q.grouping && l.grouping && q.grouping === l.grouping) ||
    (q.tokens.length > 0 && q.tokens.length <= l.tokens.length && q.tokens.every((t, i) => l.tokens[i] === t))
  ));
}

function matchesRecheck(entry: LedgerEntry, f: RecheckFilter): boolean {
  return (!f.verdicts?.length || f.verdicts.includes(entry.verdict)) &&
    (!f.docIds?.length || f.docIds.includes(entry.documentIds[0]!)) &&
    (!f.citations?.length || f.citations.some(c => citationMatchesLabel(c, entry.citationLabel)));
}

/** The what-if copy for a run: made once, stored, and read back on continue so its ids never change. */
async function whatIfCopy(store: AnalysisStore, run: ComplianceRun, original: AnalysisDocument): Promise<AnalysisDocument> {
  const h = run.brief.hypothetical!;
  const id = `${original.id}-whatif-${run.id}`;
  const stored = await store.getDocument(run.sessionId, id);
  if (stored) return stored;
  const copy = deriveHypotheticalMany(original, hypotheticalEdits(h), id);
  await store.saveDocument(copy);
  return copy;
}

/**
 * Runs (or continues) one compliance check — the compliance specialist, exposed to the lead agent as one tool. The
 * brief is its typed input; the user's own words travel inside it (brief.verbatim) and reach every Assessor call.
 *  - New run: give `brief`. If the brief asks for scope confirmation, the run stops at awaiting_scope_confirmation.
 *  - Continue: give `runId` (and `confirmScope: true` after the user confirms, or `addDocuments`).
 */
export async function runComplianceCheck(deps: ComplianceDeps, input: { actorId: string; sessionId: string } &
  ({ brief: BriefInput } | ContinueInput)): Promise<ComplianceResult> {
  if (await deps.store.sessionOwner(input.sessionId) !== input.actorId) throw new Error("Session not found");
  let run: ComplianceRun;
  const added: string[] = [];
  if ("brief" in input) {
    const brief = BriefSchema.parse(input.brief);
    // Tier 1-E: a law the knowledge base has is checked from the knowledge base, never as an "unverified law".
    const unverified = brief.criteria.filter(c => c.source === "unverified_law");
    if (unverified.length) {
      const regimes = await deps.catalog.listRegimes(input.actorId);
      const clashes: string[] = [];
      for (const c of unverified) {
        const r = knowledgeBaseRegimeFor(c, regimes);
        // A part of the law the knowledge base lacks (its numbers match no provision there) may still be unverified.
        if (r && provisionInKnowledgeBase(c, await deps.catalog.cards(input.actorId, r.id))) clashes.push(`"${c.law ?? c.title}" → ${r.name} (id "${r.id}")`);
      }
      if (clashes.length) throw new Error(`These laws are in the knowledge base, so they must be checked as regimes (regimes: [{ id }]), ` +
        `with scope.include for the provisions wanted, not as unverified_law criteria: ${clashes.join("; ")}. ` +
        "Use unverified_law only for a law, or a part of one, the knowledge base does not have.");
    }
    const now = new Date().toISOString();
    run = { id: newId("run"), sessionId: input.sessionId, brief, status: "scoping", facts: [], factConflicts: [], scope: [],
      notChecked: [], summary: null, usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0 }, createdAt: now, updatedAt: now };
  } else {
    const found = await deps.store.getRun(input.sessionId, input.runId);
    if (!found) throw new Error("Run not found");
    run = found;
    if (input.confirmScope && run.status === "awaiting_scope_confirmation") { run.status = "assessing"; run.brief.confirmScope = false; }
    // Continuing a check that stopped early: the rules it could not reach are assessed now (their "not checked"
    // placeholders are replaced); everything already judged is kept.
    if (input.confirmScope && run.status === "incomplete") {
      const placeholders = (await deps.store.listLedger(input.sessionId, { runId: run.id }))
        .filter(e => e.status !== "superseded" && e.verdict === "needs_review" && e.reasoning.startsWith("Not checked"));
      for (const e of placeholders) await deps.store.supersede(input.sessionId, e.id);
      if (placeholders.length) { run.status = "assessing"; run.notChecked = []; }
    }
    for (const raw of input.addDocuments ?? []) {
      const entry = BriefDocumentSchema.parse(raw);
      if (run.brief.documents.some(d => d.docId === entry.docId)) continue;
      run.brief.documents.push(entry);
      added.push(entry.docId);
    }
    if (added.length && run.scope.length && run.status !== "awaiting_scope_confirmation") run.status = "assessing";
  }

  const documents: AnalysisDocument[] = [];
  const subjects: AnalysisDocument[] = [];
  for (const d of run.brief.documents) {
    const doc = await deps.store.getDocument(input.sessionId, d.docId);
    if (!doc) throw new Error(`Document ${d.docId} is not in this session`);
    documents.push(doc);
    if (d.role !== "subject") continue;
    // What-if: the copy with the user's wording is checked in place of the original (which stays readable).
    if (run.brief.hypothetical?.docId === doc.id) {
      const copy = await whatIfCopy(deps.store, run, doc);
      documents.push(copy);
      subjects.push(copy);
    } else subjects.push(doc);
  }
  // Documents that only supply requirements (a criterion's source, the playbook) are read too, never checked.
  for (const id of [...run.brief.criteria.flatMap(c => c.docId ? [c.docId] : []), ...(run.brief.playbookDocId ? [run.brief.playbookDocId] : [])]) {
    if (documents.some(d => d.id === id)) continue;
    const doc = await deps.store.getDocument(input.sessionId, id);
    if (doc) documents.push(doc);
  }
  // Snapshots and failed fetch records from this run and earlier in the session are reused, never blindly re-fetched.
  const linked: LinkedDocument[] = run.linked ??= [];
  const docIdsInRun = new Set(documents.map(d => d.id));
  for (const prev of await deps.store.listLinks(input.sessionId)) {
    if (!docIdsInRun.has(prev.linkedFrom)) continue;
    if (!linked.some(l => linkKey(l.url) === linkKey(prev.url))) linked.push(prev);
  }
  for (const link of linked) {
    if (!link.docId || documents.some(d => d.id === link.docId)) continue;
    const doc = await deps.store.getDocument(input.sessionId, link.docId);
    if (doc) documents.push(doc);
  }
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  const catalog = await runCatalog(deps, run, documents, usage);
  // A standard (a playbook or a review standard) supplies its own scope: the run can assess it now. Left at "scoping", the
  // leftover-batch step and the confirmation handling never ran (Gemini review 2026-12-04).
  // Only a run with no law to scope: a law still goes through set_scope, which decides whether the user must confirm.
  if (run.status === "scoping" && !run.brief.regimes.length && run.scope.some(s => s.items.length)) run.status = "assessing";
  const followUpWords = "brief" in input ? null : input.userMessage ?? null;
  const recheckNote = "brief" in input ? null : input.note?.trim() || (input.recheck && input.userMessage?.trim() ? input.userMessage.trim() : null);
  const state: ComplianceRunState = { actorId: input.actorId, sessionId: input.sessionId, run, documents, subjects,
    ...("confirmScope" in input && input.confirmScope ? { confirmedByUser: true } : {}),
    catalog, store: deps.store, assessor: deps.assessor, cards: new Map(), reassessed: new Set(), replaced: new Map(),
    recheckNote, followUpWords, evidence: new Map(),
    fetcher: deps.fetchReference ?? (url => fetchReference(url)),
    links: { list: linked, save: async () => { await deps.store.saveRun(run); await deps.store.saveLinks(input.sessionId, linked); } },
    ledger: await deps.store.listLedger(input.sessionId, { runId: run.id }),
    usage,
    costUsd: 0,
    ...(deps.maxCostUsd !== undefined ? { maxCostUsd: deps.maxCostUsd } : {}),
    ...(deps.maxAssessorCalls !== undefined ? { maxAssessorCalls: deps.maxAssessorCalls } : {}),
    ...(deps.onTrace ? { onTrace: deps.onTrace } : {}),
    ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}) };

  const initStepId = `comp-run-${run.id}`;
  const subjectLabel = subjects.length === 1 ? subjects[0]!.name : `${subjects.length} documents`;
  deps.onTrace?.(makeTraceStep(
    initStepId,
    "brief" in input ? `Running compliance check on ${subjectLabel}` : `Continuing compliance check on ${subjectLabel}`,
    "running",
    {
      stage: "compliance",
      detail: "brief" in input ? "Selecting applicable provisions and checking clauses" : "Applying updates and assessing pending items",
    },
  ));

  // Apply scope edits on continue (add/remove/focus rules, supporting citations and topics).
  const scopeChanged = { added: [] as string[], removed: [] as string[] };
  if (!("brief" in input) && input.scopeChanges) {
    const { add = [], remove = [], focus = [] } = input.scopeChanges;
    for (const a of add) if (!run.brief.scope.include.includes(a)) run.brief.scope.include.push(a);
    for (const r of remove) if (!run.brief.scope.exclude.includes(r)) run.brief.scope.exclude.push(r);
    for (const f of focus) if (!run.brief.scope.focus.includes(f)) run.brief.scope.focus.push(f);
    const matchedAdd = new Set<string>(), matchedRemove = new Set<string>();
    for (let i = 0; i < run.scope.length; i++) {
      const decision = run.scope[i]!;
      const cards = await cardsFor(state, decision.regimeId);
      const resolveTopic = await buildTopicResolver(state, decision.regimeId, cards, { include: add, exclude: remove, focus });
      const edited = editScopeDecision({ decision, cards, add, remove, focus, resolveTopic });
      run.scope[i] = edited.decision;
      edited.matchedAdd.forEach(x => matchedAdd.add(x));
      edited.matchedRemove.forEach(x => matchedRemove.add(x));
      scopeChanged.added.push(...edited.added);
      scopeChanged.removed.push(...edited.removed);
    }
    if (run.scope.length) {
      for (const a of add) if (!matchedAdd.has(a)) run.scope[0]!.unmatched.push({ citation: a, reason: "Not found in the scoped rule sets" });
      for (const r of remove) if (!matchedRemove.has(r))
        run.scope[0]!.notes.push(`Could not match "${r}" to any provision in scope; nothing was removed for it.`);
    }
    if (scopeChanged.added.length && run.status !== "awaiting_scope_confirmation") run.status = "assessing";
    if (scopeChanged.added.length || scopeChanged.removed.length) {
      const parts = [
        scopeChanged.added.length ? `added ${scopeChanged.added.length} (${joinShort(scopeChanged.added, 3)})` : null,
        scopeChanged.removed.length ? `removed ${scopeChanged.removed.length}` : null,
      ].filter((x): x is string => !!x);
      deps.onTrace?.(makeTraceStep(`comp-scope-edit-${run.id}`, "Updated compliance scope", "done", {
        stage: "compliance", detail: parts.join(" · "),
      }));
    }
  }

  // If still awaiting scope confirmation after edits (user edited scope without confirming yet), return the updated scope right away.
  if (!("brief" in input) && run.status === "awaiting_scope_confirmation") {
    run.updatedAt = new Date().toISOString();
    await deps.store.saveRun(run);
    const totalScoped = run.scope.reduce((n, s) => n + s.items.length, 0);
    deps.onTrace?.(makeTraceStep(initStepId, `Updated scope (${totalScoped} ${totalScoped === 1 ? "provision" : "provisions"})`, "done", {
      stage: "compliance", detail: "Awaiting your confirmation before assessing",
    }));
    return { run, ledger: state.ledger.filter(e => e.status !== "superseded"), agentText: "Updated scope awaiting confirmation.", usage: state.usage };
  }

  // Reopened results: superseded now, so they are pending again and the end check makes the agent assess them.
  const reopened = "brief" in input || !input.recheck ? [] : state.ledger.filter(e => e.status !== "superseded" && e.kind !== "issue" && matchesRecheck(e, input.recheck!));
  for (const entry of reopened) {
    await deps.store.supersede(input.sessionId, entry.id);
    entry.status = "superseded";
    state.replaced.set(`${entry.documentIds[0]}|${entry.ruleId}`, entry.id);
  }
  if (reopened.length && run.status !== "awaiting_scope_confirmation") run.status = "assessing";
  if (reopened.length) {
    deps.onTrace?.(makeTraceStep(`comp-reopen-${run.id}`, `Reopened ${reopened.length} recorded ${reopened.length === 1 ? "finding" : "findings"} for re-check`, "done", {
      stage: "compliance",
      detail: joinShort(reopened.map(e => e.citationLabel), 3),
    }));
  }
  await deps.store.saveRun(run);

  const agent = createComplianceAgent(state, deps.specialistModel);
  // The same tools, over the same run state, for the steps code runs itself (finishing pending batches).
  const tools = createComplianceTools(state);
  const maxNudges = deps.maxNudges ?? 3;
  let nudges = 0;
  const noteText = !("brief" in input) && input.note ? ` User note: ${input.note}` : "";
  const message = "brief" in input ? "Start the compliance check described in your instructions."
    : reopened.length ? `${reopened.length} recorded result(s) were reopened for a re-check${added.length ? ` after new documents were added (${added.join(", ")})` : ""}.${noteText} ` +
      "Assess every pending batch, then finish."
    : scopeChanged.added.length ? `The scope was updated (${scopeChanged.added.length} rule(s) added${scopeChanged.removed.length ? `, ${scopeChanged.removed.length} removed` : ""}).${noteText} Assess every pending batch, then finish.`
    : added.length ? `New documents were added to this check: ${added.join(", ")}.${noteText} Assess every pending batch, then finish.`
    : run.status === "assessing" ? `The user confirmed the scope${scopeChanged.removed.length ? ` (after removing ${scopeChanged.removed.length} rule(s))` : ""}.${noteText} Assess every pending batch, then finish.`
    : `Continue the compliance check.${noteText}`;

  // End check: the agent cannot finish while a rule in scope has no verdict (unless the user must confirm scope).
  let agentText = "";
  const maxSteps = deps.maxSteps ?? 30;
  let steps = 0;
  // A law counts as scoped only when its scope holds at least one rule: an empty scope checks nothing.
  const scopedWithRules = () => state.run.scope.filter(x => x.items.length);
  const unscopedNow = () => state.run.brief.regimes.filter(r => !scopedWithRules().some(x => x.regimeId === r.id)).map(r => r.id);
  // Step guard: scope first with light tools, then assess; two scopes that match nothing end the run honestly.
  const guard = createStepGuard({ maxSteps,
    contextBudget: { workingTokens: workingContextBudget(deps.specialistModel), maskAtRatio: 0.55 },
    stateKey: () => `${state.run.scope.length}|${state.ledger.length}|${state.emptyScopes ?? 0}`,
    decide: view => {
      const budgetStop = complianceBudgetStatus(state);
      if (budgetStop) return { stop: budgetStop };
      if (state.run.status === "awaiting_scope_confirmation") return null;
      if ((state.emptyScopes ?? 0) >= 2) return { stop: "scope could not be resolved" };
      const pending = pendingBatches(state).length;
      if (!scopedWithRules().length || unscopedNow().length && !pending) {
        return { activeTools: PRE_SCOPE_TOOLS, ...(view.step >= 6 ? { message: "Propose the scope now with set_scope from what you already know; " +
          "code corrects it. Read more only if a provision cannot be identified." } : {}) };
      }
      if (pending) {
        // Three tool calls in a row without assessing while batches wait: assess now (the keys are known to code).
        const sinceAssess = view.tools.length - 1 - view.tools.lastIndexOf("assess_batches");
        const scopedAt = view.tools.lastIndexOf("set_scope");
        if (sinceAssess >= 3 && view.tools.length - 1 - scopedAt >= 2)
          return { forceTool: "assess_batches", message: `Assess the pending batches now: assess_batches with batchKeys ${JSON.stringify(
            pendingBatches(state).slice(0, 12).map(b => b.batchKey))}.` };
        return { activeTools: unscopedNow().length ? [...new Set([...ASSESS_TOOLS, ...PRE_SCOPE_TOOLS])] : ASSESS_TOOLS };
      }
      return null;
    } });
  const generate = agent.generate(message, {
    maxSteps,
    prepareStep: guard.prepareStep as never,
    // The specialist plans and calls tools; verdicts come from the assessor. Low effort on GLM avoids excess hidden tokens.
    ...doReasoningOptions(deps.specialistModel, ANALYSIS_MODELS.specialistReasoning),
    ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
    onStepFinish: step => {
      steps++;
      if (step.text) agentText = step.text;
      const u = step.usage as { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } | undefined;
      state.costUsd = (state.costUsd ?? 0) + estimateUsdCost(deps.specialistModel, u ?? {});
      deps.onAgentStep?.({ inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cachedInputTokens: u?.cachedInputTokens ?? 0, agent: "compliance", tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
    },
    onIterationComplete: ({ isFinal }) => {
      if (!isFinal || state.run.status === "awaiting_scope_confirmation" || nudges >= maxNudges || guard.stopped() || complianceBudgetStatus(state)) return;
      if (!state.run.scope.length) { nudges++; return { continue: true, feedback: "No scope is set yet. Propose provisions with set_scope before finishing." }; }
      const unscoped = state.run.brief.regimes.filter(r => !state.run.scope.some(s => s.regimeId === r.id)).map(r => r.id);
      if (unscoped.length) { nudges++; return { continue: true, feedback: `No scope is set yet for: ${unscoped.join(", ")}. Propose provisions with set_scope for each.` }; }
      const pending = pendingBatches(state);
      if (pending.length) {
        nudges++;
        return { continue: true, feedback: `You are not finished: ${pending.length} batch(es) have no verdict: ${pending.map(p => p.batchKey).join(", ")}. Call assess_batches with them.` };
      }
    },
  });
  // A stopped run (cap or cancel) still records what is left below instead of losing the verdicts already made.
  // The last step's text is the agent's closing message; result.text glues every step's narration together.
  // Any failure (a model error, an exhausted fallback chain, a cancel) still closes the run below: it is never left
  // "assessing" (live 2026-12-03: run-b37087bf stayed assessing after an error and was never closed).
  let failure: string | null = null;
  try { const done = await generate; agentText ||= done.text; }
  catch (error) {
    if (!deps.abortSignal?.aborted) failure = `error: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
  }
  // Batches the agent left while the check is still allowed to run are assessed by code (step 3 needs no agent turn).
  if (!failure && !deps.abortSignal?.aborted && run.status === "assessing" && !complianceBudgetStatus(state)) {
    const left = pendingBatches(state).map(b => b.batchKey);
    if (left.length) {
      try { await (tools.assess_batches as unknown as { execute: (i: { batchKeys: string[] }, c: unknown) => Promise<unknown> }).execute({ batchKeys: left }, {}); }
      catch (error) { failure = `error: ${String((error as Error)?.message ?? error).slice(0, 200)}`; }
    }
  }

  // Whatever is still pending is recorded per document, never dropped.
  if (run.status !== "awaiting_scope_confirmation") {
    const left = new Set<string>();
    for (const decision of run.scope) for (const doc of subjects) {
      for (const ruleId of pendingFor(state, doc.id, decision.items.map(i => i.ruleId))) {
        const item = decision.items.find(i => i.ruleId === ruleId)!;
        const card = (await cardsFor(state, decision.regimeId)).find(c => c.id === ruleId);
        const entry = notCheckedEntry(run, [doc.id], ruleId, decision.regimeId, item.citationLabel, card?.source ?? "law",
          "Not checked: the check stopped before this rule was assessed.");
        await deps.store.appendLedger(entry);
        state.ledger.push(entry);
        left.add(ruleId);
      }
    }
    run.notChecked = [...left];
    // Complete only when every requested law or rule set was scoped and every rule in scope has a result.
    const unscoped = unscopedNow();
    run.openWork = [
      ...unscoped.map(id => `${id}: requested but not checked (no provisions were put in scope${(state.emptyScopes ?? 0) >= 2 ? "; the proposed provisions could not be found" : ""})`),
      ...(left.size ? [`${left.size} rule(s) in scope were not assessed before the check stopped`] : []),
    ];
    run.status = !scopedWithRules().length ? "failed" : left.size || unscoped.length ? "incomplete" : "complete";
  }
  run.stopReason = failure ?? guard.stopReason({ steps, aborted: !!deps.abortSignal?.aborted });
  if (run.status === "incomplete" && run.stopReason === "finished" && state.lastError) run.stopReason = `error: ${state.lastError}`;
  run.summary = agentText || null;
  if (state.reused) run.reused = (run.reused ?? 0) + state.reused;
  run.usage = { inputTokens: run.usage.inputTokens + state.usage.inputTokens, outputTokens: run.usage.outputTokens + state.usage.outputTokens,
    modelCalls: run.usage.modelCalls + state.usage.calls };
  run.updatedAt = new Date().toISOString();
  await deps.store.saveRun(run);
  const activeLedger = state.ledger.filter(e => e.status !== "superseded");
  if (run.status === "awaiting_scope_confirmation") {
    const totalScoped = run.scope.reduce((n, s) => n + s.items.length, 0);
    deps.onTrace?.(makeTraceStep(initStepId, `Prepared review scope (${totalScoped} ${totalScoped === 1 ? "provision" : "provisions"})`, "done", {
      stage: "compliance", detail: "Awaiting your confirmation before running full check",
    }));
  } else {
    const counts: Record<string, number> = {};
    for (const e of activeLedger) counts[e.verdict] = (counts[e.verdict] ?? 0) + 1;
    const summaryText = formatVerdictCounts(counts);
    const incomplete = run.status === "incomplete" || run.status === "failed";
    deps.onTrace?.(makeTraceStep(
      initStepId,
      incomplete ? `Compliance check ended early on ${subjectLabel}` : `Completed compliance check on ${subjectLabel}`,
      incomplete ? "warn" : "done",
      {
        stage: "compliance",
        detail: incomplete
          ? [summaryText, run.openWork?.[0]].filter(Boolean).join(" · ") || "Some rules could not be checked"
          : summaryText || `${activeLedger.length} findings recorded`,
      },
    ));
  }
  return { run, ledger: activeLedger, agentText, usage: state.usage };
}

import type { MastraModelConfig } from "@mastra/core/llm";
import { createLeadAgent } from "../agents/lead-agent.js";
import { ANALYSIS_MODELS, doReasoningOptions } from "../agents/model/index.js";
import type { RuleCatalog } from "../catalog.js";
import { newId } from "../schemas/common.js";
import type { LinkedDocument } from "../schemas/ledger.js";
import type { EvidenceCitation, PastedDocMeta, TraceStep } from "../schemas/trace.js";
import { finalizeTraceSteps, formatTraceSummary, joinShort, makeTraceStep, upsertTraceStep } from "../schemas/trace.js";
import type { ComplianceDeps } from "../specialists/compliance/run-compliance-check.js";
import type { AnalysisDocument } from "../schemas/document.js";
import type { AnalysisStore } from "../storage.js";
import { linkKey } from "../tools/document-tools.js";
import type { LeadContext } from "../tools/lead-tools.js";
import { settingsNote } from "../tools/lead-tools.js";
import type { ModelCall } from "../utils/assess.js";
import { fetchReference } from "../utils/fetch-reference.js";
import type { FetchResult } from "../utils/fetch-reference.js";
import { ensureProfiles } from "../utils/profile.js";
import { analysisIntake } from "../utils/intake.js";
import { clauseRefNotes, resolveClauseRefs } from "../utils/clause-refs.js";
import { formatProblems } from "../utils/format-check.js";
import { validateAnswer } from "../utils/validate-answer.js";
import type { PresentationSkill } from "../skills/presentation/index.js";
import { PRESENTATION_SKILLS } from "../skills/presentation/index.js";
import { buildFactsPacket } from "../utils/facts-packet.js";
import type { PacketInput } from "../utils/facts-packet.js";
import { runWriter } from "./run-writer.js";
import { buildDocument } from "../utils/build-document.js";
import { COMPACTION_DEFAULTS, compactSessionIfNeeded } from "../utils/compaction.js";
import { buildHistoryWindow, extractGiantPaste } from "../utils/history-window.js";
import { createStepGuard } from "../utils/step-guard.js";
import { noProgress, turnStatus } from "../orchestration/turn-controller.js";
import { estimateTokens, workingContextBudget } from "../utils/tokens.js";
import { editorSuggestion } from "../utils/redline.js";
import { buildAuditTrail, skillForWriter, sourcesSection } from "../utils/deliverables.js";
import type { AuditTrail } from "../utils/deliverables.js";
import { outcomeLabels } from "../skills/user/rulebook.js";
import type { Redline } from "../utils/redline.js";
import { createRunSkillTool, newSkillRunState, skillNotDone } from "../specialists/skill/run-skill.js";
import type { LoadedSkill, SkillPhase } from "../specialists/skill/run-skill.js";
import type { AnswerProblem, AnswerSources, DocumentSearch } from "../utils/validate-answer.js";
import { buildCoverage, coverageText, fullyReadDocuments } from "../utils/coverage.js";
import type { Coverage, DocumentRead } from "../utils/coverage.js";

export interface LeadDeps {
  store: AnalysisStore;
  catalog: RuleCatalog;
  leadModel: MastraModelConfig;
  specialistModel: MastraModelConfig;
  /** Assessor, Locator, Verifier and playbook extraction calls. */
  assessor: ModelCall;
  /** Low-cost call for document profiling (defaults to assessor when omitted). */
  profiler?: ModelCall;
  /** Low-cost call for cross-turn and skill compaction (defaults to profiler ?? assessor when omitted). */
  compactor?: ModelCall;
  /** Optional compaction and working-budget tuning (principally for deterministic tests). */
  compaction?: {
    workingTokens?: number;
    asyncTriggerTokens?: number;
    asyncTriggerMessages?: number;
    syncTriggerTokens?: number;
    keepTail?: number;
    awaitBackground?: boolean;
  };
  fetchReference?: (url: string) => Promise<FetchResult>;
  /** Lead-agent tool rounds for one message. */
  maxSteps?: number;
  /** Earlier messages replayed to the agent (the ledger holds the findings themselves). */
  historyLimit?: number;
  /** Every agent step of the lead and of any specialist it calls, for cost tracking and caps. */
  onAgentStep?: (usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; agent?: string; tools?: string[] }) => void;
  /** Each tool the lead agent calls, as it is called (progress messages in the app). */
  onTool?: (toolId: string) => void;
  abortSignal?: AbortSignal;
  /**
   * The writer's model. When set, every answer is presented by the writer (lead/run-writer.ts) from a facts packet;
   * without it the lead agent's own text is the answer (tests of the lead's routing, evaluation scripts).
   */
  writerModel?: MastraModelConfig;
  /** Built-in presentation skills; defaults to skills/presentation. */
  presentationSkills?: PresentationSkill[];
  /** Pieces of the written answer as they are produced (live typing). */
  onToken?: (delta: string) => void;
  /** Called when the analysis is done and the answer is being written. */
  onWriting?: () => void;
  /** The model that runs a user's skill (defaults to the specialist model). */
  skillModel?: MastraModelConfig;
  /** Saves the marked-up copy of a document for the app's editor (pending suggestions); omitted in tests and scripts. */
  saveWorkingCopy?: (userId: string, copy: { title: string; text: string;
    suggestions: { originalText: string; proposedText: string; comment: string }[] }) => Promise<{ fileId: string; title: string }>;
  /** Optional live user-facing trace step emitter (verified code-level work steps). */
  onTrace?: (step: TraceStep) => void;
  /** Pre-turn steps emitted by the caller (e.g. document upload extraction) to include in persisted turn history. */
  initialTraceSteps?: TraceStep[];
  /** Turn start timestamp in ms (used to compute total elapsed duration across upload + analysis + writing). */
  startedAt?: number;
}

export interface LeadResult {
  text: string;
  /** Tool ids the lead agent called, in order (for evaluation and logs). */
  toolsCalled: string[];
  /** Compliance runs started or continued for this message. */
  runIds: string[];
  /** Profiler calls made before answering. */
  profiled: number;
  /** The answer check: how often the agent was sent back to fix its answer, and what was still wrong at the end. */
  check: { revisions: number; problems: AnswerProblem[] };
  /** The writer stage, when it ran: skills it loaded, its revisions, and whether it failed (the analyst's text was shown). */
  writer: { skills: string[]; revisions: number; failed: boolean; stopReason?: string } | null;
  /** Why the lead agent and the writer stopped (finished, step limit, stalled, aborted). */
  stops: { lead: string; writer: string | null };
  /** Verified user-facing work steps recorded during this turn. */
  traceSteps: TraceStep[];
  /** Total elapsed wall-clock time for this turn in milliseconds. */
  durationMs: number;
  /** Compact one-line summary for the collapsed thinking pill. */
  traceSummary: string;
  /** What the answer rests on, built by code (Tier 1-K). */
  coverage: Coverage;
  citations?: EvidenceCitation[];
  intake: ReturnType<typeof analysisIntake>;
  /** The audit trail of a skill run, built by code from the recorded results and changes (most serious first). */
  auditTrail?: AuditTrail;
  /** Documents with suggested changes from this message: how many, and the working copy made for the editor. */
  redlines?: { docId: string; docName: string; count: number; workingCopy: { fileId: string; title: string } | null }[];
  /** The skill the user picked, when there was one: the exact versions that ran and the steps reported. */
  skill?: { skillId: string; version: number; name: string; ran: { name: string; version: number; depth: number }[];
    phases: SkillPhase[]; stopReason: string | null };
}

/** A finished tool call as a step reports it: name, input and output, whichever shape the model layer uses. */
/** Block references ("(b72: …)", "[b12]") are internal and never reach the reader's trace. */
function withoutBlockRefs(text: string): string {
  return text.replace(/\s*[([]\s*b\d+\b[^)\]]*[)\]]/g, "").replace(/\s{2,}/g, " ").trim();
}

function toolOutput(item: unknown): { name: string | null; args: Record<string, unknown>; result: unknown } {
  const raw = item as { toolName?: string; args?: unknown; input?: unknown; result?: unknown; output?: unknown; payload?: unknown };
  const p = (raw?.payload ?? raw) as typeof raw;
  return { name: p?.toolName ?? null, args: (p?.args ?? p?.input ?? {}) as Record<string, unknown>, result: p?.result ?? p?.output };
}

/** What the lead agent's tools returned this turn that the writer may present. */
interface TurnFacts {
  quotes: PacketInput["verifiedQuotes"];
  lawTexts: PacketInput["lawTexts"];
  /** Results the agent read: whole runs (or all, as "*") and single entries. */
  runsRead: Set<string>;
  entriesRead: Set<string>;
  /** Whole-document searches made this turn (Tier 1-B: a claim that something is absent must rest on one). */
  searches: DocumentSearch[];
  /** Parts of documents the agent read this turn (Tier 1-K: what the answer rests on). */
  reads: DocumentRead[];
}

function collectFacts(facts: TurnFacts, item: unknown): void {
  const { name, args, result } = toolOutput(item);
  const r = result as Record<string, any> | undefined;
  if (!r || typeof r !== "object" || r.error) return;
  if (name === "verify_quote")
    for (const q of r.results ?? []) if (q.found) facts.quotes.push({ docId: q.docId, text: q.exactWording, page: q.page ?? null, section: q.section ?? null, start: q.start, end: q.end });
  if (name === "lookup_provision")
    for (const p of r.provisions ?? []) {
      facts.lawTexts.push({ citation: p.citation, text: p.text });
      if (p.leadIn) facts.lawTexts.push({ citation: `${p.citation} (lead-in)`, text: p.leadIn });
      for (const w of p.readWith ?? []) facts.lawTexts.push({ citation: w.citation, text: w.text });
      for (const d of p.definitions ?? []) facts.lawTexts.push({ citation: `definition of ${d.term}`, text: d.text });
    }
  if (name === "search_document" && typeof args.query === "string" && typeof args.docId === "string")
    facts.searches.push({ docId: args.docId, terms: [args.query], hits: Array.isArray(r.results) ? r.results.length : 0 });
  if (name === "find_phrases" && Array.isArray(args.phrases) && typeof args.docId === "string")
    facts.searches.push({ docId: args.docId, terms: args.phrases.filter((p: unknown): p is string => typeof p === "string"),
      hits: typeof r.total === "number" ? r.total : 0, exact: true });
  if (typeof args.docId === "string") {
    const partial = r.truncated || args.fromBlock ? " (partial)" : "";
    if (name === "read_section") facts.reads.push({ docId: args.docId,
      what: `${typeof r.section === "string" ? r.section : `section ${String(args.section ?? "")}`}${partial}` });
    if (name === "read_page") facts.reads.push({ docId: args.docId,
      what: `page ${typeof r.pages === "string" ? r.pages : String(args.page ?? "")}${partial}` });
    if (name === "read_definitions") facts.reads.push({ docId: args.docId, what: "defined terms" });
    if (name === "follow_references") facts.reads.push({ docId: args.docId, what: `cross-references of ${String(args.section ?? "")}` });
  }
  if (name === "ledger_report") facts.runsRead.add(typeof args.runId === "string" ? args.runId : "*");
  if (name === "ledger_query") for (const e of r.entries ?? []) if (e.entryId) facts.entriesRead.add(e.entryId);
}

/** Times the answer check may send the agent back before the answer is shown with a note. */
const MAX_REVISIONS = 1;

/** Tool name of a step's tool call, whichever shape the model layer reports. */
function toolName(call: unknown): string | null {
  const c = call as { toolName?: string; payload?: { toolName?: string } };
  return c?.toolName ?? c?.payload?.toolName ?? null;
}

interface LeadTraceState {
  readDocs: Set<string>;
  readActions: string[];
  kbItems: string[];
  kbRegimeCount: number | null;
  quotesFound: number;
  quotesMissing: number;
  ledgerCount: number;
  pastedCount: number;
  whatIfCount: number;
}

function recordLeadToolTrace(
  state: LeadTraceState,
  ctx: LeadContext,
  item: unknown,
  emit: (step: TraceStep) => void,
): void {
  const { name, args, result } = toolOutput(item);
  const r = result as Record<string, any> | undefined;
  if (!name || !r || typeof r !== "object" || r.error) return;
  const docNameOf = (docId: unknown) => {
    if (typeof docId !== "string") return null;
    return ctx.documents.find(d => d.id === docId)?.name ?? null;
  };
  const addAction = (action: string) => {
    if (action && !state.readActions.includes(action)) state.readActions.push(action);
  };

  if (
    name === "document_outline" || name === "read_section" || name === "read_page" ||
    name === "search_document" || name === "find_phrases" || name === "read_definitions" || name === "follow_references"
  ) {
    const docName = docNameOf(args.docId);
    if (docName) state.readDocs.add(docName);
    if (name === "document_outline") addAction("document outline");
    else if (name === "read_section") addAction(typeof r.section === "string" ? r.section : `section ${String(args.section ?? "").trim()}`);
    else if (name === "read_page") addAction(typeof r.pages === "string" ? `page ${r.pages}` : `page ${String(args.page ?? "")}`);
    else if (name === "search_document" && typeof args.query === "string") addAction(`searched "${args.query.slice(0, 40)}"`);
    else if (name === "find_phrases" && Array.isArray(args.phrases)) addAction(`found phrase mentions`);
    else if (name === "read_definitions") addAction("defined terms");
    else if (name === "follow_references") addAction("cross-references");
    const docs = [...state.readDocs];
    const label = docs.length ? `Examined ${joinShort(docs, 2)}` : "Examined document text";
    const detail = state.readActions.length ? `Reviewed ${joinShort(state.readActions, 4)}` : undefined;
    emit(makeTraceStep("lead-read", label, "done", { stage: "lead", ...(detail ? { detail } : {}) }));
    return;
  }

  if (name === "list_regimes" || name === "find_rules" || name === "lookup_provision") {
    if (name === "list_regimes" && Array.isArray(r.regimes)) {
      state.kbRegimeCount = r.regimes.length;
    } else if (name === "lookup_provision" && Array.isArray(r.provisions)) {
      for (const p of r.provisions) if (typeof p?.citation === "string" && !state.kbItems.includes(p.citation)) state.kbItems.push(p.citation);
    } else if (name === "find_rules" && typeof args.query === "string") {
      const q = `"${args.query.slice(0, 40)}"`;
      if (!state.kbItems.includes(q)) state.kbItems.push(q);
    }
    const detail = state.kbItems.length
      ? `Looked up ${joinShort(state.kbItems, 3)}`
      : state.kbRegimeCount !== null
        ? `Checked ${state.kbRegimeCount} available legal ${state.kbRegimeCount === 1 ? "framework" : "frameworks"}`
        : "Reviewed applicable provisions";
    emit(makeTraceStep("lead-kb", "Consulted legal knowledge base", "done", { stage: "lead", detail }));
    return;
  }

  if (name === "verify_quote" && Array.isArray(r.results)) {
    for (const q of r.results) {
      if (q?.found) state.quotesFound++;
      else state.quotesMissing++;
    }
    const total = state.quotesFound + state.quotesMissing;
    if (total > 0) {
      emit(makeTraceStep(
        "lead-quotes",
        `Verified ${state.quotesFound} exact ${state.quotesFound === 1 ? "quote" : "quotes"}`,
        state.quotesMissing > 0 ? "warn" : "done",
        {
          stage: "lead",
          detail: state.quotesMissing > 0
            ? `${state.quotesMissing} proposed ${state.quotesMissing === 1 ? "quote" : "quotes"} did not match verbatim and will not be quoted`
            : "Matched exact wording against the document",
        },
      ));
    }
    return;
  }

  if (name === "ledger_query" || name === "ledger_report") {
    const count = Array.isArray(r.entries) ? r.entries.length : Array.isArray(r.results) ? r.results.length : 0;
    state.ledgerCount = Math.max(state.ledgerCount, count);
    emit(makeTraceStep("lead-ledger", "Reviewed recorded check findings", "done", {
      stage: "lead",
      ...(state.ledgerCount > 0 ? { detail: `Loaded ${state.ledgerCount} recorded ${state.ledgerCount === 1 ? "finding" : "findings"}` } : {}),
    }));
    return;
  }

  if (name === "add_text_document" && typeof r.name === "string") {
    state.pastedCount++;
    emit(makeTraceStep(`lead-pasted-${state.pastedCount}`, `Prepared pasted text (${r.name})`, "done", {
      stage: "documents", detail: "Indexed as a reviewable document",
    }));
    return;
  }

  if (name === "create_hypothetical" && typeof r.name === "string") {
    state.whatIfCount++;
    const editsCount = Array.isArray(args.edits) ? args.edits.length : 1;
    emit(makeTraceStep(`lead-whatif-${state.whatIfCount}`, `Prepared what-if draft (${r.name})`, "done", {
      stage: "documents", detail: `Applied ${editsCount} proposed wording ${editsCount === 1 ? "change" : "changes"}`,
    }));
    return;
  }

  if (name === "track_tasks" && Array.isArray(r.tasks) && r.tasks.length) {
    const tasks = r.tasks as { status: string }[];
    const done = tasks.filter(t => t.status === "done").length;
    const blocked = tasks.filter(t => t.status === "blocked").length;
    const open = tasks.filter(t => t.status === "open").length;
    emit(makeTraceStep(
      "lead-plan",
      `Tracking ${tasks.length} parts of your request`,
      blocked > 0 ? "warn" : open > 0 ? "running" : "done",
      {
        stage: "lead",
        detail: `${done} of ${tasks.length} completed${blocked ? ` · ${blocked} blocked` : ""}`,
      },
    ));
  }
}

/**
 * Answers one user message in a session. Loads the session's documents, profiles new uploads (one cheap call each),
 * replays recent conversation, lets the lead agent work, and stores the exchange. The message itself is kept exactly
 * as written and attached to any compliance check the agent starts.
 */
export async function runLeadAgent(deps: LeadDeps, input: { actorId: string; sessionId: string; message: string;
  /** Facts the app knows that are not in the message (e.g. which upload the user marked as their playbook). */
  notes?: string[];
  /** The approved skill (and its pinned chain) the user picked for this message. */
  skill?: LoadedSkill }): Promise<LeadResult> {
  if (await deps.store.sessionOwner(input.sessionId) !== input.actorId) throw new Error("Session not found");
  const startedAt = deps.startedAt ?? Date.now();
  let traceSteps: TraceStep[] = [...(deps.initialTraceSteps ?? [])];
  const emitTrace = (step: TraceStep) => {
    traceSteps = upsertTraceStep(traceSteps, step);
    deps.onTrace?.(step);
  };
  const [documents, runs, savedLinks, settings] = await Promise.all([
    deps.store.listDocuments(input.sessionId),
    deps.store.listRuns(input.sessionId),
    deps.store.listLinks(input.sessionId),
    deps.store.getSessionSettings(input.sessionId),
  ]);
  // Merge persisted session links, links recorded on earlier runs, and fetched snapshot documents (remembering failures too).
  const linkMap = new Map<string, LinkedDocument>();
  const addLink = (link: LinkedDocument) => {
    const key = linkKey(link.url);
    const prev = linkMap.get(key);
    if (!prev || (prev.status === "failed" && link.status === "fetched")) linkMap.set(key, link);
  };
  for (const link of savedLinks) addLink(link);
  for (const r of runs) for (const link of r.linked ?? []) addLink(link);
  for (const d of documents) if (d.fetched) addLink({ url: d.fetched.url, linkedFrom: d.fetched.linkedFrom,
    status: "fetched", docId: d.id, reason: null, fetchedAt: d.fetched.fetchedAt, sha256: d.fetched.sha256 });
  const links = [...linkMap.values()];
  const { leadUserMessage, userMessageForBrief, pastedDoc } = await saveGiantPasteIfNeeded(
    deps.store, input.sessionId, input.message, documents, emitTrace);

  const ctx: LeadContext = { actorId: input.actorId, sessionId: input.sessionId, catalog: deps.catalog, store: deps.store, documents,
    cards: new Map(), fetcher: deps.fetchReference ?? (url => fetchReference(url)),
    links: { list: links, save: () => deps.store.saveLinks(input.sessionId, links) },
    onTrace: emitTrace,
    userMessage: userMessageForBrief, runsTouched: [], settings };

  const unprofiled = ctx.documents.filter(d => !d.profile && !d.derivedFrom && !d.fetched);
  if (unprofiled.length) {
    emitTrace(makeTraceStep(
      "docs-profile",
      unprofiled.length === 1 ? `Understanding ${unprofiled[0]!.name}` : `Understanding ${unprofiled.length} documents`,
      "running",
      { stage: "documents", detail: "Identifying document type, parties, and governing law" },
    ));
  }
  const profiled = await ensureProfiles(ctx, deps.profiler ?? deps.assessor);
  if (unprofiled.length) {
    const detail = unprofiled.length === 1
      ? [
          unprofiled[0]!.profile?.documentType,
          unprofiled[0]!.profile?.governingLaw ? `governed by ${unprofiled[0]!.profile.governingLaw}` : null,
          unprofiled[0]!.profile?.parties?.length
            ? `${unprofiled[0]!.profile.parties.length} ${unprofiled[0]!.profile.parties.length === 1 ? "party" : "parties"}`
            : null,
        ].filter(Boolean).join(" · ")
      : joinShort(unprofiled.map(d => `${d.name}${d.profile?.documentType ? ` (${d.profile.documentType})` : ""}`), 3);
    emitTrace(makeTraceStep(
      "docs-profile",
      unprofiled.length === 1 ? `Identified ${unprofiled[0]!.name}` : `Identified ${unprofiled.length} documents`,
      "done",
      { stage: "documents", ...(detail ? { detail: withoutBlockRefs(detail) } : {}) },
    ));
  }
  // Tier 1-A: parts of a document the user named ("clause 4") are found in the outline by code before anyone reads them.
  // The knowledge base's law names tell "article 5 of gdpr" (a law) from "clause 5 of the agreement" (the document).
  const knownLaws = await deps.catalog.listRegimes(input.actorId)
    .then(rs => rs.flatMap(r => [r.shortName, r.id.split("-")[0] ?? ""]), () => [] as string[]);
  const appNotes = [...(input.notes ?? []), ...clauseRefNotes(resolveClauseRefs(input.message, ctx.documents, knownLaws))];
  const compactorCall = deps.compactor ?? deps.profiler ?? deps.assessor;
  const workingTokens = deps.compaction?.workingTokens ?? workingContextBudget(deps.leadModel);
  const keepTail = deps.compaction?.keepTail ?? COMPACTION_DEFAULTS.keepTailMessages;
  const syncTriggerTokens = deps.compaction?.syncTriggerTokens ?? Math.floor(workingTokens * COMPACTION_DEFAULTS.syncTriggerRatio);
  const asyncTriggerTokens = deps.compaction?.asyncTriggerTokens ?? COMPACTION_DEFAULTS.asyncTriggerTokens;
  const asyncTriggerMessages = deps.compaction?.asyncTriggerMessages ?? COMPACTION_DEFAULTS.asyncTriggerMessages;
  const reportCompactorUsage = (u: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }) =>
    deps.onAgentStep?.({ ...u, agent: "compactor" });

  const { memory, history, window } = await prepareHistoryWindow(
    deps, input.sessionId, leadUserMessage, compactorCall, emitTrace, keepTail, syncTriggerTokens, reportCompactorUsage);

  // A skill the user picked: the lead hands the work to the skill runner (run_skill) instead of doing it itself.
  if (input.skill) ctx.skillTurn = { loaded: input.skill, state: newSkillRunState(), stopReason: null, ran: false };
  const skillTool = ctx.skillTurn ? createRunSkillTool({ ctx, model: deps.skillModel ?? deps.leadModel, loaded: ctx.skillTurn.loaded,
    compactor: compactorCall, workingTokens: workingContextBudget(deps.skillModel ?? deps.leadModel),
    compliance: { specialistModel: deps.specialistModel, assessor: deps.assessor, onTrace: emitTrace,
      ...(deps.fetchReference ? { fetchReference: deps.fetchReference } : {}), ...(deps.onAgentStep ? { onAgentStep: deps.onAgentStep } : {}),
      ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}) },
    onTrace: emitTrace, ...(deps.onAgentStep ? { onAgentStep: deps.onAgentStep } : {}), ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}) },
    ctx.skillTurn) : null;
  const skillNotes = input.skill ? [`The user picked the skill "${input.skill.root.name}" for this request (${input.skill.root.description}). ` +
    "Do the work it describes by calling run_skill once, with the user's request and any specifics; do not do the skill's work yourself. " +
    "Then hand its results to the writer, including what the skill says the deliverable must contain and every step it did not do."] : [];
  const agent = createLeadAgent(ctx, deps.leadModel, { specialistModel: deps.specialistModel, assessor: deps.assessor,
    onTrace: emitTrace,
    ...(deps.fetchReference ? { fetchReference: deps.fetchReference } : {}), ...(deps.onAgentStep ? { onAgentStep: deps.onAgentStep } : {}),
    ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}) }, runs, [...appNotes, ...[settingsNote(ctx.settings)].filter((n): n is string => !!n), ...skillNotes], { writer: !!deps.writerModel,
    sessionMemory: memory?.summary ?? null, ...(skillTool ? { extraTools: { run_skill: skillTool } } : {}) });

  const toolsCalled: string[] = [];
  const turnFacts: TurnFacts = { quotes: [], lawTexts: [], runsRead: new Set(), entriesRead: new Set(), searches: [], reads: [] };
  /** Tier 1-K: what this answer rests on, from what was actually done (read fresh: a check may have just finished). */
  const coverageNow = async (): Promise<Coverage> => {
    const answerLedger = await ledgerForAnswer(deps.store, input.sessionId, ctx.runsTouched, turnFacts);
    const runsNow = (await Promise.all([...new Set(ctx.runsTouched)].map(id => deps.store.getRun(input.sessionId, id))))
      .filter((r): r is NonNullable<typeof r> => !!r);
    const quoteKeys = new Set([...turnFacts.quotes.map(q => `${q.docId}:${q.text.slice(0, 80)}`),
      ...answerLedger.flatMap(e => e.elements.flatMap(el => el.quotes.map(q => `${q.docId}:${q.start}:${q.end}`)))]);
    const recordedSides = [...new Set(answerLedger.filter(e => e.status !== "superseded")
      .flatMap(e => e.perspective ? [e.perspective] : []))];
    const side = recordedSides.length ? recordedSides.join(", ")
      : runsNow.map(r => r.brief.facts.ourSide).find(Boolean) ?? ctx.settings?.ourSide ?? null;
    return buildCoverage({ documents: ctx.documents, reads: turnFacts.reads, searches: turnFacts.searches, ledger: answerLedger,
      runs: runsNow, quotesVerified: quoteKeys.size, side, notDone: await notDoneFor(ctx),
      regimeNames: Object.fromEntries([...[...ctx.cards.values()].flat().map(c => [c.regimeId, c.regimeName] as const),
        // Playbooks and review standards are read inside the check, not by the lead: their names come from the documents.
        ...ctx.documents.filter(d => d.playbook).map(d => [`playbook:${d.id}`, d.playbook!.title?.trim() || d.name] as const)]) });
  };
  const traceState: LeadTraceState = {
    readDocs: new Set(), readActions: [], kbItems: [], kbRegimeCount: null,
    quotesFound: 0, quotesMissing: 0, ledgerCount: 0, pastedCount: 0, whatIfCount: 0,
  };
  let lastText = "";
  const messages = [...window.replay, { role: "user" as const, content: leadUserMessage }];
  /** What an answer is checked against, read fresh each time (a check may have just recorded results). */
  const sources = async (): Promise<AnswerSources> => ({
    documents: ctx.documents,
    lawTexts: [...ctx.cards.values()].flat().flatMap(c => [c.text, c.parentText ?? "", ...c.linked.map(l => l.text),
      ...c.definitions.map(d => d.text), ...(c.positions ? [c.positions.preferred, c.positions.fallback ?? "", c.positions.unacceptable ?? ""] : [])]),
    userTexts: [input.message, ...history.filter(m => m.role === "user").slice(-10).map(m => m.text)],
    ledger: await deps.store.listLedger(input.sessionId), runsThisTurn: ctx.runsTouched,
    notDone: await notDoneFor(ctx), searches: turnFacts.searches, fullyRead: fullyReadDocuments(ctx.documents, turnFacts.reads),
    lawCitations: [...[...ctx.cards.values()].flat().flatMap(c => [c.citation.label, ...c.linked.map(l => l.citation)]),
      ...turnFacts.lawTexts.map(l => l.citation)],
  });
  // The answer check: one chance to fix what it finds, then the user is told what could not be confirmed.
  let revisions = 0;
  let text = "";
  let leadSteps = 0;
  let taskNudges = 0;
  const maxSteps = deps.maxSteps ?? 20;
  const openTasks = () => (ctx.tasks ?? []).filter(t => t.status === "open");
  // Step guard: near the end, name the parts of the request still open; on the last step, hand over the notes.
  const guard = createStepGuard({ maxSteps,
    contextBudget: { workingTokens, maskAtRatio: 0.55 },
    stateKey: () => `${ctx.runsTouched.length}|${(ctx.tasks ?? []).map(t => t.status).join("")}|${turnFacts.quotes.length}|${(ctx.checkpoints ?? []).length}`,
    decide: view => {
      // Code decides that work is going round in circles; the lead then hands over what was done.
      if (noProgress(ctx)) return { stop: "no progress: a check reported the same state twice" };
      const status = turnStatus(ctx);
      const open = openTasks().length && view.step >= maxSteps - 3
        ? `Parts of the request are still open: ${openTasks().map(t => t.deliverable).join("; ")}. Finish them, or mark them ` +
          "blocked with the reason, before handing over." : null;
      const message = [status, open].filter(Boolean).join("\n\n");
      return message ? { message } : null;
    } });
  // The lead's generate options, kept so the writer can send work back for one more pass with the same tools and state.
  let leadOptions: Record<string, unknown> | null = null;
  try {
    leadOptions = {
      maxSteps,
      prepareStep: guard.prepareStep as never,
      // The lead agent routes, reads and hands notes to the writer; compliance verdicts come from the assessor.
      // Only send DigitalOcean reasoningEffort on models that accept it (omitted automatically on Claude models).
      ...doReasoningOptions(deps.leadModel, ANALYSIS_MODELS.leadReasoning),
      ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
      onStepFinish: (step: any) => {
        leadSteps++;
        for (const call of step.toolCalls ?? []) {
          const name = toolName(call);
          if (name) { toolsCalled.push(name); deps.onTool?.(name); }
        }
        for (const item of step.toolResults ?? []) {
          collectFacts(turnFacts, item);
          recordLeadToolTrace(traceState, ctx, item, emitTrace);
        }
        if (step.text) lastText = step.text;
        deps.onAgentStep?.({ inputTokens: step.usage?.inputTokens ?? 0, outputTokens: step.usage?.outputTokens ?? 0, cachedInputTokens: (step.usage as { cachedInputTokens?: number } | undefined)?.cachedInputTokens ?? 0, agent: "lead", tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
      },
      onIterationComplete: async ({ isFinal, text: draft }: { isFinal: boolean; text: string }) => {
        if (!isFinal) return;
        if (openTasks().length && taskNudges < 1) {
          taskNudges++;
          return { continue: true, feedback: `You have not finished: ${openTasks().map(t => `${t.id} (${t.deliverable})`).join(", ")} ` +
            "is still open. Do it with the cheapest step (continue an existing check, never repeat one), or mark it blocked with the " +
            `reason, then hand over.${turnStatus(ctx) ? `

${turnStatus(ctx)}` : ""}` };
        }
        if (revisions >= MAX_REVISIONS || !draft.trim()) return;
        const found = validateAnswer(draft, await sources());
        // When a writer presents the answer from the facts packet, its own review checks quotes, verdicts and gaps
        // on the real user-facing output; only bounce the lead back here if it drew a compliance conclusion without a check.
        // An unproven "the document has no …" also goes back to the analyst, who can search the whole document.
        const problems = deps.writerModel ? found.filter(p => p.kind === "unrecorded_conclusion" || p.kind === "unproven_absence") : found;
        if (!problems.length) return;
        revisions++;
        return { continue: true, feedback: "Before this answer is shown, the system checked it against the documents and the recorded " +
          `results and found:\n${problems.map(p => `- ${p.detail}`).join("\n")}\nFix these (verify quotes, use the recorded verdicts, ` +
          "or run the check) and give the whole answer again." };
      },
    };
    const result = await agent.generate(messages, leadOptions as never);
    text = lastText || result.text;
  } catch (error) {
    if (!deps.abortSignal?.aborted) throw error;
    text = lastText || "The answer was stopped before it was finished.";
  }
  // The writer presents the analysis; the truth check runs on what it wrote. Without a writer (or if it fails), the
  // analyst's own text is the answer, checked the same way.
  let problems: AnswerProblem[] = [];
  let writer: LeadResult["writer"] = null;
  let presented = false;
  let citations: EvidenceCitation[] | undefined;
  if (deps.writerModel && text.trim() && !deps.abortSignal?.aborted) {
    deps.onWriting?.();
    emitTrace(makeTraceStep("writer", "Drafting response", "running", {
      stage: "writer", detail: "Organizing verified findings, quotes, and citations",
    }));
    try {
      const writeOnce = async (allowSendBack: boolean) => {
        const changes = await proposedRedlines(deps.store, input.sessionId, ctx.redlinesTouched);
        const answerLedger = await ledgerForAnswer(deps.store, input.sessionId, ctx.runsTouched, turnFacts);
        const packet = buildFactsPacket({ userMessage: leadUserMessage, history: history.slice(-4), appNotes: [...appNotes, ...[settingsNote(ctx.settings)].filter((n): n is string => !!n), ...redlineNotes(changes, ctx, answerLedger), ...(input.skill ? [
          `The user picked the skill "${input.skill.root.name}": the deliverables and format it asks for (described in the analyst's notes and the picked skill files) are the format the user chose.`] : [])],
          documents: ctx.documents,
          analystNotes: text, verifiedQuotes: turnFacts.quotes, lawTexts: turnFacts.lawTexts, links, notDone: await notDoneFor(ctx),
          ledger: answerLedger, coverage: coverageText(await coverageNow()) });
        return runWriter({ model: deps.writerModel!, allowSendBack,
          skills: [...(deps.presentationSkills ?? PRESENTATION_SKILLS), ...(input.skill ? skillForWriter(input.skill.root) : [])],
          ...(deps.onToken ? { onToken: deps.onToken } : {}), ...(deps.onAgentStep ? { onAgentStep: deps.onAgentStep } : {}),
          ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}) },
        packet, async draft => {
          const base = await sources();
          return [...validateAnswer(draft, { ...base, lawTexts: [...base.lawTexts, ...turnFacts.lawTexts.map(l => l.text),
            ...changes.map(c => c.insertText).filter(Boolean)] }),
          // Tier 1-G: an explicit, countable format the user asked for. A picked skill's deliverables decide the format instead.
          ...(input.skill ? [] : formatProblems(draft, input.message))];
        });
      };
      // The writer may send work back ONCE (it does so before writing): the lead does only that gap, reusing recorded
      // work, then the writer writes again and cannot send back a second time.
      let written = await writeOnce(!!leadOptions);
      if (written.sendBack && leadOptions && !deps.abortSignal?.aborted) {
        emitTrace(makeTraceStep("writer-sendback", "Completing a missing part before answering", "running", {
          stage: "lead", detail: written.sendBack.what.slice(0, 140) }));
        const more = await agent.generate([...messages, { role: "assistant" as const, content: text },
          { role: "user" as const, content: `Before answering, the writer found a part of the request with no facts: ${written.sendBack.what} ` +
            `(${written.sendBack.why}). Do only that part, with the cheapest step (continue an existing check, never repeat one), ` +
            "then hand over complete notes covering the whole request." }], { ...leadOptions, maxSteps: 8 } as never);
        text = lastText || more.text || text;
        emitTrace(makeTraceStep("writer-sendback", "Completed the missing part", "done", { stage: "lead" }));
        written = await writeOnce(false);
      }
      if (written.text.trim()) {
        text = written.text;
        citations = written.citations;
        problems = written.problems;
        presented = true;
      } else {
        console.warn("[analysis] writer returned empty output; falling back to analyst summary");
      }
      writer = { skills: written.skills, revisions: written.revisions, failed: !written.text.trim(), stopReason: written.stopReason };
      emitTrace(makeTraceStep(
        "writer",
        presented ? "Drafted response" : "Prepared response from analyst findings",
        written.problems.length || !presented ? "warn" : "done",
        {
          stage: "writer",
          detail: !presented
            ? "Fell back to analyst summary"
            : written.problems.length
              ? `Completed with ${written.problems.length} verification ${written.problems.length === 1 ? "note" : "notes"}`
              : "Checked quotes, citations, and recorded results",
        },
      ));
    } catch (error) {
      if (deps.abortSignal?.aborted) throw error;
      console.warn("[analysis] writer failed, falling back to analyst summary:", error);
      writer = { skills: [], revisions: 0, failed: true };
      emitTrace(makeTraceStep("writer", "Prepared response from analyst findings", "warn", {
        stage: "writer", detail: "Fell back to analyst summary",
      }));
    }
  }
  if (!presented && text.trim()) {
    problems = [...validateAnswer(text, await sources()), ...(input.skill ? [] : formatProblems(text, input.message))];
  }
  const disclosed = problems.filter(p => p.kind !== "format");
  if (disclosed.length) text = `${text}\n\n---\nNote from the system: these points could not be confirmed against the documents ` +
    `and recorded results:\n${disclosed.map(p => `- ${p.detail}`).join("\n")}`;
  if (problems.some(p => p.kind === "format")) {
    text += "\n\n> This response did not meet the requested format.";
  }

  const redlines = await deliverRedlines(deps, input.actorId, input.sessionId, ctx);
  if (redlines.length) text = `${text}\n\n---\n${redlines.map(r => `**Suggested changes:** ${r.count} change${r.count === 1 ? "" : "s"} to ${r.docName}` +
    (r.workingCopy ? ` are ready to review and accept in "${r.workingCopy.title}". A Word copy with tracked changes can be downloaded.`
      : " are recorded. A Word copy with tracked changes can be downloaded.")).join("\n")}`;

  // A skill run's audit trail and sources, built by code from what was recorded (never written by a model).
  let auditTrail: AuditTrail | undefined;
  if (ctx.skillTurn?.ran) {
    const turnLedger = await ledgerForAnswer(deps.store, input.sessionId, ctx.runsTouched, turnFacts);
    const changes = await proposedRedlines(deps.store, input.sessionId, ctx.redlinesTouched);
    const root = ctx.skillTurn.loaded.root;
    if (turnLedger.length || changes.length)
      auditTrail = buildAuditTrail(turnLedger, changes, ctx.documents, { skill: { name: root.name, version: root.version }, outcomes: outcomeLabels(root) });
    const runs = (await Promise.all([...new Set(ctx.runsTouched)].map(id => deps.store.getRun(input.sessionId, id)))).filter(Boolean);
    const subjectIds = new Set([...runs.flatMap(r => r!.brief.documents.filter(d => d.role === "subject").map(d => d.docId)), ...changes.map(c => c.docId)]);
    const rulebookIds = new Set(runs.flatMap(r => [r!.brief.playbookDocId, ...r!.brief.documents.filter(d => d.role === "playbook").map(d => d.docId)]).filter(Boolean));
    const sources = sourcesSection({ checked: ctx.documents.filter(d => subjectIds.has(d.id)), rulebooks: ctx.documents.filter(d => rulebookIds.has(d.id)),
      ledger: turnLedger, links: ctx.links.list.filter(l => l.status === "fetched") });
    if (sources) text = `${text}\n\n${sources}`;
  }

  const uniqueRunIds = [...new Set(ctx.runsTouched)];
  const touchedRuns = await Promise.all(uniqueRunIds.map(id => deps.store.getRun(input.sessionId, id)));
  const awaitingScope = touchedRuns.some(r => r?.status === "awaiting_scope_confirmation");
  const touchedLedger = uniqueRunIds.length
    ? (await deps.store.listLedger(input.sessionId)).filter(e => uniqueRunIds.includes(e.runId))
    : [];
  const quoteKeys = new Set<string>();
  for (const q of turnFacts.quotes) quoteKeys.add(`${q.docId}:${q.text.slice(0, 80)}`);
  for (const e of touchedLedger) for (const el of e.elements) for (const q of el.quotes) quoteKeys.add(`${q.docId}:${q.start}:${q.end}`);
  const coverage = await coverageNow();
  const stops = { lead: guard.stopReason({ steps: leadSteps, aborted: !!deps.abortSignal?.aborted }), writer: writer?.stopReason ?? null };
  const finalSteps = finalizeTraceSteps(traceSteps);
  const durationMs = Math.max(0, Date.now() - startedAt);
  const traceSummary = formatTraceSummary({
    rulesChecked: touchedLedger.length,
    quotesVerified: quoteKeys.size,
    stepsCount: finalSteps.length,
    durationMs,
    awaitingScope,
    stopped: stops.lead !== "finished" || (stops.writer !== null && stops.writer !== "finished"),
  });

  // Which skill versions produced this answer (audit): the picked version and every chained one that ran.
  const skill: LeadResult["skill"] = ctx.skillTurn ? { skillId: ctx.skillTurn.loaded.root.skillId, version: ctx.skillTurn.loaded.root.version,
    name: ctx.skillTurn.loaded.root.name, ran: ctx.skillTurn.state.ran.map(x => ({ name: x.name, version: x.version, depth: x.depth })),
    phases: ctx.skillTurn.state.phases, stopReason: ctx.skillTurn.stopReason } : undefined;
  const now = new Date().toISOString();
  await deps.store.appendMessage({
    id: newId("m"), sessionId: input.sessionId, role: "user", text: input.message, createdAt: now,
    ...(pastedDoc ? { pastedDoc } : {}),
  });
  await deps.store.appendMessage({
    id: newId("m"), sessionId: input.sessionId, role: "assistant", text, createdAt: new Date().toISOString(),
    meta: {
      traceSteps: finalSteps, durationMs, traceSummary, coverage,
      ...(citations?.length ? { citations } : {}),
      ...(uniqueRunIds.length ? { runIds: uniqueRunIds } : {}),
      ...(skill ? { skill } : {}), ...(redlines.length ? { redlines } : {}), ...(auditTrail ? { auditTrail } : {}),
    },
  });
  const turnTokens = estimateTokens(leadUserMessage) + estimateTokens(text);
  if (window.uncompacted.length + 2 > keepTail &&
    (window.uncompactedTokens + turnTokens >= asyncTriggerTokens || window.uncompacted.length + 2 >= asyncTriggerMessages)) {
    const bg = compactSessionIfNeeded({
      store: deps.store,
      call: compactorCall,
      sessionId: input.sessionId,
      triggerTokens: asyncTriggerTokens,
      triggerMessages: asyncTriggerMessages,
      keepTail,
      onUsage: reportCompactorUsage,
    }).catch(error => console.warn("[analysis] background compaction failed:", error));
    if (deps.compaction?.awaitBackground) await bg;
  }
  return {
    text, toolsCalled, runIds: uniqueRunIds, profiled: profiled.calls, check: { revisions, problems }, writer, stops,
    traceSteps: finalSteps, durationMs, traceSummary, coverage, ...(skill ? { skill } : {}), ...(redlines.length ? { redlines } : {}),
    intake: analysisIntake(ctx.documents), ...(auditTrail ? { auditTrail } : {}), ...(citations?.length ? { citations } : {}),
  };
}

/** Automatically extracts and indexes large pasted blocks (>3,000 chars) while leaving original message intact for the UI. */
async function saveGiantPasteIfNeeded(
  store: LeadDeps["store"],
  sessionId: string,
  message: string,
  documents: AnalysisDocument[],
  emitTrace: (step: TraceStep) => void,
): Promise<{ leadUserMessage: string; userMessageForBrief: string; pastedDoc: PastedDocMeta | null }> {
  const pasted = extractGiantPaste(message);
  if (!pasted) return { leadUserMessage: message, userMessageForBrief: message, pastedDoc: null };
  const pastedDoc = buildDocument({
    id: newId("doc"),
    sessionId,
    name: `${pasted.title} (${documents.length + 1})`,
    order: (documents.at(-1)?.order ?? documents.length) + 1,
    text: pasted.pastedText,
  });
  await store.saveDocument(pastedDoc);
  documents.push(pastedDoc);
  emitTrace(makeTraceStep("docs-paste", `Prepared ${pastedDoc.name}`, "done", {
    stage: "documents", detail: "Indexed pasted text as a reviewable document",
  }));
  const pastedMeta: PastedDocMeta = {
    docId: pastedDoc.id,
    name: pastedDoc.name,
    instruction: pasted.instruction,
    chars: pasted.pastedText.length,
  };
  const leadUserMessage = `${pasted.instruction}\n\n[Long pasted text (${pasted.pastedText.length} chars) was automatically saved as document ${pastedDoc.id} (${pastedDoc.name}). Read or check it using document tools.]`;
  return { leadUserMessage, userMessageForBrief: pasted.instruction, pastedDoc: pastedMeta };
}

/** Loads persisted session memory + history window and triggers sync safety compaction if uncompacted backlog spikes. */
async function prepareHistoryWindow(
  deps: LeadDeps,
  sessionId: string,
  leadUserMessage: string,
  compactorCall: ModelCall,
  emitTrace: (step: TraceStep) => void,
  keepTail: number,
  syncTriggerTokens: number,
  onUsage: (u: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }) => void,
) {
  let memory = await deps.store.getSessionMemory(sessionId);
  const history = await deps.store.listMessages(sessionId, deps.historyLimit ?? 200);
  const maxHistoryTokens = Math.max(syncTriggerTokens, 2_000);
  let window = buildHistoryWindow({
    messages: history, memory, currentUserMessage: leadUserMessage, maxHistoryTokens, verbatimTail: keepTail,
  });
  if (window.uncompactedTokens >= syncTriggerTokens && window.uncompacted.length > keepTail && !deps.abortSignal?.aborted) {
    emitTrace(makeTraceStep("lead-compact", "Condensing earlier conversation context", "running", { stage: "lead" }));
    const synced = await compactSessionIfNeeded({
      store: deps.store, call: compactorCall, sessionId, force: true, keepTail,
      ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}), onUsage,
    });
    if (synced.compacted && synced.memory) {
      memory = synced.memory;
      window = buildHistoryWindow({
        messages: history, memory, currentUserMessage: leadUserMessage, maxHistoryTokens, verbatimTail: keepTail,
      });
    }
    emitTrace(makeTraceStep("lead-compact", "Condensed earlier conversation context", synced.compacted ? "done" : "warn", { stage: "lead" }));
  }
  return { memory, history, window };
}

/** What the user asked for that this answer does not deliver: open or blocked parts, and work a check left undone. */
async function notDoneFor(ctx: LeadContext): Promise<string[]> {
  const out = (ctx.tasks ?? []).filter(t => t.status !== "done")
    .map(t => `${t.deliverable}: ${t.status === "blocked" ? `blocked (${t.reason})` : "not done"}`);
  out.push(...skillNotDone(ctx.skillTurn));
  for (const runId of new Set(ctx.runsTouched)) {
    const run = await ctx.store.getRun(ctx.sessionId, runId);
    for (const w of run?.openWork ?? []) out.push(`Compliance check: ${w}`);
  }
  return out;
}

/** The recorded results this answer is about: runs started or continued now, and results the agent read this turn. */
async function ledgerForAnswer(store: AnalysisStore, sessionId: string, runsTouched: string[], facts: TurnFacts) {
  const all = await store.listLedger(sessionId);
  if (facts.runsRead.has("*")) return all;
  const runs = new Set([...runsTouched, ...facts.runsRead]);
  return all.filter(e => runs.has(e.runId) || facts.entriesRead.has(e.id));
}

/** The changes still proposed on the documents this message touched. */
async function proposedRedlines(store: AnalysisStore, sessionId: string, touched: Set<string> | undefined): Promise<Redline[]> {
  if (!touched?.size) return [];
  return (await store.listRedlines(sessionId)).filter(r => touched.has(r.docId) && r.status === "proposed");
}

/** What the writer is told about the changes: exact count, ids, clauses, wording and reasons (code builds the DOCX). */
function redlineNotes(changes: Redline[], ctx: LeadContext, ledger: { id: string; citationLabel: string }[] = []): string[] {
  if (!changes.length) return [];
  const citeOf = new Map(ledger.map(e => [e.id, e.citationLabel]));
  const byDoc = new Map<string, Redline[]>();
  for (const c of changes) byDoc.set(c.docId, [...(byDoc.get(c.docId) ?? []), c]);
  return [...byDoc].map(([docId, list]) => {
    const shown = list.slice(0, 80);
    const omitted = list.length - shown.length;
    return `Suggested changes to ${ctx.documents.find(d => d.id === docId)?.name ?? docId} ` +
      `(EXACT COUNT: ${list.length} proposed change${list.length === 1 ? "" : "s"}; the full marked-up Word/HTML document is delivered separately, ` +
      "so report this exact count, reconcile every listed change with its clause and finding, and ensure every summary matches the exact inserted/deleted wording below):\n" +
      shown.map(c => {
        const linked = c.ledgerEntryIds.map(id => citeOf.get(id)).filter((x): x is string => !!x);
        return `- [${c.id}] clause ${c.clauseRef} (${c.kind}${linked.length ? `; linked findings: ${linked.join("; ")}` : ""}): ` +
          `${c.deleteText ? `delete "${c.deleteText.slice(0, 1_200)}"` : ""}` +
          `${c.deleteText && c.insertText ? ", " : ""}${c.insertText ? `insert "${c.insertText.slice(0, 1_500)}"` : ""} ` +
          `(reason: ${c.reason.slice(0, 600)})`;
      }).join("\n") +
      (omitted > 0 ? `\n- (${omitted} additional proposed change${omitted === 1 ? "" : "s"} omitted for length)` : "");
  });
}

/** For each document with changes: a working copy for the app's editor (when the app provides one) and the count. */
async function deliverRedlines(deps: LeadDeps, actorId: string, sessionId: string, ctx: LeadContext): Promise<NonNullable<LeadResult["redlines"]>> {
  const changes = await proposedRedlines(deps.store, sessionId, ctx.redlinesTouched);
  const out: NonNullable<LeadResult["redlines"]> = [];
  for (const docId of new Set(changes.map(c => c.docId))) {
    const doc = ctx.documents.find(d => d.id === docId);
    if (!doc) continue;
    const list = changes.filter(c => c.docId === docId);
    let workingCopy: { fileId: string; title: string } | null = null;
    if (deps.saveWorkingCopy) {
      try {
        workingCopy = await deps.saveWorkingCopy(actorId, { title: `${doc.name.replace(/\.[a-z0-9]{2,5}$/i, "")} - suggested changes`, text: doc.text,
          suggestions: list.map(c => ({ ...editorSuggestion(doc.text, c), comment: `Clause ${c.clauseRef}: ${c.reason}` })) });
      } catch (error) {
        console.error("[analysis] working copy could not be saved:", error);
      }
    }
    out.push({ docId, docName: doc.name, count: list.length, workingCopy });
  }
  return out;
}

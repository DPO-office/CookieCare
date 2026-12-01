import type { MastraModelConfig } from "@mastra/core/llm";
import { createLeadAgent } from "../agents/lead-agent.js";
import type { RuleCatalog } from "../catalog.js";
import { newId } from "../schemas/common.js";
import type { LinkedDocument } from "../schemas/ledger.js";
import type { TraceStep } from "../schemas/trace.js";
import { finalizeTraceSteps, formatTraceSummary, joinShort, makeTraceStep, upsertTraceStep } from "../schemas/trace.js";
import type { ComplianceDeps } from "../specialists/compliance/run-compliance-check.js";
import type { AnalysisStore } from "../storage.js";
import { linkKey } from "../tools/document-tools.js";
import type { LeadContext } from "../tools/lead-tools.js";
import type { ModelCall } from "../utils/assess.js";
import { fetchReference } from "../utils/fetch-reference.js";
import type { FetchResult } from "../utils/fetch-reference.js";
import { ensureProfiles } from "../utils/profile.js";
import { validateAnswer } from "../utils/validate-answer.js";
import type { PresentationSkill } from "../skills/presentation/index.js";
import { PRESENTATION_SKILLS } from "../skills/presentation/index.js";
import { buildFactsPacket } from "../utils/facts-packet.js";
import type { PacketInput } from "../utils/facts-packet.js";
import { runWriter } from "./run-writer.js";
import { createStepGuard } from "../utils/step-guard.js";
import type { AnswerProblem, AnswerSources } from "../utils/validate-answer.js";

export interface LeadDeps {
  store: AnalysisStore;
  catalog: RuleCatalog;
  leadModel: MastraModelConfig;
  specialistModel: MastraModelConfig;
  /** Assessor, Locator, Verifier and profiler calls. */
  assessor: ModelCall;
  fetchReference?: (url: string) => Promise<FetchResult>;
  /** Lead-agent tool rounds for one message. */
  maxSteps?: number;
  /** Earlier messages replayed to the agent (the ledger holds the findings themselves). */
  historyLimit?: number;
  /** Every agent step of the lead and of any specialist it calls, for cost tracking and caps. */
  onAgentStep?: (usage: { inputTokens: number; outputTokens: number; agent?: string; tools?: string[] }) => void;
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
}

/** A finished tool call as a step reports it: name, input and output, whichever shape the model layer uses. */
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
}

function collectFacts(facts: TurnFacts, item: unknown): void {
  const { name, args, result } = toolOutput(item);
  const r = result as Record<string, any> | undefined;
  if (!r || typeof r !== "object" || r.error) return;
  if (name === "verify_quote")
    for (const q of r.results ?? []) if (q.found) facts.quotes.push({ docId: q.docId, text: q.exactWording, page: q.page ?? null, section: q.section ?? null });
  if (name === "lookup_provision")
    for (const p of r.provisions ?? []) {
      facts.lawTexts.push({ citation: p.citation, text: p.text });
      if (p.leadIn) facts.lawTexts.push({ citation: `${p.citation} (lead-in)`, text: p.leadIn });
      for (const w of p.readWith ?? []) facts.lawTexts.push({ citation: w.citation, text: w.text });
      for (const d of p.definitions ?? []) facts.lawTexts.push({ citation: `definition of ${d.term}`, text: d.text });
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
  notes?: string[] }): Promise<LeadResult> {
  if (await deps.store.sessionOwner(input.sessionId) !== input.actorId) throw new Error("Session not found");
  const startedAt = deps.startedAt ?? Date.now();
  let traceSteps: TraceStep[] = [...(deps.initialTraceSteps ?? [])];
  const emitTrace = (step: TraceStep) => {
    traceSteps = upsertTraceStep(traceSteps, step);
    deps.onTrace?.(step);
  };
  const [documents, runs, savedLinks] = await Promise.all([
    deps.store.listDocuments(input.sessionId),
    deps.store.listRuns(input.sessionId),
    deps.store.listLinks(input.sessionId),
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
  const ctx: LeadContext = { actorId: input.actorId, sessionId: input.sessionId, catalog: deps.catalog, store: deps.store, documents,
    cards: new Map(), fetcher: deps.fetchReference ?? (url => fetchReference(url)),
    links: { list: links, save: () => deps.store.saveLinks(input.sessionId, links) },
    onTrace: emitTrace,
    userMessage: input.message, runsTouched: [] };

  const unprofiled = ctx.documents.filter(d => !d.profile && !d.derivedFrom && !d.fetched);
  if (unprofiled.length) {
    emitTrace(makeTraceStep(
      "docs-profile",
      unprofiled.length === 1 ? `Understanding ${unprofiled[0]!.name}` : `Understanding ${unprofiled.length} documents`,
      "running",
      { stage: "documents", detail: "Identifying document type, parties, and governing law" },
    ));
  }
  const profiled = await ensureProfiles(ctx, deps.assessor);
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
      { stage: "documents", ...(detail ? { detail } : {}) },
    ));
  }
  const history = await deps.store.listMessages(input.sessionId, deps.historyLimit ?? 20);
  const agent = createLeadAgent(ctx, deps.leadModel, { specialistModel: deps.specialistModel, assessor: deps.assessor,
    onTrace: emitTrace,
    ...(deps.fetchReference ? { fetchReference: deps.fetchReference } : {}), ...(deps.onAgentStep ? { onAgentStep: deps.onAgentStep } : {}),
    ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}) }, runs, input.notes ?? [], { writer: !!deps.writerModel });

  const toolsCalled: string[] = [];
  const turnFacts: TurnFacts = { quotes: [], lawTexts: [], runsRead: new Set(), entriesRead: new Set() };
  const traceState: LeadTraceState = {
    readDocs: new Set(), readActions: [], kbItems: [], kbRegimeCount: null,
    quotesFound: 0, quotesMissing: 0, ledgerCount: 0, pastedCount: 0, whatIfCount: 0,
  };
  let lastText = "";
  const messages = [...history.map(m => m.role === "user" ? { role: "user" as const, content: m.text } : { role: "assistant" as const, content: m.text }),
    { role: "user" as const, content: input.message }];
  /** What an answer is checked against, read fresh each time (a check may have just recorded results). */
  const sources = async (): Promise<AnswerSources> => ({
    documents: ctx.documents,
    lawTexts: [...ctx.cards.values()].flat().flatMap(c => [c.text, c.parentText ?? "", ...c.linked.map(l => l.text),
      ...c.definitions.map(d => d.text), ...(c.positions ? [c.positions.preferred, c.positions.fallback ?? "", c.positions.unacceptable ?? ""] : [])]),
    userTexts: [input.message, ...history.filter(m => m.role === "user").map(m => m.text)],
    ledger: await deps.store.listLedger(input.sessionId), runsThisTurn: ctx.runsTouched,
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
    stateKey: () => `${ctx.runsTouched.length}|${(ctx.tasks ?? []).map(t => t.status).join("")}|${turnFacts.quotes.length}`,
    decide: view => openTasks().length && view.step >= maxSteps - 3
      ? { message: `Parts of the request are still open: ${openTasks().map(t => t.deliverable).join("; ")}. Finish them, or mark them ` +
        "blocked with the reason, before handing over." } : null });
  try {
    const result = await agent.generate(messages, {
      maxSteps,
      prepareStep: guard.prepareStep as never,
      ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}),
      onStepFinish: step => {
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
        deps.onAgentStep?.({ inputTokens: step.usage?.inputTokens ?? 0, outputTokens: step.usage?.outputTokens ?? 0, agent: "lead", tools: (step.toolCalls ?? []).map((c: any) => c?.toolName ?? c?.payload?.toolName).filter(Boolean) });
      },
      onIterationComplete: async ({ isFinal, text: draft }) => {
        if (!isFinal) return;
        if (openTasks().length && taskNudges < 1) {
          taskNudges++;
          return { continue: true, feedback: `You have not finished: ${openTasks().map(t => `${t.id} (${t.deliverable})`).join(", ")} ` +
            "is still open. Do it, or mark it blocked with the reason, then hand over." };
        }
        if (revisions >= MAX_REVISIONS || !draft.trim()) return;
        const problems = validateAnswer(draft, await sources());
        if (!problems.length) return;
        revisions++;
        return { continue: true, feedback: "Before this answer is shown, the system checked it against the documents and the recorded " +
          `results and found:\n${problems.map(p => `- ${p.detail}`).join("\n")}\nFix these (verify quotes, use the recorded verdicts, ` +
          "or run the check) and give the whole answer again." };
      },
    });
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
  if (deps.writerModel && text.trim() && !deps.abortSignal?.aborted) {
    deps.onWriting?.();
    emitTrace(makeTraceStep("writer", "Drafting response", "running", {
      stage: "writer", detail: "Organizing verified findings, quotes, and citations",
    }));
    try {
      const packet = buildFactsPacket({ userMessage: input.message, history, appNotes: input.notes ?? [], documents: ctx.documents,
        analystNotes: text, verifiedQuotes: turnFacts.quotes, lawTexts: turnFacts.lawTexts, links, notDone: await notDoneFor(ctx),
        ledger: await ledgerForAnswer(deps.store, input.sessionId, ctx.runsTouched, turnFacts) });
      const written = await runWriter({ model: deps.writerModel, skills: deps.presentationSkills ?? PRESENTATION_SKILLS,
        ...(deps.onToken ? { onToken: deps.onToken } : {}), ...(deps.onAgentStep ? { onAgentStep: deps.onAgentStep } : {}),
        ...(deps.abortSignal ? { abortSignal: deps.abortSignal } : {}) },
      packet, async draft => {
        const base = await sources();
        return validateAnswer(draft, { ...base, lawTexts: [...base.lawTexts, ...turnFacts.lawTexts.map(l => l.text)] });
      });
      if (written.text.trim()) {
        text = written.text;
        problems = written.problems;
        presented = true;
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
      writer = { skills: [], revisions: 0, failed: true };
      emitTrace(makeTraceStep("writer", "Prepared response from analyst findings", "warn", {
        stage: "writer", detail: "Fell back to analyst summary",
      }));
    }
  }
  if (!presented) problems = text.trim() ? validateAnswer(text, await sources()) : [];
  if (problems.length) text = `${text}\n\n---\nNote from the system: these points could not be confirmed against the documents ` +
    `and recorded results:\n${problems.map(p => `- ${p.detail}`).join("\n")}`;

  const uniqueRunIds = [...new Set(ctx.runsTouched)];
  const touchedRuns = await Promise.all(uniqueRunIds.map(id => deps.store.getRun(input.sessionId, id)));
  const awaitingScope = touchedRuns.some(r => r?.status === "awaiting_scope_confirmation");
  const touchedLedger = uniqueRunIds.length
    ? (await deps.store.listLedger(input.sessionId)).filter(e => uniqueRunIds.includes(e.runId))
    : [];
  const quoteKeys = new Set<string>();
  for (const q of turnFacts.quotes) quoteKeys.add(`${q.docId}:${q.text.slice(0, 80)}`);
  for (const e of touchedLedger) for (const el of e.elements) for (const q of el.quotes) quoteKeys.add(`${q.docId}:${q.start}:${q.end}`);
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

  const now = new Date().toISOString();
  await deps.store.appendMessage({ id: newId("m"), sessionId: input.sessionId, role: "user", text: input.message, createdAt: now });
  await deps.store.appendMessage({
    id: newId("m"), sessionId: input.sessionId, role: "assistant", text, createdAt: new Date().toISOString(),
    meta: { traceSteps: finalSteps, durationMs, traceSummary },
  });
  return {
    text, toolsCalled, runIds: uniqueRunIds, profiled: profiled.calls, check: { revisions, problems }, writer, stops,
    traceSteps: finalSteps, durationMs, traceSummary,
  };
}

/** What the user asked for that this answer does not deliver: open or blocked parts, and work a check left undone. */
async function notDoneFor(ctx: LeadContext): Promise<string[]> {
  const out = (ctx.tasks ?? []).filter(t => t.status !== "done")
    .map(t => `${t.deliverable}: ${t.status === "blocked" ? `blocked (${t.reason})` : "not done"}`);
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

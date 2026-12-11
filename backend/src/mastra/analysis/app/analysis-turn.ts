import type { MastraModelConfig } from "@mastra/core/llm";
import type { RuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import type { LeadResult } from "../lead/run-lead-agent.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import type { RedlineDelivery, TraceMeta, TraceStep } from "../schemas/trace.js";
import { makeTraceStep, upsertTraceStep } from "../schemas/trace.js";
import type { AnalysisStore, SessionSettings } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { analysisIntake } from "../utils/intake.js";
import { resolveSectionCitation } from "../utils/section-citations.js";
import { applyResolvedOverlay } from "../tools/pending-actions.js";
import type { LoadedSkill } from "../specialists/skill/run-skill.js";
import type { DriveFiles, ReadUpload } from "../tools/drive-tools.js";
import { isWordFile, readTrackedChanges } from "../utils/tracked-changes.js";
import type { ConnectedApps } from "../tools/app-tools.js";

/**
 * The bridge between the existing Analyze screen and the lead agent. The screen keeps its request and result shapes
 * (POST /api/analysis/run → job → { sessionId, renderedOutput, findings }); this turns one such request into one
 * lead-agent turn. Selected only when ANALYSIS_ENGINE=mastra (see services/jobs/handlers/analysis-handler.ts).
 */

/** What the Analyze screen sends (modules/analysis/api/schema.ts). */
export interface AnalysisTurnRequest {
  instruction: string;
  documentIds?: string[];
  sessionId?: string;
  documentRoles?: Record<string, "target" | "reference">;
  settings?: Pick<SessionSettings, "ourSide" | "ourRole" | "country" | "strictness" | "playbookDocId">;
  /** A skill the user picked; the skill runner (S1) uses its approved version. */
  skillId?: string;
}

/** A marked-up copy for the app's editor: the analysed text and each change as a suggestion the editor can apply. */
export interface WorkingCopyInput { title: string; text: string; suggestions: { originalText: string; proposedText: string; comment: string }[] }

/** One stored upload, as the files table holds it. */
export interface StoredFile {
  title: string;
  mimeType: string | null;
  /** The original upload, when kept. */
  buffer: Buffer | null;
  /** Text saved instead of a file (drafts, pasted text). */
  text: string | null;
  /** Where the original can be opened (a Google Drive link for an imported file), when known. */
  sourceUrl?: string | null;
}

export interface AnalysisTurnServices {
  store: AnalysisStore;
  catalog: RuleCatalog;
  leadModel: MastraModelConfig;
  specialistModel: MastraModelConfig;
  /** Runs user-selected skills (defaults to leadModel if omitted). */
  skillModel?: MastraModelConfig;
  /** Presents every answer; omit to show the lead agent's own text. */
  writerModel?: MastraModelConfig;
  assessor: ModelCall;
  /** Fast model call for document profiling (defaults to assessor if omitted). */
  profiler?: ModelCall;
  /** Fast model call for cross-turn and skill compaction (defaults to profiler ?? assessor if omitted). */
  compactor?: ModelCall;
  /** Reads one upload the user may see; null when it does not exist or is not theirs. */
  loadFile: (userId: string, fileId: string) => Promise<StoredFile | null>;
  extract: (buffer: Buffer, mimeType: string) => Promise<{ text: string; pageBreaks?: number[];
    links?: { url: string; page: number; anchorText: string }[] }>;
  /** Saves the marked-up copy of a document as a new document of the user's, with each change as a pending suggestion. */
  saveWorkingCopy?: (userId: string, copy: WorkingCopyInput) => Promise<{ fileId: string; title: string }>;
  /** The approved version (and pinned chain) of a skill the user may use; throws when it cannot be used. */
  loadSkill?: (userId: string, skillId: string) => Promise<LoadedSkill>;
  /** The user's connected Google Drive, so a file named in the message can be found and added; omitted when off. */
  driveFiles?: DriveFiles;
  /** The user's connected apps (approved MCP servers); omitted when connectors are off. */
  connectedApps?: ConnectedApps;
}

/** The job result the Analyze screen reads (frontend/src/features/analyze/api/analysisJobs.ts). */
export interface AnalysisTurnResult {
  status: "completed";
  engine: "mastra";
  sessionId: string;
  /** Short AI-generated title for a new session (shown in history & report header). */
  title?: string;
  renderedOutput: string;
  findings: { findingId: string; kind: string; category: string; status: string; claim: string;
    evidence: { quotedText: string }[] }[];
  toolsCalled: string[];
  runIds: string[];
  check: LeadResult["check"];
  writer: LeadResult["writer"];
  traceSteps: TraceStep[];
  durationMs: number;
  traceSummary: string;
  /** Suggested changes made in this turn (download and the working copy for the editor). */
  redlines?: RedlineDelivery[];
  skill?: TraceMeta["skill"];
  auditTrail?: TraceMeta["auditTrail"];
  /** What the answer rests on, built by code (shown above the answer). */
  coverage?: TraceMeta["coverage"];
  citations?: TraceMeta["citations"];
  intake: ReturnType<typeof analysisIntake>;
  settings: SessionSettings;
  /** A file the user named was not found in Drive: the screen offers the Drive picker with this search. */
  drivePick?: { query: string };
  /** External write/create/edit/delete actions awaiting explicit user approval. */
  pendingActions?: TraceMeta["pendingActions"];
}

export interface AnalysisTurnHooks {
  progress?: (percent: number, message: string) => void | Promise<void>;
  /** Pieces of the answer while it is written (sent to the screen as live text). */
  onToken?: (delta: string) => void;
  /** Structured verified work steps shown in the live thinking timeline. */
  onStep?: (step: TraceStep) => void;
  abortSignal?: AbortSignal;
}

/** Progress lines shown under the chat while the agent works. */
const TOOL_PROGRESS: Record<string, string> = {
  documents_list: "Looking at the documents…", document_outline: "Reading the document outline…",
  read_section: "Reading the document…", read_page: "Reading the document…", search_document: "Searching the document…",
  find_phrases: "Searching the document…", read_definitions: "Reading the definitions…", follow_references: "Following cross-references…",
  fetch_reference: "Fetching a linked document…", list_regimes: "Checking the knowledge base…", find_rules: "Searching the law…",
  lookup_provision: "Reading the law…", verify_quote: "Checking quotes against the document…", ledger_query: "Reading earlier results…",
  ledger_report: "Writing the report…", create_hypothetical: "Preparing the what-if version…", add_text_document: "Adding the pasted text…",
  run_compliance_check: "Running the compliance check (this can take a few minutes)…",
  continue_compliance_check: "Continuing the compliance check…",
  run_review: "Reviewing the document against a standard (this can take a few minutes)…",
  propose_redline: "Drafting a suggested change…",
  find_drive_files: "Searching your Google Drive…", add_drive_file: "Importing from Google Drive…",
};

const TITLE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
  additionalProperties: false,
};

async function generateSessionTitle(
  call: ModelCall,
  instruction: string,
  docNames: string[],
  skillName: string | null
): Promise<string | undefined> {
  const trimmed = instruction.trim();
  if (!trimmed) return undefined;
  const parts = [
    `User prompt: ${trimmed.slice(0, 500)}`,
    docNames.length ? `Attached documents: ${docNames.slice(0, 5).join(", ")}` : null,
    skillName ? `Selected skill: ${skillName}` : null,
  ].filter(Boolean);
  try {
    const res = await call({
      system:
        "Generate a crisp 3 to 5 word topic title describing the legal domain or task of this chat session. " +
        "Never copy or repeat the user's raw sentence or greeting. " +
        "Return plain text only — no quotes, no markdown, no question marks, no trailing period. " +
        "Examples: 'Broadcore MSA Redline Review', 'GDPR Article 28 DPA Audit', 'Available LORA Capabilities', 'NDA Confidentiality Review'.",
      prompt: parts.join("\n"),
      schema: TITLE_SCHEMA,
    });
    const parsed = JSON.parse(res.text) as { title?: unknown };
    const clean = String(parsed.title ?? "")
      .replace(/[\r\n]+/g, " ")
      .replace(/^["'`\s#*-]+|["'`\s.?!]+$/g, "")
      .trim()
      .slice(0, 80);
    return clean || undefined;
  } catch (err) {
    console.warn("[analysis] session title generation failed:", (err as Error)?.message ?? err);
    return undefined;
  }
}

export async function runAnalysisTurn(services: AnalysisTurnServices, userId: string, request: AnalysisTurnRequest,
  hooks: AnalysisTurnHooks = {}): Promise<AnalysisTurnResult> {
  const { store } = services;
  const startedAt = Date.now();
  /** An upload's text, read the same way for attached files and for files the agent adds from Drive. */
  const readUpload: ReadUpload = async (owner, fileId) => {
    const file = await services.loadFile(owner, fileId);
    if (!file) return null;
    const extracted = file.buffer && file.mimeType ? await services.extract(file.buffer, file.mimeType) : { text: file.text ?? "" };
    // Word files: the other side's tracked changes and comments, read separately (never fails: no list on any problem).
    const trackedChanges = isWordFile(file.mimeType, file.title) ? await readTrackedChanges(file.buffer) : [];
    return { name: file.title || fileId, mimeType: file.mimeType, text: extracted.text,
      ...(extracted.pageBreaks ? { pageBreaks: extracted.pageBreaks } : {}), ...(extracted.links ? { links: extracted.links } : {}),
      ...(trackedChanges.length ? { trackedChanges } : {}), ...(file.sourceUrl ? { sourceUrl: file.sourceUrl } : {}) };
  };
  const progress = hooks.progress ?? (() => {});
  const abortSignal = hooks.abortSignal;
  let preSteps: TraceStep[] = [];
  const emitPreStep = (step: TraceStep) => {
    preSteps = upsertTraceStep(preSteps, step);
    hooks.onStep?.(step);
  };
  // A session id from the old engine, or one that is not this user's, starts a new conversation.
  const isExistingSession = Boolean(request.sessionId && await store.sessionOwner(request.sessionId) === userId);
  const sessionId = isExistingSession ? request.sessionId! : await store.createSession(userId);

  const existing = await store.listDocuments(sessionId);
  const known = new Set(existing.map(d => d.id));
  const names = new Map(existing.map(d => [d.id, d.name]));
  const newFileIds = (request.documentIds ?? []).filter(id => !known.has(id));
  let order = existing.length;
  if (newFileIds.length) {
    await progress(15, "Reading documents…");
    emitPreStep(makeTraceStep(
      "docs-load",
      newFileIds.length === 1 ? "Reading uploaded document" : `Reading ${newFileIds.length} uploaded documents`,
      "running",
      { stage: "documents", detail: "Extracting text, sections, pages, and links" },
    ));
    const loaded: { name: string; pages: number; links: number; warnings: string[] }[] = [];
    for (const fileId of newFileIds) {
      const upload = await readUpload(userId, fileId);
      if (!upload) throw new Error(`Document not found: ${fileId}`);
      const doc = buildDocument({ id: fileId, sessionId, name: upload.name, order: ++order, text: upload.text,
        ...(upload.pageBreaks ? { pageBreaks: upload.pageBreaks } : {}), ...(upload.links ? { links: upload.links } : {}) });
      doc.sourceMimeType = upload.mimeType;
      if (upload.trackedChanges?.length) doc.trackedChanges = upload.trackedChanges;
      if (upload.sourceUrl) doc.sourceUrl = upload.sourceUrl;
      await store.saveDocument(doc);
      known.add(fileId);
      names.set(fileId, doc.name);
      loaded.push({ name: doc.name, pages: doc.pageBreaks.length, links: (doc.links ?? []).length, warnings: doc.warnings });
    }
    const totalPages = loaded.reduce((n, d) => n + d.pages, 0);
    const totalLinks = loaded.reduce((n, d) => n + d.links, 0);
    const allWarnings = loaded.flatMap(d => d.warnings);
    const detailParts = [
      totalPages > 0 ? `${totalPages} ${totalPages === 1 ? "page" : "pages"}` : null,
      totalLinks > 0 ? `${totalLinks} linked ${totalLinks === 1 ? "URL" : "URLs"} found` : null,
      allWarnings.length ? allWarnings[0] : null,
    ].filter((x): x is string => !!x);
    emitPreStep(makeTraceStep(
      "docs-load",
      loaded.length === 1 ? `Read ${loaded[0]!.name}` : `Read ${loaded.length} documents`,
      allWarnings.length ? "warn" : "done",
      { stage: "documents", detail: detailParts.join(" · ") || "Indexed sections and clauses" },
    ));
  }

  const referenceIds = Object.entries(request.documentRoles ?? {}).filter(([id, role]) => role === "reference" && names.has(id));
  const settings = request.settings ?? {};
  const playbook = settings.playbookDocId;
  if (playbook && !names.has(playbook)) throw new Error("The playbook must be a document in this analysis session.");
  if (Object.keys(settings).length || playbook !== undefined) {
    await store.saveSessionSettings(sessionId, { ...settings, playbookDocId: playbook, setBy: "user", updatedAt: new Date().toISOString() });
  }
  const notes = referenceIds
    .map(([id]) => `${id} (${names.get(id)}) was marked by the user as a reference document (such as their playbook or template), ` +
      "not a document to check.");
  // A skill the user picked: only its approved version runs. If it cannot be used, the user is told why.
  let skill: LoadedSkill | null = null;
  if (request.skillId && services.loadSkill) {
    try { skill = await services.loadSkill(userId, request.skillId); }
    catch (error) {
      notes.push(`The user picked a skill for this request, but it cannot be used: ${String((error as Error)?.message ?? error).slice(0, 200)}. ` +
        "Tell the user this, and answer without the skill only if the request can be answered without it.");
    }
  }

  await progress(30, "Thinking…");
  let lastMessage = "";
  const titleCaller = !isExistingSession ? (services.compactor ?? services.profiler) : undefined;
  const titlePromise = titleCaller
    ? generateSessionTitle(titleCaller, request.instruction, [...names.values()], skill?.root.name ?? null)
    : Promise.resolve(undefined);
  const [result, generatedTitle] = await Promise.all([
    runLeadAgent({ store, catalog: services.catalog, leadModel: services.leadModel,
      specialistModel: services.specialistModel, assessor: services.assessor,
      ...(services.skillModel ? { skillModel: services.skillModel } : {}),
      ...(services.profiler ? { profiler: services.profiler } : {}),
      ...(services.compactor ? { compactor: services.compactor } : {}),
      startedAt,
      initialTraceSteps: preSteps,
      ...(hooks.onStep ? { onTrace: hooks.onStep } : {}),
      onTool: tool => {
        const message = TOOL_PROGRESS[tool] ?? (tool.startsWith("app_") ? "Asking a connected app…" : undefined);
        if (message && message !== lastMessage) { lastMessage = message; void progress(50, message); }
      },
      ...(services.writerModel ? { writerModel: services.writerModel, onWriting: () => { void progress(85, "Writing the report…"); } } : {}),
      ...(services.saveWorkingCopy ? { saveWorkingCopy: services.saveWorkingCopy } : {}),
      ...(services.driveFiles ? { driveFiles: services.driveFiles, readUpload } : {}),
      ...(services.connectedApps ? { connectedApps: services.connectedApps } : {}),
      ...(hooks.onToken ? { onToken: hooks.onToken } : {}),
      ...(abortSignal ? { abortSignal } : {}) },
    { actorId: userId, sessionId, message: request.instruction, notes, ...(skill ? { skill } : {}) }),
    titlePromise,
  ]);

  const entries = result.runIds.length
    ? (await store.listLedger(sessionId)).filter(e => result.runIds.includes(e.runId)) : [];
  return { status: "completed", engine: "mastra", sessionId, ...(generatedTitle ? { title: generatedTitle } : {}),
    renderedOutput: result.text, findings: entries.map(toFinding),
    toolsCalled: result.toolsCalled, runIds: result.runIds, check: result.check, writer: result.writer,
    ...(result.redlines ? { redlines: result.redlines } : {}), ...(result.skill ? { skill: result.skill } : {}),
    ...(result.auditTrail ? { auditTrail: result.auditTrail } : {}),
    traceSteps: result.traceSteps, durationMs: result.durationMs, traceSummary: result.traceSummary, coverage: result.coverage,
    citations: result.citations, intake: result.intake, settings: await store.getSessionSettings(sessionId),
    ...(result.drivePick ? { drivePick: result.drivePick } : {}),
    ...(result.pendingActions?.length ? { pendingActions: result.pendingActions } : {}) };
}

function toFinding(e: LedgerEntry): AnalysisTurnResult["findings"][number] {
  return { findingId: e.id, kind: e.ruleSource, category: e.citationLabel, status: e.verdict, claim: e.reasoning,
    evidence: e.elements.flatMap(el => el.quotes.map(q => ({ quotedText: q.text }))) };
}

/** The conversation of a session in the shape the screen restores from history (GET /api/analysis/session/:id). */
export async function analysisSessionSnapshot(store: AnalysisStore, userId: string, sessionId: string) {
  if (await store.sessionOwner(sessionId) !== userId) return null;
  const messages = await store.listMessages(sessionId, 200);
  const documents = await (store.listIntakeInputs?.(sessionId) ?? store.listDocuments(sessionId));
  const last = [...messages].reverse().find(m => m.role === "assistant");
  return {
    success: true,
    sessionId,
    findings: [],
    intake: analysisIntake(documents),
    settings: await store.getSessionSettings(sessionId),
    renderedOutput: last?.text ?? "",
    conversation: {
      turns: messages.map(m => ({
        role: m.role === "user" ? "user" as const : "model" as const,
        text: m.text,
        ...(m.meta ? {
          traceSteps: m.meta.traceSteps,
          durationMs: m.meta.durationMs,
          traceSummary: m.meta.traceSummary,
          ...(m.meta.redlines ? { redlines: m.meta.redlines } : {}),
          ...(m.meta.auditTrail ? { auditTrail: m.meta.auditTrail } : {}),
          ...(m.meta.coverage ? { coverage: m.meta.coverage } : {}),
          ...(m.meta.citations?.length ? { citations: m.meta.citations } : {}),
          ...(m.meta.pendingActions?.length ? { pendingActions: applyResolvedOverlay(m.meta.pendingActions) } : {}),
        } : {}),
      })),
    },
  };
}

export async function analysisSourcePassage(store: AnalysisStore, userId: string, sessionId: string,
  docId: string, start: number, end: number) {
  if (await store.sessionOwner(sessionId) !== userId) return null;
  const doc = await store.getDocument(sessionId, docId);
  if (!doc || end > doc.text.length) return null;
  return {
    before: doc.text.slice(Math.max(0, start - 900), start), quote: doc.text.slice(start, end),
    after: doc.text.slice(end, end + 900),
    pdf: !doc.fetched && !doc.derivedFrom &&
      (doc.sourceMimeType === "application/pdf" || (!doc.sourceMimeType && /\.pdf$/i.test(doc.name))),
  };
}

/**
 * Looks up an inline section/clause/page reference (e.g. "§23", "Section 19.2", "Appendix A, 3.4, p. 26")
 * across the session's uploaded documents so hovering any inline citation shows the real clause text.
 */
export async function analysisSectionLookup(
  store: AnalysisStore,
  userId: string,
  sessionId: string,
  rawRef: string
) {
  if (await store.sessionOwner(sessionId) !== userId) return null;
  const [settings, allDocs] = await Promise.all([
    store.getSessionSettings(sessionId),
    store.listDocuments(sessionId),
  ]);
  return resolveSectionCitation(allDocs, rawRef, settings.playbookDocId);
}

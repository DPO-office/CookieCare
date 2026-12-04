import type { AnalysisDocument } from "./schemas/document.js";
import type { ComplianceRun, LedgerEntry, LinkedDocument } from "./schemas/ledger.js";
import type { RuleCard } from "./schemas/rule-card.js";
import type { TraceStep } from "./schemas/trace.js";
import type { RuleCatalog } from "./catalog.js";
import type { AnalysisStore } from "./storage.js";
import type { ModelCall } from "./utils/assess.js";
import type { FetchResult } from "./utils/fetch-reference.js";
import type { LocatedEvidence } from "./utils/reading.js";

/**
 * What every agent and tool of one session works on: the user's documents, the rule catalog, the store and the link
 * fetcher. Shared tools (tools/document-tools, kb-tools, session-tools) take only this, so any agent — the lead agent,
 * a compliance, risk or compare specialist — can use them. Tools are created with it in their closure, so an agent
 * can only reach this session's documents.
 */
export interface SessionContext {
  actorId: string;
  sessionId: string;
  catalog: RuleCatalog;
  store: AnalysisStore;
  /** Documents loaded for this session: uploads, what-if copies and snapshots of fetched links. */
  documents: AnalysisDocument[];
  /** Rule cards per regime, loaded once. */
  cards: Map<string, RuleCard[]>;
  /** Follows a document's own link; injected so tests never touch the network. */
  fetcher: (url: string) => Promise<FetchResult>;
  /** Links followed in this session (fetched snapshots and failures), and how to persist them. */
  links: { list: LinkedDocument[]; save: () => Promise<void> };
  /** Optional live user-facing trace step emitter (verified code-level work steps). */
  onTrace?: (step: TraceStep) => void;
}

/** One compliance run on top of the session: the brief, its scope, its verdicts and the reading state. */
export interface ComplianceRunState extends SessionContext {
  /** set_scope calls that matched nothing (two end the run as incomplete). */
  emptyScopes?: number;
  run: ComplianceRun;
  /** The documents being checked, in brief order. A what-if copy stands in for the document it was made from. */
  subjects: AnalysisDocument[];
  assessor: ModelCall;
  /** "<docId>|<ruleId>" pairs already re-checked once; a second re-check is refused so cost stays bounded. */
  reassessed: Set<string>;
  /** "<docId>|<ruleId>" → the entry a reopened result replaces (continue with recheck), so the new one points back to it. */
  replaced: Map<string, string>;
  /** Pointer supplied on continue/recheck (e.g. "check clause 12.4") delivered to the Assessor for reopened rules. */
  recheckNote?: string | null;
  /** The user's latest follow-up message on continue, appended to request context so the Assessor sees it too. */
  followUpWords?: string | null;
  /** Entries written in this run, in order. The store holds the same entries. */
  ledger: LedgerEntry[];
  /** Long documents: where each checklist item was found, per document id (one Locator pass per item). */
  evidence: Map<string, LocatedEvidence>;
  /** Assessor, Locator and Verifier calls made and their tokens, for cost reporting. */
  usage: { calls: number; inputTokens: number; outputTokens: number };
  /** Estimated USD spend accumulated across specialist, assessor, locator, and verifier calls in this run. */
  costUsd?: number;
  /** Results copied from earlier checks in the session instead of being assessed again (utils/reuse.ts). */
  reused?: number;
  /** The user confirmed this run's scope: estimates no longer pause it. */
  confirmedByUser?: boolean;
  /** The last model error while assessing; a run that ends incomplete reports it as the reason. */
  lastError?: string;
  /** Optional hard USD cap for this compliance run (defaults to ANALYSIS_COMPLIANCE_BUDGET_USD or $0.80). */
  maxCostUsd?: number;
  /** Optional hard Assessor/Verifier/Locator call cap for this run (defaults to ANALYSIS_COMPLIANCE_MAX_CALLS or 35). */
  maxAssessorCalls?: number;
  /** Set when the run hits its cost or call safety budget so remaining batches stop immediately. */
  budgetExceeded?: string;
  /** Running count of independent verifier checks across batches in this run. */
  verifierStats?: { total: number; agreed: number; disagreed: number };
  /** Cooperative abort signal so multi-batch assessment stops promptly when cancelled. */
  abortSignal?: AbortSignal;
}

export async function cardsFor(ctx: SessionContext, regimeId: string): Promise<RuleCard[]> {
  let cards = ctx.cards.get(regimeId);
  if (!cards) { cards = await ctx.catalog.cards(ctx.actorId, regimeId); ctx.cards.set(regimeId, cards); }
  return cards;
}

export function documentOf(ctx: SessionContext, docId: string): AnalysisDocument {
  const doc = ctx.documents.find(d => d.id === docId);
  if (!doc) throw new Error(`No document "${docId}". Documents: ${ctx.documents.map(d => d.id).join(", ")}`);
  return doc;
}

/** The document a ledger entry is about: the first id (later ids are reference documents it quoted). */
export const subjectOf = (entry: LedgerEntry) => entry.documentIds[0]!;

/** Scope items × subject documents that still have no current verdict, grouped by batch. */
export function pendingBatches(state: ComplianceRunState): { batchKey: string; ruleIds: string[]; docIds: string[] }[] {
  const decided = new Set(state.ledger.filter(e => e.status !== "superseded").map(e => `${subjectOf(e)}|${e.ruleId}`));
  const batches = new Map<string, { ruleIds: Set<string>; docIds: Set<string> }>();
  for (const decision of state.run.scope) for (const item of decision.items) for (const doc of state.subjects) {
    if (decided.has(`${doc.id}|${item.ruleId}`)) continue;
    const batch = batches.get(item.batchKey) ?? { ruleIds: new Set(), docIds: new Set() };
    batch.ruleIds.add(item.ruleId); batch.docIds.add(doc.id);
    batches.set(item.batchKey, batch);
  }
  return [...batches].map(([batchKey, b]) => ({ batchKey, ruleIds: [...b.ruleIds], docIds: [...b.docIds] }));
}

/** Rules of `ruleIds` that have no current verdict for one document. */
export function pendingFor(state: ComplianceRunState, docId: string, ruleIds: string[]): string[] {
  const decided = new Set(state.ledger.filter(e => e.status !== "superseded" && subjectOf(e) === docId).map(e => e.ruleId));
  return ruleIds.filter(id => !decided.has(id));
}

/** Documents read for evidence: the brief's reference documents and snapshots of links fetched in this session. */
export function referenceDocuments(state: ComplianceRunState): AnalysisDocument[] {
  const ids = new Set([...state.run.brief.documents.filter(d => d.role === "reference").map(d => d.docId),
    ...state.links.list.filter(l => l.docId).map(l => l.docId!)]);
  return state.documents.filter(d => ids.has(d.id) && !state.subjects.includes(d));
}

/** Links the documents rely on that could not be fetched. */
export function unavailableLinks(ctx: SessionContext): { url: string; reason: string }[] {
  return ctx.links.list.filter(l => l.status === "failed").map(l => ({ url: l.url, reason: l.reason ?? "could not be retrieved" }));
}

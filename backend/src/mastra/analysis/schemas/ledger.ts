import type { Quote, Verdict } from "./common.js";

export interface ElementFinding {
  elementId: string;
  description: string;
  status: Verdict;
  quotes: Quote[];
  note: string | null;
}

/** One locked finding. Every report sentence about compliance must point to one of these. */
export interface LedgerEntry {
  id: string;
  sessionId: string;
  runId: string;
  /** requirement_check = a rule or position graded; issue = a risk spotted outside the standard (never re-assessed). */
  kind: "requirement_check" | "issue";
  documentIds: string[];
  perspective: string | null;
  regimeId: string;
  ruleId: string;
  citationLabel: string;
  /** law = KB; playbook; custom = from the request; unverified_law = not in the KB, from general knowledge. */
  ruleSource: import("./rule-card.js").RuleSource;
  verdict: Verdict;
  /** Playbook checks also say which position the document matches. */
  position: "preferred" | "fallback" | "unacceptable" | "not_covered" | null;
  elements: ElementFinding[];
  reasoning: string;
  suggestedFix: string | null;
  assumptions: string[];
  conflicts: string[];
  externalDependencies: string[];
  hypothetical: boolean;
  verification: {
    quotes: "pass" | "repaired";
    independent: "agree" | "disagree" | "skipped";
    note: string | null;
    attempts: number;
  };
  status: "verified" | "disputed" | "needs_review" | "superseded";
  supersedes: string | null;
  /** Set when this result was copied from an earlier check in the session (same rule, document and side). */
  reusedFrom?: string;
  createdAt: string;
}

export interface FactRecord {
  fact: string;
  value: "yes" | "no" | "unknown";
  quote: Quote | null;
  source: "document" | "user" | "assumption";
  note: string | null;
}

export interface ScopeItem {
  ruleId: string;
  regimeId: string;
  citationLabel: string;
  group: "core" | "triggered" | "expected" | "user";
  status: "in" | "conditional";
  reasons: string[];
  focus: boolean;
  /** Rules sharing this key are judged together (siblings under one provision, or an any-of set). */
  batchKey: string;
  anyOfGroup: string | null;
}

export interface ScopeDecision {
  regimeId: string;
  items: ScopeItem[];
  dropped: { ruleId: string | null; citationLabel: string; reason: string }[];
  unmatched: { citation: string; reason: string }[];
  notes: string[];
}

export interface LinkedDocument {
  url: string;
  linkedFrom: string;
  status: "fetched" | "failed";
  docId: string | null;
  reason: string | null;
  fetchedAt: string;
  sha256: string | null;
}

export interface ComplianceRun {
  id: string;
  sessionId: string;
  brief: import("./brief.js").Brief;
  status: "created" | "scoping" | "awaiting_scope_confirmation" | "assessing" | "complete" | "incomplete" | "failed";
  facts: FactRecord[];
  factConflicts: string[];
  scope: ScopeDecision[];
  /** Rules marked needs_review because the run ran out of steps or budget. */
  notChecked: string[];
  /** What the user asked for that this run did not do (e.g. a requested law never scoped), in plain words. */
  openWork?: string[];
  /** Why the specialist stopped: finished, step limit, stalled, scope could not be resolved, aborted. */
  stopReason?: string;
  /** What the scope was estimated to cost before assessing (utils/estimate.ts), and whether it needed confirmation. */
  estimate?: { modelCalls: number; usd: number; minutes: number; batches: number; needsConfirmation: boolean };
  /** Results copied from earlier checks in this session instead of being assessed again. */
  reused?: number;
  /** Links the agent followed: fetched snapshots (now reference documents) and failures. Absent on older runs. */
  linked?: LinkedDocument[];
  summary: string | null;
  usage: { inputTokens: number; outputTokens: number; modelCalls: number };
  createdAt: string;
  updatedAt: string;
}

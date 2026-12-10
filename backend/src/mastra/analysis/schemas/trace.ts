export type TraceStepStatus = "running" | "done" | "warn";
export type TraceStepStage = "documents" | "lead" | "compliance" | "verifier" | "writer" | "skill";

/**
 * One user-facing work step emitted by code from verified runtime state (never raw LLM chain-of-thought,
 * raw tool names, or internal IDs).
 */
export interface TraceStep {
  id: string;
  label: string;
  detail?: string;
  status: TraceStepStatus;
  stage?: TraceStepStage;
  at: string;
}

/** Suggested changes delivered with an answer: per document, how many and the working copy made for the editor. */
export interface RedlineDelivery { docId: string; docName: string; count: number; workingCopy: { fileId: string; title: string } | null }

/** A verified passage at offsets in the same document snapshot Analysis read. */
export interface EvidenceCitation {
  id: string;
  docId: string;
  docName: string;
  page: number | null;
  start: number;
  end: number;
  text: string;
  where: string;
}

/** Metadata linking a long pasted user message to the automatically indexed AnalysisDocument. */
export interface PastedDocMeta { docId: string; name: string; instruction: string; chars: number }

export interface TraceMeta {
  traceSteps: TraceStep[];
  durationMs: number;
  traceSummary: string;
  redlines?: RedlineDelivery[];
  /** A skill run's audit trail (utils/deliverables.ts), offered as a download. */
  auditTrail?: import("../utils/deliverables.js").AuditTrail;
  /** The skill that produced the answer, at the exact versions that ran. */
  skill?: { skillId: string; version: number; name: string; ran: { name: string; version: number; depth: number }[];
    phases: { skill: string; name: string; status: string; note: string | null }[]; stopReason: string | null };
  /** Compliance runs touched in this turn (used to condense older reports into pointers). */
  runIds?: string[];
  /** What the answer rests on, built by code: documents read, searches, rules checked, quotes, side, not checked. */
  coverage?: import("../utils/coverage.js").Coverage;
  citations?: EvidenceCitation[];
  /** External write/create/edit/delete actions awaiting explicit user approval before execution. */
  pendingActions?: import("../tools/pending-actions.js").PendingExternalAction[];
}

export function makeTraceStep(
  id: string,
  label: string,
  status: TraceStepStatus,
  options: { detail?: string; stage?: TraceStepStage; at?: string } = {},
): TraceStep {
  const detail = options.detail?.trim();
  return {
    id,
    label,
    ...(detail ? { detail } : {}),
    status,
    ...(options.stage ? { stage: options.stage } : {}),
    at: options.at ?? new Date().toISOString(),
  };
}

/** Updates an existing step with the same id in place (preserving timeline order) or appends a new step. */
export function upsertTraceStep(steps: TraceStep[], next: TraceStep): TraceStep[] {
  const idx = steps.findIndex(s => s.id === next.id);
  if (idx < 0) return [...steps, next];
  const copy = [...steps];
  copy[idx] = { ...copy[idx], ...next };
  return copy;
}

/** Ensures completed turns never leave a stale spinner state in persisted history. */
export function finalizeTraceSteps(steps: TraceStep[]): TraceStep[] {
  return steps.map(s => (s.status === "running" ? { ...s, status: "done" } : s));
}

export function formatDurationShort(durationMs: number): string {
  const safe = Math.max(0, Math.round(durationMs));
  if (safe < 1000) return "<1s";
  const totalSeconds = Math.round(safe / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatTraceSummary(meta: {
  rulesChecked?: number;
  quotesVerified?: number;
  stepsCount: number;
  durationMs: number;
  awaitingScope?: boolean;
  stopped?: boolean;
}): string {
  const dur = formatDurationShort(meta.durationMs);
  const parts: string[] = [];
  if (meta.awaitingScope) {
    parts.push("Proposed review scope");
  } else {
    if (meta.rulesChecked && meta.rulesChecked > 0) {
      parts.push(`Checked ${meta.rulesChecked} ${meta.rulesChecked === 1 ? "rule" : "rules"}`);
    }
    if (meta.quotesVerified && meta.quotesVerified > 0) {
      parts.push(`Verified ${meta.quotesVerified} ${meta.quotesVerified === 1 ? "quote" : "quotes"}`);
    }
    if (!parts.length) {
      parts.push(
        meta.stepsCount > 1
          ? `Completed ${meta.stepsCount} steps`
          : "Reviewed",
      );
    }
  }
  if (meta.stopped) parts.push("stopped early");
  parts.push(dur);
  return parts.join(" · ");
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host || url.slice(0, 50);
  } catch {
    return url.slice(0, 50);
  }
}

export function joinShort(items: string[], max = 3): string {
  const unique = [...new Set(items.map(s => s.trim()).filter(Boolean))];
  if (unique.length <= max) return unique.join(", ");
  return `${unique.slice(0, max).join(", ")} (+${unique.length - max} more)`;
}

export function humanVerdict(verdict: string): string {
  switch (verdict) {
    case "met": return "present";
    case "partial": return "partial";
    case "not_met": return "gap";
    case "needs_review": return "requires review";
    case "not_applicable": return "not applicable";
    default: return verdict.replace(/_/g, " ");
  }
}

export function formatVerdictCounts(counts: Record<string, number>): string {
  const parts: string[] = [];
  const append = (key: string, label: string) => {
    const n = counts[key] ?? 0;
    if (n > 0) parts.push(`${n} ${label}`);
  };
  append("met", "present");
  append("partial", "partial");
  const gaps = counts["not_met"] ?? 0;
  if (gaps > 0) parts.push(`${gaps} ${gaps === 1 ? "gap" : "gaps"}`);
  append("needs_review", "requires review");
  append("not_applicable", "not applicable");
  return parts.join(" · ");
}

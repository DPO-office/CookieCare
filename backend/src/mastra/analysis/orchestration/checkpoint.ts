import type { ComplianceRun, LedgerEntry } from "../schemas/ledger.js";

/**
 * A checkpoint: what a specialist reports back to the lead when it stops, built by CODE from the recorded state, never
 * written by a model. The lead decides from it, choosing one of `next`; code (not the model) says whether work is
 * finished, waiting for a decision, or making no progress.
 */
export type CheckpointStatus = "done" | "partial" | "needs_decision" | "stalled" | "failed";
export type LeadAction = "continue" | "accept_partial" | "ask_user" | "stop";

export interface Checkpoint {
  specialist: string;
  runId: string;
  status: CheckpointStatus;
  done: { units: number; summary: string };
  remaining: { units: number; items: string[] };
  estimate?: { modelCalls: number; usd: number; minutes: number };
  stoppedBecause?: string;
  reused?: number;
  next: LeadAction[];
  /** The exact call for each sensible action, so the lead never has to invent one (e.g. a duplicate run). */
  how: Partial<Record<LeadAction, string>>;
}

const MAX_ITEMS = 12;

/** The checkpoint of a compliance run. */
export function complianceCheckpoint(run: ComplianceRun, ledger: LedgerEntry[]): Checkpoint {
  const live = ledger.filter(e => e.status !== "superseded");
  const notChecked = live.filter(e => e.verdict === "needs_review" && e.reasoning.startsWith("Not checked"));
  const recorded = live.length - notChecked.length;
  const counts: Record<string, number> = {};
  live.forEach(e => { if (!notChecked.includes(e)) counts[e.verdict] = (counts[e.verdict] ?? 0) + 1; });
  const summary = Object.entries(counts).map(([v, n]) => `${n} ${v.replace("_", " ")}`).join(", ") || "nothing recorded yet";
  // The rules left are listed by name; the run's own "N rule(s) were not assessed" line would count them twice.
  const remainingItems = [...notChecked.map(e => e.citationLabel), ...(run.openWork ?? []).filter(w => !/rule\(s\) in scope were not assessed/.test(w))];
  const scoped = run.scope.reduce((n, s) => n + s.items.length, 0);
  const stalled = /stall|no progress|same call/i.test(run.stopReason ?? "");
  const failed = run.status === "failed" || /^error:/.test(run.stopReason ?? "");

  let status: CheckpointStatus;
  if (run.status === "awaiting_scope_confirmation") status = "needs_decision";
  else if (run.status === "complete") status = "done";
  else if (failed && !recorded) status = "failed";
  else if (stalled) status = "stalled";
  else status = "partial";

  const how: Checkpoint["how"] = {};
  const next: LeadAction[] = [];
  if (status === "needs_decision") {
    next.push("ask_user", "stop");
    how.ask_user = `Show the user the scope and the estimate (${run.estimate ? `about ${run.estimate.modelCalls} model calls, ~$${run.estimate.usd.toFixed(2)}, ` +
      `~${run.estimate.minutes} min` : "its size"}) and ask whether to check all of it or a narrower part. End your turn with that question. ` +
      `When they answer, call continue_compliance_check({ runId: "${run.id}", confirmScope: true, scopeChanges? }).`;
  } else if (status === "partial" || status === "stalled") {
    if (status === "partial" && notChecked.length) {
      next.push("continue");
      how.continue = `continue_compliance_check({ runId: "${run.id}", confirmScope: true }) assesses only the ${notChecked.length} rule(s) left; ` +
        "recorded results are kept. Never start a new check for this.";
    }
    next.push("accept_partial", "ask_user");
    how.accept_partial = "Hand over what was recorded; the answer lists what was not done and why.";
  } else if (status === "done") {
    next.push("accept_partial");
    how.accept_partial = "The check is finished: hand its results over. To add provisions, use " +
      `continue_compliance_check({ runId: "${run.id}", scopeChanges: { add: [...] } }), never a new check.`;
  } else {
    next.push("ask_user", "stop");
  }
  return {
    specialist: "compliance", runId: run.id, status,
    done: { units: recorded, summary: `${recorded} of ${scoped} rule(s) recorded: ${summary}` },
    remaining: { units: remainingItems.length, items: remainingItems.slice(0, MAX_ITEMS) },
    ...(run.estimate && status === "needs_decision" ? { estimate: { modelCalls: run.estimate.modelCalls, usd: run.estimate.usd, minutes: run.estimate.minutes } } : {}),
    ...(run.stopReason && run.stopReason !== "finished" ? { stoppedBecause: run.stopReason } : {}),
    ...(run.reused ? { reused: run.reused } : {}),
    next, how,
  };
}

/** A short fingerprint of a checkpoint: the same one twice in a turn means no progress. */
export const checkpointKey = (c: Checkpoint) => `${c.runId}|${c.status}|${c.done.units}|${c.remaining.units}`;

/** One line per checkpoint for the lead's turn status. */
export function checkpointLine(c: Checkpoint): string {
  return `- ${c.specialist} ${c.runId}: ${c.status}; ${c.done.summary}` +
    (c.remaining.units ? `; ${c.remaining.units} left (${c.remaining.items.slice(0, 4).join(", ")}${c.remaining.units > 4 ? ", …" : ""})` : "") +
    (c.reused ? `; ${c.reused} reused` : "") + (c.stoppedBecause ? `; stopped: ${c.stoppedBecause}` : "") +
    `. Next: ${c.next.map(a => c.how[a] ? `${a} → ${c.how[a]}` : a).join(" | ")}`;
}

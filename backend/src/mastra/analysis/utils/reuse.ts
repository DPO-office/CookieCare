import { randomUUID } from "node:crypto";
import type { ComplianceRunState } from "../context.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import { CRITERIA_REGIME } from "./criteria.js";
import { perspectiveOf } from "./ledger.js";

/**
 * Recorded work is never paid for twice. A rule already judged in this session, on the same document, from the same
 * side, is copied into a new check instead of being assessed again (live 2026-12-03: a second check re-assessed the same
 * 60 provisions). Only real judgements are reused: never "needs review" or "not checked" results, never superseded
 * ones, and never ad-hoc criteria (their ids can repeat with different wording). A re-check always assesses again.
 */
export async function reusableEntries(state: ComplianceRunState): Promise<LedgerEntry[]> {
  const items = state.run.scope.filter(s => s.regimeId !== CRITERIA_REGIME).flatMap(s => s.items);
  if (!items.length) return [];
  const decided = new Set(state.ledger.filter(e => e.status !== "superseded").map(e => `${e.documentIds[0]}|${e.ruleId}`));
  const side = perspectiveOf(state.run);
  const earlier = (await state.store.listLedger(state.run.sessionId)).filter(e => e.runId !== state.run.id &&
    e.status !== "superseded" && e.status !== "needs_review" && e.verdict !== "needs_review" && (e.perspective ?? null) === side);
  // A result only holds for a check read the same way: the same parts of the document, strictness, stated facts and role.
  const runs = new Map<string, Awaited<ReturnType<typeof state.store.getRun>>>();
  const readingOf = (brief: NonNullable<typeof state.run>["brief"], docId: string) => JSON.stringify([
    [...(brief.documents.find(d => d.docId === docId)?.sectionRefs ?? [])].sort(), brief.standard?.strictness ?? "standard",
    [...(brief.facts?.statements ?? [])].sort(), (brief.facts?.ourRole ?? "").trim().toLowerCase()]);
  const sameReading = async (e: LedgerEntry, docId: string) => {
    if (!runs.has(e.runId)) runs.set(e.runId, await state.store.getRun(state.run.sessionId, e.runId));
    const run = runs.get(e.runId);
    return !!run && readingOf(run.brief, docId) === readingOf(state.run.brief, docId);
  };
  const out: LedgerEntry[] = [];
  for (const item of items) for (const doc of state.subjects) {
    if (decided.has(`${doc.id}|${item.ruleId}`)) continue;
    const candidates = earlier.filter(e => e.ruleId === item.ruleId && e.documentIds.length === 1 && e.documentIds[0] === doc.id
      && e.hypothetical === !!doc.derivedFrom).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    let match: LedgerEntry | undefined;
    for (const c of candidates) if (await sameReading(c, doc.id)) { match = c; break; }
    if (match) { out.push(match); decided.add(`${doc.id}|${item.ruleId}`); }
  }
  return out;
}

/** Copies the reusable results into this check (linked to the original) and returns how many were reused. */
export async function applyReuse(state: ComplianceRunState): Promise<number> {
  const found = await reusableEntries(state);
  for (const e of found) {
    const copy: LedgerEntry = { ...structuredClone(e), id: `L-${randomUUID().slice(0, 8)}`, runId: state.run.id, reusedFrom: e.id,
      createdAt: new Date().toISOString() };
    await state.store.appendLedger(copy);
    state.ledger.push(copy);
  }
  state.reused = (state.reused ?? 0) + found.length;
  return found.length;
}

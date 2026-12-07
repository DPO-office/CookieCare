import type { AnalysisStore } from "../../storage.js";
import type { LeadContext } from "../../tools/lead-tools.js";
import type { Redline } from "../../utils/redline.js";
import { editorSuggestion } from "../../utils/redline.js";
import { skillNotDone } from "../../specialists/skill/run-skill.js";

export interface DeliveredRedline {
  docId: string;
  docName: string;
  count: number;
  workingCopy: { fileId: string; title: string } | null;
}

export type SaveWorkingCopyFn = (
  actorId: string,
  copy: { title: string; text: string; suggestions: { originalText: string; proposedText: string; comment: string }[] },
) => Promise<{ fileId: string; title: string }>;

/** What the user asked for that this answer does not deliver: open or blocked parts, and work a check left undone. */
export async function notDoneFor(ctx: LeadContext): Promise<string[]> {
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
export async function ledgerForAnswer(
  store: AnalysisStore,
  sessionId: string,
  runsTouched: string[],
  facts: { runsRead: Set<string>; entriesRead: Set<string> },
) {
  const all = await store.listLedger(sessionId);
  if (facts.runsRead.has("*")) return all;
  const runs = new Set([...runsTouched, ...facts.runsRead]);
  return all.filter(e => runs.has(e.runId) || facts.entriesRead.has(e.id));
}

/** The changes still proposed on the documents this message touched. */
export async function proposedRedlines(
  store: AnalysisStore,
  sessionId: string,
  touched: Set<string> | undefined,
): Promise<Redline[]> {
  if (!touched?.size) return [];
  return (await store.listRedlines(sessionId)).filter(r => touched.has(r.docId) && r.status === "proposed");
}

/** What the writer is told about the changes: exact count, ids, clauses, wording and reasons (code builds the DOCX). */
export function redlineNotes(
  changes: Redline[],
  ctx: LeadContext,
  ledger: { id: string; citationLabel: string }[] = [],
): string[] {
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
export async function deliverRedlines(
  store: AnalysisStore,
  saveWorkingCopy: SaveWorkingCopyFn | undefined,
  actorId: string,
  sessionId: string,
  ctx: LeadContext,
): Promise<DeliveredRedline[]> {
  const changes = await proposedRedlines(store, sessionId, ctx.redlinesTouched);
  const out: DeliveredRedline[] = [];
  for (const docId of new Set(changes.map(c => c.docId))) {
    const doc = ctx.documents.find(d => d.id === docId);
    if (!doc) continue;
    const list = changes.filter(c => c.docId === docId);
    let workingCopy: { fileId: string; title: string } | null = null;
    if (saveWorkingCopy) {
      try {
        workingCopy = await saveWorkingCopy(actorId, {
          title: `${doc.name.replace(/\.[a-z0-9]{2,5}$/i, "")} - suggested changes`,
          text: doc.text,
          suggestions: list.map(c => ({ ...editorSuggestion(doc.text, c), comment: `Clause ${c.clauseRef}: ${c.reason}` })),
        });
      } catch (error) {
        console.error("[analysis] working copy could not be saved:", error);
      }
    }
    out.push({ docId, docName: doc.name, count: list.length, workingCopy });
  }
  return out;
}

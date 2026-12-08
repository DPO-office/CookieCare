import type { AnalysisDocument } from "../schemas/document.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import { isReviewStandard, POSITION_LABEL, STANDARD_SOURCE_LABEL, VERDICT_LABEL } from "./markers.js";

/**
 * The report writer, in code: recorded results rendered as text, so the facts in a report (verdicts, quotes, sources,
 * dates of fetched pages) are copied, never re-told. The lead agent may present, shorten or translate it; the answer
 * check (validate-answer.ts) holds it to the record.
 */
export type ReportMode = "full" | "gaps" | "summary";

const SOURCE: Record<LedgerEntry["ruleSource"], string> = { law: "law (knowledge base)", playbook: "company playbook",
  custom: "requirement from the request", unverified_law: "UNVERIFIED: law not in the knowledge base",
  issue: "issue found outside the standard (quoted from the document, one reading)" };
const ORDER = ["not_met", "partial", "needs_review", "met", "not_applicable"] as const;
const label = (verdict: LedgerEntry["verdict"]): string => VERDICT_LABEL[verdict].toLowerCase();

export function renderReport(entries: LedgerEntry[], documents: AnalysisDocument[], mode: ReportMode = "full"): string {
  const name = (id: string) => documents.find(d => d.id === id)?.name ?? id;
  const page = (docId: string, start: number) => {
    const doc = documents.find(d => d.id === docId);
    return doc?.blocks.find(b => b.start <= start && start < b.end)?.page ?? null;
  };
  const shown = (mode === "gaps" ? entries.filter(e => e.verdict !== "met" && e.verdict !== "not_applicable") : entries)
    .slice().sort((a, b) => ORDER.indexOf(a.verdict as never) - ORDER.indexOf(b.verdict as never));
  const counts = ORDER.map(v => [v, entries.filter(e => e.verdict === v).length] as const).filter(([, n]) => n);
  const lines = [`Results: ${counts.map(([v, n]) => `${n} ${label(v)}`).join(", ") || "none recorded"}.`];
  const docs = [...new Set(entries.map(e => e.documentIds[0]!))];
  if (docs.length) lines.push(`Documents checked: ${docs.map(name).join("; ")}.`);
  const fetched = [...new Set(entries.flatMap(e => e.externalDependencies))];
  if (fetched.length) lines.push(`Linked material: ${fetched.join("; ")}.`);
  if (entries.some(e => e.hypothetical)) lines.push("Some results are for a what-if version of a document, not the signed text.");
  if (mode === "summary") {
    for (const e of shown.filter(x => x.verdict !== "met" && x.verdict !== "not_applicable"))
      lines.push(`- ${e.citationLabel} (${isReviewStandard(e.regimeId) ? STANDARD_SOURCE_LABEL : SOURCE[e.ruleSource]}), ${name(e.documentIds[0]!)}: ${label(e.verdict)}`);
    return lines.join("\n");
  }
  for (const e of shown) {
    lines.push("", `## ${e.citationLabel}: ${label(e.verdict)}${e.position ? ` (position: ${POSITION_LABEL[e.position] ?? e.position.replace("_", " ")})` : ""}`,
      `Document: ${name(e.documentIds[0]!)}${e.hypothetical ? " (what-if version)" : ""}. Source: ${isReviewStandard(e.regimeId) ? STANDARD_SOURCE_LABEL : SOURCE[e.ruleSource]}.` +
      `${e.status === "disputed" ? " A second check disagreed: requires review." : ""}`);
    if (e.perspective) lines.push(`Read from the side of: ${e.perspective}.`);
    for (const el of e.elements) {
      lines.push(`- ${el.description}: ${label(el.status)}`);
      for (const q of el.quotes) {
        const p = page(q.docId, q.start);
        lines.push(`  > "${q.text}" (${name(q.docId)}${p ? `, p. ${p}` : ""})`);
      }
    }
    if (e.conflicts.length) lines.push(`Conflicts with what the user said: ${e.conflicts.join(" ")}`);
    if (e.assumptions.length) lines.push(`Assumptions: ${e.assumptions.join("; ")}`);
    if (e.verification.note) lines.push(`Note: ${e.verification.note}`);
  }
  return lines.join("\n");
}

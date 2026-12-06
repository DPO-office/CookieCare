import type { AnalysisDocument } from "../schemas/document.js";
import type { ComplianceRun, LedgerEntry } from "../schemas/ledger.js";
import type { DocumentSearch } from "./validate-answer.js";
import { isReviewStandard } from "./markers.js";

/**
 * Tier 1-K: what one answer rests on, built by code from what was actually done, never written by a model: which
 * documents (and parts) were read, what was searched, how many rules were checked against what, how many quotes were
 * verified, whose side was used, and what was not checked. The writer gets it as a fact (so it never claims more), and
 * the app shows it above the answer (step 2). Harvey's finding: a plain account of what was read and what could not be
 * opened earns more trust than a coverage percentage.
 */
export interface Coverage {
  documents: { docId: string; name: string; pages: number | null; read: string[]; checkedInFull: boolean; usedForCheck?: boolean }[];
  searches: { docName: string; terms: string[]; hits: number }[];
  rules: { against: string; count: number; unverified: boolean }[];
  /** Review standards this answer graded against (built-in standards, generated checklists): the app shows next steps then. */
  standards: string[];
  quotesVerified: number;
  side: string | null;
  notChecked: string[];
}

/** One read of part of a document this turn: a section, pages, the outline or the definitions. */
export interface DocumentRead { docId: string; what: string }

/** Documents whose every page was read this turn ("page 1-5", "page 6-10", …). */
export function fullyReadDocuments(documents: AnalysisDocument[], reads: DocumentRead[]): string[] {
  return documents.filter(d => {
    const total = d.pageBreaks.length;
    if (!total) return false;
    const seen = new Set<number>();
    for (const r of reads) {
      const m = r.docId === d.id ? /^page (\d+)(?:-(\d+))?$/.exec(r.what) : null;
      if (m) for (let p = Math.max(1, Number(m[1])); p <= Math.min(total, Number(m[2] ?? m[1])); p++) seen.add(p);
    }
    return seen.size >= total;
  }).map(d => d.id);
}

export function buildCoverage(input: {
  documents: AnalysisDocument[];
  reads: DocumentRead[];
  searches: DocumentSearch[];
  /** Results this answer is about. */
  ledger: LedgerEntry[];
  /** Runs started or continued for this answer. */
  runs: ComplianceRun[];
  quotesVerified: number;
  side: string | null;
  notDone: string[];
  /** Readable names of the rule sets, by id (from the rule cards loaded). */
  regimeNames?: Record<string, string>;
}): Coverage {
  const byId = new Map(input.documents.map(d => [d.id, d]));
  const checked = new Set(input.runs.flatMap(r => r.brief.documents.filter(d => d.role === "subject").map(d => d.docId)));
  const fullyRead = new Set(fullyReadDocuments(input.documents, input.reads));
  const recorded = new Set(input.ledger.filter(e => e.status !== "superseded").flatMap(e => e.documentIds));
  const touched = new Set([...input.reads.map(r => r.docId), ...input.searches.map(s => s.docId), ...checked,
    ...recorded]);
  const documents = [...touched].flatMap(id => {
    const d = byId.get(id);
    if (!d) return [];
    const read = [...new Set(input.reads.filter(r => r.docId === id).map(r => r.what))];
    return [{ docId: id, name: d.name, pages: d.pageBreaks.length || null, read,
      checkedInFull: fullyRead.has(id), usedForCheck: recorded.has(id) }];
  });
  const rules = new Map<string, { against: string; count: number; unverified: boolean }>();
  const standards = new Set<string>();
  for (const e of input.ledger) {
    if (e.status === "superseded" || (e.verdict === "needs_review" && e.reasoning.startsWith("Not checked"))) continue;
    const key = `${e.ruleSource}:${e.regimeId}`;
    const name = input.regimeNames?.[e.regimeId]?.trim() || e.regimeId;
    const standard = isReviewStandard(e.regimeId);
    if (standard) standards.add(name);
    const against = e.ruleSource === "law" ? `${name} (knowledge base)`
      : standard ? `${name} (review standard, not reviewed by a lawyer)` : e.ruleSource === "playbook" ? `${name} (company playbook)`
      : e.ruleSource === "unverified_law" ? `${name} (not in the knowledge base)` : e.ruleSource === "issue" ? "issues found outside the standard" : "requirements from the request";
    const row = rules.get(key) ?? { against, count: 0, unverified: e.ruleSource === "unverified_law" };
    row.count++;
    rules.set(key, row);
  }
  const notChecked = [...input.notDone,
    ...input.ledger.filter(e => e.status !== "superseded" && e.verdict === "needs_review" && e.reasoning.startsWith("Not checked"))
      .map(e => `${e.citationLabel}: not checked`)];
  return {
    documents,
    searches: input.searches.map(s => ({ docName: byId.get(s.docId)?.name ?? s.docId, terms: s.terms, hits: s.hits })),
    rules: [...rules.values()],
    standards: [...standards],
    quotesVerified: input.quotesVerified,
    side: input.side,
    notChecked: [...new Set(notChecked)],
  };
}

/** The record as plain lines, for the writer and for logs. Empty when nothing was read or checked. */
export function coverageText(c: Coverage): string {
  const lines: string[] = [];
  for (const d of c.documents) {
    const how = d.checkedInFull ? "all pages read" : d.read.length ? `read: ${d.read.slice(0, 8).join(", ")}${d.read.length > 8 ? ", …" : ""}`
      : d.usedForCheck ? "recorded findings reference this document" : "";
    if (how) lines.push(`- ${d.name}${d.pages ? ` (${d.pages} pages)` : ""}: ${how}`);
  }
  if (c.searches.length) lines.push(`- Searched the whole document for: ${c.searches.slice(0, 10)
    .map(s => `${s.terms.map(t => `"${t}"`).join(", ")} in ${s.docName} (${s.hits} ${s.hits === 1 ? "place" : "places"})`).join("; ")}`);
  if (c.rules.length) lines.push(`- Recorded checks: ${c.rules.map(r => `${r.count} ${r.count === 1 ? "rule" : "rules"} against ${r.against}`).join("; ")}`);
  if (c.quotesVerified) lines.push(`- Quotes verified word for word: ${c.quotesVerified}`);
  if (c.side) lines.push(`- Read from the side of: ${c.side}`);
  if (c.notChecked.length) lines.push(`- Not checked: ${c.notChecked.slice(0, 10).join("; ")}`);
  return lines.join("\n");
}

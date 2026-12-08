import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { newId } from "../schemas/common.js";
import type { AnalysisDocument } from "../schemas/document.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import type { AnalysisStore } from "../storage.js";
import { checkQuote } from "../utils/quote.js";
import { sectionLabel } from "../utils/render.js";

/** What one issue-spotting pass works on: the document, the review run it belongs to, and the issues kept so far. */
export interface IssueRunState {
  store: AnalysisStore;
  sessionId: string;
  /** The review run the issues are recorded under, so they reach the answer with the graded positions. */
  runId: string;
  doc: AnalysisDocument;
  side: string | null;
  maxIssues: number;
  issues: LedgerEntry[];
}

export const ISSUE_KINDS = ["one_sided", "hidden_obligation", "clause_interaction", "open_exposure", "unclear_wording", "unusual_term"] as const;
const KIND_WORDS: Record<(typeof ISSUE_KINDS)[number], string> = {
  one_sided: "one-sided term", hidden_obligation: "hidden obligation", clause_interaction: "clauses that change each other",
  open_exposure: "open-ended exposure", unclear_wording: "unclear wording", unusual_term: "unusual term",
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "issue";

/**
 * record_issue: the only way an issue is kept. Code checks every quote against the document (a quote that is not there
 * is refused, never kept), needs two different clauses for an interaction, refuses duplicates and caps the count.
 * Each kept issue is a ledger entry under the review run: high = Red, medium = Yellow.
 */
export function createIssueTools(state: IssueRunState) {
  const recordIssue = createTool({
    id: "record_issue",
    description: "Record one issue found in the document: a risk for our side that the standard did not cover. Every quote is " +
      "checked against the document by code; an issue whose words are not in the document is refused.",
    inputSchema: z.object({
      title: z.string().min(3).max(100).describe("Short name of the issue"),
      kind: z.enum(ISSUE_KINDS),
      severity: z.enum(["high", "medium"]).describe("high = could cost real money or a right, or block signing; medium = worth negotiating"),
      whyItMatters: z.string().min(10).max(700).describe("One or two plain sentences: what the words do to our side"),
      quotes: z.array(z.object({ text: z.string().min(1).max(1_500).describe("Words copied exactly from the document"),
        blockId: z.string().optional().describe("The [b..] id, if known") })).min(1).max(4),
      suggestedFix: z.string().max(700).optional().describe("What to ask for instead"),
    }),
    execute: async ({ title, kind, severity, whyItMatters, quotes, suggestedFix }) => {
      if (state.issues.length >= state.maxIssues) return { error: `${state.maxIssues} issues are already recorded: that is the limit. Finish now.` };
      const checked = quotes.map(q => ({ q, r: checkQuote(state.doc, { blockId: q.blockId ?? "", text: q.text }) }));
      const missing = checked.filter(c => c.r.status === "missing").map(c => `"${c.q.text.slice(0, 80)}"`);
      const found = checked.flatMap(c => c.r.status === "missing" ? [] : [c.r.quote]);
      if (!found.length) return { error: `None of these words are in the document: ${missing.join(", ")}. Copy them exactly.` };
      const sectionOf = (start: number) => state.doc.blocks.find(b => b.start <= start && start < b.end)?.sectionId ?? null;
      if (kind === "clause_interaction" && new Set(found.map(q => sectionOf(q.start))).size < 2)
        return { error: "An interaction needs the words of BOTH clauses: quote each clause that changes the other." };
      const id = `issue:${slug(title)}`;
      const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;
      const same = state.issues.find(e => e.ruleId === id ||
        e.elements.some(el => el.quotes.some(old => found.every(q => overlaps(q, old)))));
      if (same) return { error: `Already recorded as "${same.citationLabel}". Record a different issue, or finish.` };
      const where = [...new Set(found.map(q => sectionOf(q.start)).filter((s): s is string => !!s))]
        .map(sid => state.doc.sections.find(s => s.id === sid)).filter(Boolean).map(s => s!.ref ?? sectionLabel(s!).slice(0, 40));
      const verdict = severity === "high" ? "not_met" as const : "partial" as const;
      const entry: LedgerEntry = {
        id: newId("L"), sessionId: state.sessionId, runId: state.runId, kind: "issue", documentIds: [state.doc.id],
        perspective: state.side, regimeId: "issues", ruleId: id, citationLabel: `Issue: ${title}`, ruleSource: "issue", verdict,
        position: severity === "high" ? "unacceptable" : "fallback",
        elements: [{ elementId: "e1", description: `${KIND_WORDS[kind]}${where.length ? ` (${where.join("; ")})` : ""}`, status: verdict,
          quotes: found.map(q => ({ docId: state.doc.id, start: q.start, end: q.end, text: q.text })), note: null }],
        reasoning: whyItMatters, suggestedFix: suggestedFix?.trim() || null, assumptions: [], conflicts: [], externalDependencies: [],
        hypothetical: false,
        verification: { quotes: "pass", independent: "skipped", note: "Found in one reading outside the standard; the quotes are checked, the judgement is not checked a second time.", attempts: 1 },
        status: "verified", supersedes: null, createdAt: new Date().toISOString(),
      };
      await state.store.appendLedger(entry);
      state.issues.push(entry);
      return { recorded: entry.citationLabel, severity: severity === "high" ? "Red (escalate)" : "Yellow (negotiate)",
        ...(missing.length ? { warning: `These words were not found and were left out: ${missing.join(", ")}` } : {}),
        left: state.maxIssues - state.issues.length };
    },
  });
  return { record_issue: recordIssue };
}

import type { ComplianceRun, LedgerEntry } from "../schemas/ledger.js";
import type { RuleCard } from "../schemas/rule-card.js";
import type { Position } from "../schemas/assessment.js";
import { newId } from "../schemas/common.js";
import type { CheckedElement } from "./assess.js";
import { aggregate, checklistOf } from "./scope.js";

/** Worst first: one unacceptable item makes the rule's position unacceptable. */
const POSITION_RANK: Record<Position, number> = { preferred: 0, fallback: 1, not_covered: 2, unacceptable: 3 };

export function worstPosition(positions: (Position | null | undefined)[]): Position | null {
  const known = positions.filter((p): p is Position => !!p);
  return known.length ? known.reduce((a, b) => POSITION_RANK[b] > POSITION_RANK[a] ? b : a) : null;
}

/** Who "we" are in this run, in the user's words: the ledger's perspective. */
export function perspectiveOf(run: ComplianceRun): string | null {
  const { ourSide, ourRole } = run.brief.facts;
  return ourSide && ourRole ? `${ourSide} (${ourRole})` : ourSide ?? ourRole ?? null;
}

/**
 * The only way a verdict enters the ledger: from checked Assessor output, one entry per rule. Quotes were already
 * matched against the document; an item whose quotes failed is needs_review, never met. An item where the independent
 * second check disagreed is needs_review and the entry is "disputed".
 */
export function ledgerEntriesFor(run: ComplianceRun, docIds: string[], cards: RuleCard[], elements: CheckedElement[],
  options: { hypothetical?: boolean; supersedes?: Map<string, string>; note?: string | null; externalDependencies?: string[];
    assumptions?: string[] } = {}): LedgerEntry[] {
  return cards.map(card => {
    const items = checklistOf(card).map(item => ({ item, found: elements.find(e => e.elementId === item.id) }));
    const verdict = aggregate(items.map(i => i.found?.status ?? "needs_review"));
    const rejected = items.some(i => i.found?.rejectedQuotes.length);
    const unanswered = items.filter(i => !i.found).length;
    const checked = items.map(i => i.found?.verification).filter(v => !!v);
    const disagreed = checked.some(v => !v!.agree);
    return {
      id: newId("L"), sessionId: run.sessionId, runId: run.id, kind: "requirement_check", documentIds: docIds,
      perspective: perspectiveOf(run), regimeId: card.regimeId, ruleId: card.id, citationLabel: card.citation.label,
      ruleSource: card.source, verdict,
      position: card.source === "playbook" ? worstPosition(items.map(i => i.found?.position)) ?? (verdict === "not_met" ? "not_covered" : null) : null,
      elements: items.map(({ item, found }) => ({ elementId: item.id, description: item.description,
        status: found?.status ?? "needs_review", quotes: found?.quotes ?? [], note: found?.reasoning ?? "Not answered" })),
      reasoning: items.map(i => i.found?.reasoning).filter(Boolean).join(" "),
      suggestedFix: null, assumptions: options.assumptions ?? [],
      conflicts: [...new Set(items.map(i => i.found?.conflict).filter((c): c is string => !!c))],
      externalDependencies: options.externalDependencies ?? [], hypothetical: options.hypothetical ?? false,
      verification: { quotes: rejected ? "repaired" : "pass", independent: !checked.length ? "skipped" : disagreed ? "disagree" : "agree",
        note: [options.note, rejected ? "Some quotes the model gave were not in the document and were removed." : null,
          unanswered ? `${unanswered} checklist item(s) were not answered.` : null,
          disagreed ? "An independent second check disagreed on at least one item; it needs review." : null,
          card.source === "unverified_law" ? "The requirement is not from the knowledge base: it is an unverified statement of the law." : null,
          card.source === "custom" ? `The requirement comes from the request (${card.regimeName.toLowerCase()}), not from a law.` : null,
        ].filter(Boolean).join(" ") || null,
        attempts: 1 },
      status: disagreed ? "disputed" : verdict === "needs_review" ? "needs_review" : "verified",
      supersedes: options.supersedes?.get(card.id) ?? null, createdAt: new Date().toISOString(),
    } satisfies LedgerEntry;
  });
}

/** Rules left without a verdict when the run stopped: recorded as needs_review so nothing silently disappears. */
export function notCheckedEntry(run: ComplianceRun, docIds: string[], ruleId: string, regimeId: string, citationLabel: string,
  source: RuleCard["source"], reason: string): LedgerEntry {
  return { id: newId("L"), sessionId: run.sessionId, runId: run.id, kind: "requirement_check", documentIds: docIds,
    perspective: perspectiveOf(run), regimeId, ruleId, citationLabel, ruleSource: source, verdict: "needs_review",
    position: null, elements: [], reasoning: reason, suggestedFix: null, assumptions: [], conflicts: [], externalDependencies: [],
    hypothetical: false, verification: { quotes: "pass", independent: "skipped", note: reason, attempts: 0 },
    status: "needs_review", supersedes: null, createdAt: new Date().toISOString() };
}

import type { Criterion } from "../schemas/brief.js";
import type { AnalysisDocument } from "../schemas/document.js";
import type { ScopeDecision } from "../schemas/ledger.js";
import type { RegimeInfo, RuleCard } from "../schemas/rule-card.js";
import { findSection, sectionLabel } from "./render.js";
import { MAX_BATCH } from "./scope.js";

/** The regime id of a run's own criteria. One per run, so it never collides with a KB law. */
export const CRITERIA_REGIME = "criteria";

/**
 * Tier 1-E: the knowledge-base law an "unverified law" criterion really names, if any. Live 2026-12-02: a law that IS
 * in the knowledge base was also checked as "unverified law" (16 results instead of 10), so its results were labelled
 * unverified and counted twice. Matches the regime's acronym or id as a whole word, or its full name.
 */
export function knowledgeBaseRegimeFor(criterion: Pick<Criterion, "law" | "title">, regimes: RegimeInfo[]): RegimeInfo | null {
  const named = `${criterion.law ?? ""} ${criterion.title}`.toLowerCase();
  const word = (w: string) => new RegExp(`(^|[^a-z0-9])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(named);
  return regimes.find(r => {
    const acronym = /^[A-Z][A-Z0-9-]{1,10}$/.test(r.shortName) ? r.shortName : null;
    const idHead = /^[a-z][a-z0-9]{2,10}(?=-|$)/.exec(r.id)?.[0] ?? null;
    return (acronym && word(acronym)) || (idHead && word(idHead) && idHead.length >= 3) ||
      (r.name.length >= 8 && named.includes(r.name.toLowerCase()));
  }) ?? null;
}

/**
 * Whether the provision an "unverified law" criterion names is in the knowledge base's version of that law. No
 * number named ("CCPA" alone) means the whole law, which is there. Numbers named ("§1798.100", "Article 28(3)") count
 * when any of them is the start of a provision's citation; numbers the knowledge base lacks (another part of the law,
 * such as its regulations) may be checked as unverified.
 */
export function provisionInKnowledgeBase(criterion: Pick<Criterion, "law" | "title">, cards: Pick<RuleCard, "citation">[]): boolean {
  // Provision numbers only: all of `law` ("CCPA § 1798.100"), and in the title only after a citation word, so "45-day
  // response" is not read as provision 45 (Gemini review 2026-12-04).
  const fromLaw = [...(criterion.law ?? "").matchAll(/\d+(?:\.\d+)*[a-z]?/gi)].map(m => m[0]);
  const fromTitle = [...criterion.title.matchAll(/(?:§+|\b(?:art(?:icle)?|sec(?:tion)?|rule|reg(?:ulation)?|para(?:graph)?|clause)\.?)\s*(\d+(?:\.\d+)*[a-z]?)/gi)].map(m => m[1]!);
  const numbers = [...fromLaw, ...fromTitle].map(n => n.toLowerCase())
    .filter(n => !/^(19|20)\d{2}$/.test(n)); // "Act of 2018" names a year, not a provision
  if (!numbers.length) return cards.length > 0;
  const labels = cards.map(c => ` ${c.citation.label.toLowerCase()}`);
  return numbers.some(n => labels.some(l => new RegExp(`[^0-9.]${n.replace(/\./g, "\\.")}(?![0-9])`).test(l)));
}

/** Whitespace and quote styles do not count when matching a rule to the skill's text. */
const squash = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim().toLowerCase();

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "item";

/**
 * Turns the request's own criteria into rule cards. Document and skill criteria take their text from the named
 * section, word for word; one whose document or section does not exist is rejected (reported, never guessed). A
 * user or unverified-law criterion needs text. Unverified laws are marked as such on the card and in every result.
 */
export function criteriaCards(criteria: Criterion[], documents: AnalysisDocument[], skills: { name: string; texts: string[] }[] = []): { regime: RegimeInfo; cards: RuleCard[];
  rejected: { title: string; reason: string }[] } {
  const cards: RuleCard[] = [];
  const rejected: { title: string; reason: string }[] = [];
  criteria.forEach((c, index) => {
    let text = c.text?.trim() ?? "";
    let label = c.title;
    if (c.source === "document" || c.source === "skill") {
      const doc = documents.find(d => d.id === c.docId);
      if (!doc) { rejected.push({ title: c.title, reason: `Document "${c.docId ?? ""}" is not in this conversation` }); return; }
      const section = c.sectionRef ? findSection(doc, c.sectionRef) : null;
      if (!section) { rejected.push({ title: c.title, reason: `Section "${c.sectionRef ?? ""}" was not found in ${doc.name}` }); return; }
      text = doc.text.slice(section.start, section.end).trim();
      label = `${doc.name} ${section.ref ?? sectionLabel(section).slice(0, 60)}`;
    } else if (!text) { rejected.push({ title: c.title, reason: "No requirement text was given" }); return; }
    let skillName: string | null = null;
    if (c.source === "skill_rule") {
      // A rule attributed to the skill must be the skill's own words: an agent cannot invent a rule and cite the skill.
      skillName = skills.find(s => s.texts.some(t => squash(t).includes(squash(text))))?.name ?? null;
      if (!skillName) { rejected.push({ title: c.title, reason: "This wording is not in the skill being followed; copy the rule exactly" }); return; }
    }
    if (c.source === "unverified_law") label = `${c.law?.trim() || c.title} (unverified)`;
    const id = `${CRITERIA_REGIME}:${index + 1}-${slug(c.title)}`;
    const regimeName = c.source === "unverified_law" ? `Not in the knowledge base: ${c.law?.trim() || c.title}`
      : c.source === "user" ? "Requirement stated by the user" : c.source === "skill" ? "Step of the user's uploaded instructions"
      : c.source === "skill_rule" ? `Rule from the skill "${skillName}"`
      : "Wording of another document";
    cards.push({ id, regimeId: CRITERIA_REGIME, regimeName, source: c.source === "unverified_law" ? "unverified_law" : "custom",
      citation: { label, path: [String(index + 1)] }, title: c.title, text, parentText: null, definitions: [], linked: [],
      tags: { addressees: [], documentTypes: [], triggers: null, checkable: true }, relations: [],
      checklist: c.checklist.map((description, i) => ({ id: `${id}#${i + 1}`, description, kind: "mandatory" as const, proofGuidance: null, traps: [] })),
      traps: [], positions: null, provenance: { publicationId: null, record: null, playbookQuote: null }, reviewStatus: "request" });
  });
  return { regime: { id: CRITERIA_REGIME, name: "Criteria from the request", shortName: "Criteria", jurisdiction: null, publicationId: null,
    ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.filter(c => c.checklist.length).length }, cards, rejected };
}

/**
 * Criteria and playbook positions are in scope because the user supplied them: code sets that scope directly (no
 * proposal, no correction), batched like any other rules.
 */
export function suppliedScope(regimeId: string, cards: RuleCard[], rejected: { title: string; reason: string }[] = []): ScopeDecision {
  return { regimeId, dropped: [], notes: [], unmatched: rejected.map(r => ({ citation: r.title, reason: r.reason })),
    items: cards.map((card, i) => ({ ruleId: card.id, regimeId, citationLabel: card.citation.label, group: "user" as const, status: "in" as const,
      reasons: ["Supplied by the user"], focus: false, batchKey: `${regimeId}#${Math.floor(i / MAX_BATCH) + 1}`, anyOfGroup: null })) };
}

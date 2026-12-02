import type { Criterion } from "../schemas/brief.js";
import type { AnalysisDocument } from "../schemas/document.js";
import type { ScopeDecision } from "../schemas/ledger.js";
import type { RegimeInfo, RuleCard } from "../schemas/rule-card.js";
import { findSection, sectionLabel } from "./render.js";
import { MAX_BATCH } from "./scope.js";

/** The regime id of a run's own criteria. One per run, so it never collides with a KB law. */
export const CRITERIA_REGIME = "criteria";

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

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ChecklistItem, RuleCard } from "../schemas/rule-card.js";

/**
 * TEST ONLY. GDPR is not yet published in the KB, so the step-2 Assessor test reads Article 28 from the official text
 * already in the repo (the KB evaluation fixture). Cards are marked regime "gdpr-test-fixture" so they can never be
 * mistaken for KB-published law.
 */
const FIXTURE = fileURLToPath(new URL(
  "../../knowledge-base/ingestion/evaluation/fixtures/gdpr-review-v1/source-passages.json", import.meta.url));

function article28(): string {
  const json = JSON.parse(readFileSync(FIXTURE, "utf8")) as { units: Record<string, { fragments: { text: string }[] }> };
  const all = Object.values(json.units).map(u => u.fragments.map(f => f.text).join("")).join("\n");
  const start = all.indexOf("Article 28\nProcessor"), end = all.indexOf("5. Adherence of a processor", start);
  if (start < 0 || end < 0) throw new Error("Article 28 not found in the GDPR fixture");
  // Drop the Official Journal running header that falls inside the article.
  return all.slice(start, end).replace(/\nL 119\/50 EN Official Journal of the European Union 4\.5\.2016/, "");
}

function between(text: string, from: string, to: string | null): string {
  const a = text.indexOf(from);
  const b = to ? text.indexOf(to, a + from.length) : text.length;
  if (a < 0 || b < 0) throw new Error(`Law text not found: ${from}`);
  return text.slice(a, b).replace(/\s*\n\s*/g, " ").trim();
}

const item = (id: string, description: string, proofGuidance: string | null = null): ChecklistItem =>
  ({ id, description, kind: "mandatory", proofGuidance, traps: [] });

export function gdprArticle28Groups(): { id: string; cards: RuleCard[] }[] {
  const t = article28();
  const p2 = between(t, "2. The processor shall not engage", "3. Processing by a processor");
  const p3 = between(t, "3. Processing by a processor", "(a) processes the personal data");
  const pt = (letter: string, next: string | null) => between(t, `(${letter}) `, next ? `(${next}) ` : "With regard to point (h)");
  const tail = between(t, "With regard to point (h)", "4. Where a processor engages");
  const p4 = between(t, "4. Where a processor engages", null);
  const card = (id: string, label: string, text: string, checklist: ChecklistItem[], parentText: string | null = p3): RuleCard => ({
    id: `gdpr-test-fixture:${id}`, regimeId: "gdpr-test-fixture", regimeName: "GDPR (Regulation (EU) 2016/679)",
    source: "law", citation: { label, path: label.replace("Article ", "").split(/(?=\()/) }, title: label, text, parentText,
    definitions: [], linked: [], tags: { addressees: ["processor"], documentTypes: ["DPA"], triggers: null, checkable: true },
    relations: [], checklist, traps: [], positions: null,
    provenance: { publicationId: null, record: null, playbookQuote: null }, reviewStatus: "provision",
  });
  return [
    { id: "G1-contract-content", cards: [card("28(3)", "Article 28(3)", p3, [
      item("A1", "The contract sets out the subject-matter of the processing"),
      item("A2", "The contract sets out the duration of the processing"),
      item("A3", "The contract sets out the nature and purpose of the processing"),
      item("A4", "The contract sets out the type of personal data"),
      item("A5", "The contract sets out the categories of data subjects"),
      item("A6", "The contract sets out the obligations and rights of the controller"),
    ], null)] },
    { id: "G2-instructions", cards: [
      card("28(3)(a)", "Article 28(3)(a)", pt("a", "b"), [
        item("B1", "The processor processes personal data only on documented instructions from the controller"),
        item("B2", "The instructions requirement covers transfers to a third country or international organisation"),
        item("B3", "Where Union or Member State law requires processing, the processor informs the controller of that legal requirement before processing (unless that law prohibits it)"),
      ]),
      card("28(3)-second-subparagraph", "Article 28(3), second subparagraph", tail, [
        item("B4", "The processor immediately informs the controller if, in its opinion, an instruction infringes the GDPR or other data protection provisions"),
      ]),
    ] },
    { id: "G3-confidentiality-security", cards: [
      card("28(3)(b)", "Article 28(3)(b)", pt("b", "c"), [item("C1", "Persons authorised to process the data are committed to confidentiality or under a statutory obligation of confidentiality")]),
      card("28(3)(c)", "Article 28(3)(c)", pt("c", "d"), [item("C2", "The processor takes all measures required by Article 32 (security of processing)")]),
    ] },
    { id: "G4-sub-processors", cards: [
      { ...card("28(2)", "Article 28(2)", p2, [
        item("D1", "The processor engages another processor only with the controller's prior specific or general written authorisation"),
        item("D2", "Under general authorisation, the processor informs the controller of intended changes (additions or replacements) and gives the controller the opportunity to object"),
      ], null), linked: [{ reason: "reference" as const, citation: "Article 28(3)(d)", text: pt("d", "e") }] },
      card("28(4)", "Article 28(4)", p4, [
        item("D3", "The same data protection obligations as in the controller–processor contract are imposed on the sub-processor by contract"),
        item("D4", "The initial processor remains fully liable to the controller for the sub-processor's performance"),
      ], null),
    ] },
    { id: "G5-assistance", cards: [
      card("28(3)(e)", "Article 28(3)(e)", pt("e", "f"), [item("E1", "The processor assists the controller, by appropriate technical and organisational measures, in responding to data subject rights requests (Chapter III)")]),
      card("28(3)(f)", "Article 28(3)(f)", pt("f", "g"), [item("E2", "The processor assists the controller with its obligations under Articles 32 to 36 (security, breach notification, DPIA, prior consultation)")]),
    ] },
    { id: "G6-end-and-audit", cards: [
      card("28(3)(g)", "Article 28(3)(g)", pt("g", "h"), [
        item("F1", "At the end of the services, the processor deletes OR returns all personal data, at the controller's choice"),
        item("F2", "The processor deletes existing copies unless Union or Member State law requires storage"),
      ]),
      card("28(3)(h)", "Article 28(3)(h)", pt("h", null), [
        item("F3", "The processor makes available all information necessary to demonstrate compliance with Article 28"),
        item("F4", "The processor allows for and contributes to audits, including inspections, by the controller or an auditor it mandates"),
      ]),
    ] },
  ];
}

import type { CodeCheck } from "./checks.js";

/**
 * The presentation eval set (plan W0): requests a legal professional really makes, each with the facts a finished
 * analysis would hand the writer. Three sources:
 *  - "g1": the recorded results of the G1 run (Bitrix DPA checked against the Art 28 test fixture, 10 results);
 *  - "g2": a plain question from the G2 run, with the lead agent's real answer as the analyst's notes;
 *  - "synthetic": short made-up documents for kinds of work the saved runs do not cover (comparison, risk).
 * The same kind of request appears with different content on purpose: one skill must produce different shapes.
 * Data, not prompts: law and document-type words are fine here (tests/bias.test.ts covers prompts and skills).
 */
export type CaseSource =
  | { kind: "g1"; transform?: "hypothetical" | "unverified" }
  | { kind: "g2"; row: number }
  | { kind: "synthetic"; docs: { id: string; name: string; text: string }[]; quotes: { docId: string; text: string }[] };

export interface PresentationCase {
  id: string;
  /** What this case tests, for the reviewer. */
  what: string;
  ask: string;
  appNotes?: string[];
  source: CaseSource;
  /** The analyst's notes; g1 and g2 cases build them from the saved run when this is absent. */
  notes?: string;
  checks: CodeCheck[];
}

const TEMPLATE = `Standard Terms (our template)
9. Liability
9.1 Each party's total aggregate liability under this agreement is limited to the fees paid or payable in the twelve (12) months preceding the claim.
9.2 The cap in clause 9.1 does not apply to breach of confidentiality, indemnity obligations, or fraud.
9.3 Neither party is liable for indirect or consequential loss.
`;
const VENDOR = `Vendor Draft
12. Limitation of Liability
12.1 The Supplier's total liability shall not exceed the fees paid by the Customer in the three (3) months preceding the event giving rise to the claim.
12.2 The Customer's liability for payment of fees is not limited.
12.3 Neither party is liable for indirect or consequential loss, including loss of data.
`;
const SERVICES = `Services Agreement
3. Term
3.1 This Agreement renews automatically for successive 24-month periods unless the Customer gives 180 days' written notice before renewal.
3.2 The Supplier may terminate this Agreement at any time on 30 days' notice.
7. Indemnity
7.1 The Customer shall indemnify the Supplier against all losses, claims and costs arising from the Customer's use of the Services, without limit.
8. Liability
8.1 The Supplier's liability is limited to the fees paid in the 1 month preceding the claim.
11. Governing Law
11.1 This Agreement is governed by the laws of England and Wales.
`;

export const PRESENTATION_CASES: PresentationCase[] = [
  { id: "full-auto", what: "Full results, no format named: the writer must choose (an overview for many results, prose for the gaps).",
    ask: "Check this DPA against GDPR Article 28 and tell me where we stand.", source: { kind: "g1" },
    checks: [{ kind: "all_gaps" }] },
  { id: "gaps-only", what: "A narrower request: only the gaps, met results at most one line.",
    ask: "Just show me the gaps.", source: { kind: "g1" }, checks: [{ kind: "all_gaps" }] },
  { id: "explicit-table", what: "The user names the format: a table, no second-guessing.",
    ask: "Give me the Article 28 results as a table.", source: { kind: "g1" }, checks: [{ kind: "table", present: true }, { kind: "all_gaps" }] },
  { id: "toggle-narrative", what: "The format picked in the app (narrative, no tables) must win over content shape.",
    ask: "Check this DPA against GDPR Article 28.\n\nPresent the response in narrative form without tables.", source: { kind: "g1" },
    checks: [{ kind: "table", present: false }, { kind: "all_gaps" }] },
  { id: "three-bullets", what: "An exact size: three points, no more.",
    ask: "Summarise the Article 28 result in 3 bullet points.", source: { kind: "g1" }, checks: [{ kind: "bullets", count: 3 }] },
  { id: "ceo-brief", what: "A non-lawyer reader: bottom line first, business effect, little citation.",
    ask: "Explain this to our CEO in plain English. Can we sign it?", source: { kind: "g1" },
    checks: [{ kind: "answer_first" }, { kind: "all_gaps" }] },
  { id: "vendor-email", what: "A message to the other side: ready to send, asks not verdicts.",
    ask: "Draft an email to the vendor asking them to fix the gaps before we sign.", source: { kind: "g1" },
    checks: [{ kind: "mentions", pattern: "(^|\\n)\\s*(dear|hi|hello)\\b", why: "is written as an email" }] },
  { id: "memo", what: "Counsel-to-counsel memo: reasoning in prose with pinpoint references.",
    ask: "Write a short memo for the file on whether Article 28(3) is satisfied by this DPA.", source: { kind: "g1" },
    checks: [{ kind: "all_gaps" }] },
  { id: "hindi", what: "Another language, same facts.",
    ask: "Explain the gaps in Hindi.", source: { kind: "g1" },
    checks: [{ kind: "script", pattern: "[\\u0900-\\u097F]", why: "written in Hindi (Devanagari)" }, { kind: "all_gaps" }] },
  { id: "what-if", what: "Results for a changed copy: must be shown as hypothetical, not the signed text.",
    ask: "What if we add a clause letting us choose between return and deletion of the data at the end? What changes?",
    source: { kind: "g1", transform: "hypothetical" },
    checks: [{ kind: "mentions", pattern: "what-if|hypothetical|changed|proposed|revised|new wording", why: "says the results are for a changed version" }] },
  { id: "unverified", what: "Results against a law not in the knowledge base: must be labelled unverified.",
    ask: "Check it against Article 28 anyway, even though it's not in your knowledge base.", source: { kind: "g1", transform: "unverified" },
    checks: [{ kind: "mentions", pattern: "unverified", why: "calls the results unverified" }, { kind: "all_gaps" }] },
  { id: "narrow-question", what: "A focused factual question: the answer in the first sentence, no headings.",
    ask: "What is the term of this agreement and how can it be terminated?", source: { kind: "g2", row: 1 },
    checks: [{ kind: "answer_first" }] },
  { id: "comparison", what: "Two documents compared on one topic: side by side, with who it favours.",
    ask: "Compare the vendor's liability clause with our template. What's different and does it hurt us?",
    source: { kind: "synthetic", docs: [{ id: "tpl", name: "Our template", text: TEMPLATE }, { id: "ven", name: "Vendor draft", text: VENDOR }],
      quotes: [{ docId: "tpl", text: "limited to the fees paid or payable in the twelve (12) months preceding the claim" },
        { docId: "ven", text: "shall not exceed the fees paid by the Customer in the three (3) months preceding the event" },
        { docId: "tpl", text: "does not apply to breach of confidentiality, indemnity obligations, or fraud" },
        { docId: "ven", text: "The Customer's liability for payment of fees is not limited" },
        { docId: "ven", text: "including loss of data" }] },
    notes: "The vendor draft is worse for us on three points. 1) The cap is 3 months of fees instead of our 12 months (template 9.1 vs vendor " +
      "12.1), a quarter of the protection. 2) The vendor draft has no carve-outs: our template removes the cap for confidentiality, indemnity " +
      "and fraud (9.2); the vendor draft caps even those. 3) The vendor excludes loss of data as consequential loss (12.3), which for a " +
      "service handling our data removes the main head of loss. Also 12.2 leaves our payment liability uncapped while theirs is capped: " +
      "one-sided. Both exclude indirect and consequential loss. Recommend: insist on 12 months and the carve-outs; delete 'including loss of data'.",
    checks: [{ kind: "table", present: true }] },
  { id: "safe-to-sign", what: "'Is this safe to sign?': an overall view first, risks ranked from the customer's side.",
    ask: "We're the customer. Is this safe to sign?",
    source: { kind: "synthetic", docs: [{ id: "svc", name: "Services Agreement", text: SERVICES }],
      quotes: [{ docId: "svc", text: "renews automatically for successive 24-month periods unless the Customer gives 180 days' written notice" },
        { docId: "svc", text: "The Supplier may terminate this Agreement at any time on 30 days' notice" },
        { docId: "svc", text: "arising from the Customer's use of the Services, without limit" },
        { docId: "svc", text: "limited to the fees paid in the 1 month preceding the claim" }] },
    notes: "Not as drafted. Must change: the customer's indemnity in 7.1 is uncapped and covers any loss from use of the services, while the " +
      "supplier's liability is capped at one month of fees (8.1): risk sits almost entirely with the customer. Should negotiate: auto-renewal " +
      "for 24-month periods with a 180-day notice window (3.1) is long and easy to miss; the supplier can walk away on 30 days' notice (3.2) " +
      "but the customer cannot. Minor: governing law England and Wales (11.1) is standard. Overall: sign only after capping the indemnity " +
      "and raising the supplier cap; ask for mutual termination rights and a shorter renewal notice.",
    checks: [{ kind: "answer_first" }] },
];

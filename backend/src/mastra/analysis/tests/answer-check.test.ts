import assert from "node:assert/strict";
import { test } from "node:test";
import { BriefSchema } from "../schemas/brief.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import { buildDocument } from "../utils/build-document.js";
import { notCheckedEntry } from "../utils/ledger.js";
import { renderReport } from "../utils/report.js";
import { namesCitation, quotedPassages, statedVerdict, validateAnswer } from "../utils/validate-answer.js";
import type { AnswerSources } from "../utils/validate-answer.js";

const doc = buildDocument({ id: "d1", sessionId: "s", name: "lease.pdf", order: 1, pageBreaks: [0, 60], text: `1. Rent
1.1 The tenant pays rent monthly in advance.
2. Termination
2.1 Either party may end this lease on three months' written notice to the other party.
` });
const run = { id: "run-1", sessionId: "s", brief: BriefSchema.parse({ documents: [{ docId: "d1" }], verbatim: "x" }), status: "complete" as const,
  facts: [], factConflicts: [], scope: [], notChecked: [], summary: null, usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0 }, createdAt: "", updatedAt: "" };
const entry = (label: string, verdict: LedgerEntry["verdict"], extra: Partial<LedgerEntry> = {}): LedgerEntry =>
  ({ ...notCheckedEntry(run, ["d1"], label, "act", label, "law", "r"), verdict, status: "verified", ...extra });
const sources = (ledger: LedgerEntry[] = [], extra: Partial<AnswerSources> = {}): AnswerSources =>
  ({ documents: [doc], lawTexts: ["A landlord shall give at least two months' notice before ending a residential lease."],
    userTexts: ["Is clause 2.1 fine? Our policy says notice must be at least three months long."], ledger, runsThisTurn: [], ...extra });

test("quotes: blockquotes and long inline quotes are checked; real ones, shortened ones, law text and the user's words pass", () => {
  const answer = [`Clause 2.1 says:`, `> "Either party may end this lease on three months' written notice to the other party."`,
    `Under clauses 1.1 and 2.1 the tenant "pays rent monthly in advance … three months' written notice" and section 5 of the Act requires "at least two months' notice before ending a residential lease".`,
    `About clause 2.1 you said "Our policy says notice must be at least three months long".`, `Short "quotes" in clause 1 are ignored.`].join("\n");
  assert.equal(quotedPassages(answer).length, 4);
  assert.deepEqual(validateAnswer(answer, sources()), []);
  const bad = validateAnswer(`> "Either party may end this lease at any time without notice to the other."`, sources());
  assert.deepEqual(bad.map(p => p.kind), ["quote"]);
  const inline = validateAnswer(`Clause 2.1 says "either party may end this lease at any time without notice".`, sources());
  assert.deepEqual(inline.map(p => p.kind), ["quote"], "an inline quote with its clause is checked too");
});

test("quotes: no false alarms on how real answers are written (patterns from the G2 run, 2026-11-30)", () => {
  const answer = [
    // Two short quotes on one line: the prose between them is not a quote.
    `It starts when the user clicks "I Accept" (or otherwise agrees), and it survives even after the services stop, ending on "deletion".`,
    // A defined term in bold quotes inside a quotation.
    `> "**"Notice"** means three months' written notice to the other party."`,
    // Quoted search terms and suggested prompts are not claims about the document.
    `I can also search for "despite anything to the contrary in this lease", or you could ask "compare the notice terms with our template".`,
    // A clause the document contains saying "will comply with" is not a compliance conclusion.
    `Clause 2.1: "Either party may end this lease on three months' written notice", and the tenant will comply with it.`,
  ].join("\n");
  const notice = buildDocument({ id: "d2", sessionId: "s", name: "x", order: 2, text: `1. Defs\n1.1 "Notice" means three months' written notice to the other party.\n` });
  assert.deepEqual(validateAnswer(answer, sources([], { documents: [doc, notice] })), []);
});

test("verdicts: a sentence about one rule must say what the record says; mixed or multi-rule sentences are left alone", () => {
  assert.equal(statedVerdict("Section 4 is not met."), "not_met");
  assert.equal(statedVerdict("Section 4 is partially met."), "partial");
  assert.equal(statedVerdict("Section 4 is met."), "met");
  assert.equal(statedVerdict("Section 4: Present."), "met");
  assert.equal(statedVerdict("| Section 4 | Gap |"), "not_met");
  assert.equal(statedVerdict("Section 4 requires review."), "needs_review");
  assert.equal(statedVerdict("| Section 4 | Not applicable |"), "not_applicable");
  assert.equal(statedVerdict("Article 28(3)(g): deletion is present, but no return option is given."), null);
  assert.equal(statedVerdict("Article 28(3)(a) has one gap on notifications."), null);
  assert.equal(statedVerdict("Partial: rent is met but notice is not addressed."), null);
  const ledger = [entry("Section 4", "partial"), entry("Section 4(a)", "met")];
  assert.deepEqual(validateAnswer("Section 4 is partially met. Section 4(a) is met.", sources(ledger)), []);
  assert.deepEqual(validateAnswer("| Section 4 | Partial |\n| Section 4(a) | ✅ Present |", sources(ledger)), []);
  const wrong = validateAnswer("Section 4 is fully met.\n| Section 4(a) | not met |", sources(ledger));
  assert.deepEqual(wrong.map(p => p.detail), ["Section 4 is recorded as partial, but the answer says met",
    "Section 4(a) is recorded as met, but the answer says not_met"]);
  const wrongLegal = validateAnswer("| Section 4 | Present |\n| Section 4(a) | Gap |", sources(ledger));
  assert.deepEqual(wrongLegal.map(p => p.detail), ["Section 4 is recorded as partial, but the answer says met",
    "Section 4(a) is recorded as met, but the answer says not_met"]);
  assert.deepEqual(validateAnswer("Section 4 and Section 4(a) are met.", sources(ledger)), [], "two rules in one sentence: not judged");
});

test("conclusions: 'compliant' needs a recorded check; saying you cannot tell is fine", () => {
  assert.deepEqual(validateAnswer("This lease is compliant with the Act.", sources()).map(p => p.kind), ["unrecorded_conclusion"]);
  assert.deepEqual(validateAnswer("I cannot say whether this lease is compliant without a check.", sources()), []);
  assert.deepEqual(validateAnswer("This lease is compliant with the Act.", sources([entry("Section 4", "met")])), []);
});

test("unverified laws must be called unverified; a check's gaps must not be left out", () => {
  const unverified = entry("Act X, section 12 (unverified)", "met", { ruleSource: "unverified_law" });
  assert.deepEqual(validateAnswer("Act X, section 12 is met.", sources([unverified])).map(p => p.kind), ["unverified_label"]);
  assert.deepEqual(validateAnswer("Act X, section 12 is met (unverified: not in the knowledge base).", sources([unverified])), []);
  const ledger = [entry("Section 4", "not_met"), entry("Section 5", "met")];
  const hidden = validateAnswer("Good news: Section 5 is met.", sources(ledger, { runsThisTurn: ["run-1"] }));
  assert.deepEqual(hidden.map(p => p.kind), ["hidden_gap"]);
  assert.deepEqual(validateAnswer("Section 5 is met; Section 4 is not met.", sources(ledger, { runsThisTurn: ["run-1"] })), []);
  const table = "| Article 28 requirement | Result |\n|---|---|\n| **(3)(g)** Return or deletion | Partially met |\n| **(3)(h)** Audits | Partially met |";
  assert.equal(namesCitation(table, "Article 28(3)(g)"), true);
  assert.equal(namesCitation(table, "Article 28(3)(h)"), true);
  assert.equal(namesCitation(table, "Article 28(3)(a)"), false);
  assert.equal(namesCitation("Only (3)(g) without the article number.", "Article 28(3)(g)"), false);
});

test("report writer: copied from the record, gaps first, quotes with pages, sources labelled", () => {
  const quote = { docId: "d1", start: doc.text.indexOf("Either party"), end: doc.text.indexOf("Either party") + 40, text: doc.text.slice(doc.text.indexOf("Either party"), doc.text.indexOf("Either party") + 40) };
  const ledger = [entry("Section 5", "met"), entry("Section 4", "not_met", { elements: [{ elementId: "x", description: "Notice of at least two months",
    status: "not_met", quotes: [quote], note: null }] }), entry("Act X (unverified)", "partial", { ruleSource: "unverified_law" })];
  const full = renderReport(ledger, [doc], "full");
  assert.ok(full.indexOf("## Section 4: gap") < full.indexOf("## Section 5: present"), "gaps first");
  assert.match(full, /> "Either party may end this lease on three" \(lease\.pdf, p\. 2\)/);
  assert.match(full, /Source: UNVERIFIED: law not in the knowledge base/);
  const gaps = renderReport(ledger, [doc], "gaps");
  assert.doesNotMatch(gaps, /## Section 5/);
  assert.match(renderReport(ledger, [doc], "summary"), /^Results: 1 gap, 1 partial, 1 present\./);
});

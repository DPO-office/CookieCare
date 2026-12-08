import assert from "node:assert/strict";
import { test } from "node:test";
import { BriefSchema } from "../schemas/brief.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import type { RegimeInfo } from "../schemas/rule-card.js";
import { InMemoryAnalysisStore } from "../storage.js";
import { settingsNote, withSessionDefaults } from "../tools/lead-tools.js";
import { buildDocument } from "../utils/build-document.js";
import { clauseRefNotes, resolveClauseRefs } from "../utils/clause-refs.js";
import { buildCoverage, coverageText } from "../utils/coverage.js";
import { knowledgeBaseRegimeFor, provisionInKnowledgeBase } from "../utils/criteria.js";
import { formatProblems, requestedFormats } from "../utils/format-check.js";
import { notCheckedEntry } from "../utils/ledger.js";
import { emptyFacts, expandMarkers } from "../utils/markers.js";
import { turnsOnPermission } from "../utils/reading.js";
import { tellsNotDone, uncheckedCitations, unprovenAbsences, validateAnswer } from "../utils/validate-answer.js";
import type { AnswerSources } from "../utils/validate-answer.js";

/**
 * Tier 1 (plan: ~/.claude/plans/lawyer-harness-plan.md): each test is one failure from the live Broadcore MSA test
 * conversations of 2026-12-02, reviewed by Codex against the PDF and the statutes.
 */

const msa = buildDocument({ id: "msa", sessionId: "s", name: "MSA - 2.pdf", order: 1, pageBreaks: [0, 120, 260], text: `1.0 Definitions
"Services" means the services described in an Order.
4.0 Limitations
Neither party is liable for indirect or consequential damages.
9.0 Notices
9.2 Notices must be in writing.
(a) by courier; or
(b) by email.
23.0 Confidentiality
Each party shall keep the other party's Information confidential and shall not use it except as may be necessary to perform its duties hereunder.
Annex 2 Security Measures
The Supplier shall maintain reasonable safeguards.
` });

const run = { id: "run-1", sessionId: "s", brief: BriefSchema.parse({ documents: [{ docId: "msa" }], verbatim: "x" }), status: "complete" as const,
  facts: [], factConflicts: [], scope: [], notChecked: [], summary: null, usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0 }, createdAt: "", updatedAt: "" };
const entry = (label: string, verdict: LedgerEntry["verdict"], extra: Partial<LedgerEntry> = {}): LedgerEntry =>
  ({ ...notCheckedEntry(run, ["msa"], label, "ccpa-text", label, "law", "r"), verdict, status: "verified", ...extra });
const sources = (extra: Partial<AnswerSources> = {}): AnswerSources =>
  ({ documents: [msa], lawTexts: [], userTexts: ["Check the MSA"], ledger: [], runsThisTurn: [], ...extra });

// ---------- A: "clause 4" is the document's clause 4 ----------

test("1-A: 'compare with clause 4' resolves to the document's 4.0, never to the 4th rule of a law", () => {
  const refs = resolveClauseRefs("Compare the CCPA terms with clause 4", [msa]);
  assert.equal(refs.length, 1);
  assert.equal(refs[0]!.matches.length, 1);
  assert.match(refs[0]!.matches[0]!.label, /Limitations/);
  const [note] = clauseRefNotes(refs);
  assert.match(note!, /"clause 4" is 4\.0 Limitations .*in MSA - 2\.pdf/);
});

test("1-A: sub-items, annexes and 'of the MSA' resolve; a law's article, lowercase letters and missing clauses do not", () => {
  assert.match(resolveClauseRefs("what does clause 9.2(a) say?", [msa])[0]!.matches[0]!.label, /9\.2\(a\)|\(a\)/);
  assert.match(resolveClauseRefs("Is Annex 2 enough?", [msa])[0]!.matches[0]!.label, /Annex 2/i);
  assert.match(resolveClauseRefs("read clause 23 of the MSA", [msa])[0]!.matches[0]!.label, /Confidentiality/);
  assert.deepEqual(resolveClauseRefs("Does it meet Article 28 of the GDPR?", [msa]), []);
  assert.deepEqual(resolveClauseRefs("this clause i think is fine", [msa]), []);
  const missing = clauseRefNotes(resolveClauseRefs("what about clause 14?", [msa]));
  assert.match(missing[0]!, /does not match any numbered part/);
  // "Article 5" that matches nothing is most likely a law's article: no note.
  assert.deepEqual(clauseRefNotes(resolveClauseRefs("and Article 5?", [msa])), []);
});

// ---------- B: "X is missing" needs proof ----------

test("1-B: 'no security measures at all' with no search is flagged; narrowed or searched claims are not", () => {
  const claim = "The agreement contains no security measures at all.";
  const sentences = (a: string) => [a];
  assert.equal(unprovenAbsences(claim, sentences(claim), sources()).length, 1);
  assert.equal(unprovenAbsences(claim, sentences(claim), sources({ searches: [{ docId: "msa", terms: ["security"], hits: 2, exact: true }] })).length, 0,
    "a search that found the places dealing with the topic backs it");
  assert.equal(unprovenAbsences(claim, sentences(claim), sources({ searches: [{ docId: "msa", terms: ["security measures"], hits: 0, exact: true }] })).length, 1,
    "an exact multi-word phrase not found proves little (the live failure)");
  assert.equal(unprovenAbsences(claim, sentences(claim), sources({ searches: [{ docId: "msa", terms: ["security measures"], hits: 3 }] })).length, 0,
    "a word search (any of the words) backs it");
  const narrowed = "I found no security wording in the sections I read.";
  assert.equal(unprovenAbsences(narrowed, sentences(narrowed), sources()).length, 0);
  const reading = "Section 9 does not require notice by registered post.";
  assert.equal(unprovenAbsences(reading, sentences(reading), sources()).length, 0, "a reading of one named clause is not an absence claim");
  const recorded = "The agreement has no clause limiting the purposes of use.";
  assert.equal(unprovenAbsences(recorded, sentences(recorded), sources({ ledger: [entry("Purpose limitation of use", "not_met")] })).length, 0,
    "a recorded not-met result on the topic backs it");
});

test("1-B: the absence problem reaches validateAnswer", () => {
  const kinds = validateAnswer("The only notification provisions in the contract are in clause 9.", sources()).map(p => p.kind);
  assert.ok(kinds.includes("unproven_absence"), kinds.join(","));
  for (const answer of ["There is no breach notification clause.", "No data-incident carve-out.", "No personal data return provision."]) {
    assert.ok(validateAnswer(answer, sources()).some(p => p.kind === "unproven_absence"), answer);
  }
  for (const answer of ["Section 23 has no breach notification clause.", "I found no data-incident carve-out in the sections I reviewed."]) {
    assert.ok(!validateAnswer(answer, sources()).some(p => p.kind === "unproven_absence"), answer);
  }
});

// ---------- C: law citations checked or labelled ----------

test("1-C: a law citation not read this turn is flagged unless labelled; parents, sub-points and document parts pass", () => {
  assert.deepEqual(uncheckedCitations("Security is required by §1798.140(ag)(1)(C).", sources()), ["§1798.140(ag)(1)(C)"]);
  assert.deepEqual(uncheckedCitations("Security is required by §1798.140(ag)(1)(C).", sources({ lawCitations: ["Cal. Civ. Code § 1798.140"] })), [],
    "a sub-point of a provision whose text was available");
  assert.deepEqual(uncheckedCitations("See §1798.100(a) (unverified, from general knowledge).", sources()), []);
  assert.deepEqual(uncheckedCitations("Article 28(3)(b) requires confidentiality.", sources({ ledger: [entry("Article 28, 3.(b)", "partial")] })), []);
  const contract = buildDocument({ id: "c", sessionId: "s", name: "c.pdf", order: 1, text: "Article 5 Term\nThe term is one year.\n" });
  assert.deepEqual(uncheckedCitations("Article 5 sets the term.", sources({ documents: [contract] })), [], "the document's own Article 5");
});

test("1-C: fine and penalty amounts must be in the law text or a document, or be labelled", () => {
  assert.deepEqual(uncheckedCitations("Fines can reach $7,500 per violation.", sources()), ["$7,500 (amount)"]);
  assert.deepEqual(uncheckedCitations("Fines can reach $7,500 per violation.", sources({ lawTexts: ["a civil penalty of not more than seven thousand five hundred dollars ($7,500) for each violation"] })), []);
  assert.deepEqual(uncheckedCitations("Fines can reach $7,500 per violation (unverified).", sources()), []);
  assert.deepEqual(uncheckedCitations("The fee is $7,500 a month.", sources()), [], "an amount that is not a fine or penalty is not checked");
});

// ---------- D: "Not done" is always shown ----------

test("1-D: every 'Not done' item must be told; a different language is not checked", () => {
  const item = "Compliance check: ccpa: requested but not checked (no provisions were put in scope)";
  assert.equal(tellsNotDone("The MSA has gaps under GDPR Article 28.", item), false);
  assert.equal(tellsNotDone("CCPA was requested but not checked: no provisions could be put in scope.", item), true);
  assert.equal(tellsNotDone("एमएसए में अनुच्छेद 28 के तहत कमियाँ हैं और सीसीपीए की जाँच नहीं हुई।", item), true);
  const kinds = validateAnswer("The MSA has gaps.", sources({ notDone: [item] })).map(p => p.kind);
  assert.ok(kinds.includes("hidden_not_done"));
});

// ---------- E: no "unverified law" for a law the knowledge base has ----------

test("1-E: a law in the knowledge base is matched; a part of it the KB lacks may stay unverified", () => {
  const regimes: RegimeInfo[] = [
    { id: "gdpr-legal-text", name: "General Data Protection Regulation (GDPR)", shortName: "GDPR", jurisdiction: "EU", publicationId: "p1", ruleCount: 2, taggedRuleCount: 0, checklistRuleCount: 0 },
    { id: "ccpa-legal-text", name: "California Consumer Privacy Act (CCPA)", shortName: "CCPA", jurisdiction: "US-CA", publicationId: "p2", ruleCount: 1, taggedRuleCount: 0, checklistRuleCount: 0 },
  ];
  assert.equal(knowledgeBaseRegimeFor({ law: "CCPA § 1798.100(d)", title: "Contract terms" }, regimes)?.id, "ccpa-legal-text");
  assert.equal(knowledgeBaseRegimeFor({ law: "Brazil LGPD Art. 39", title: "Operator duties" }, regimes), null);
  const ccpaCards = [{ citation: { label: "§ 1798.100", path: [] } }, { citation: { label: "§ 1798.140", path: [] } }];
  assert.equal(provisionInKnowledgeBase({ law: "CCPA § 1798.100(d)", title: "x" }, ccpaCards), true);
  assert.equal(provisionInKnowledgeBase({ law: "CCPA Regulations § 7051", title: "x" }, ccpaCards), false);
  assert.equal(provisionInKnowledgeBase({ law: "California Consumer Privacy Act of 2018", title: "x" }, ccpaCards), true, "a year is not a provision");
});

// ---------- F: the side is remembered ----------

test("1-F: saved settings merge, clear and fill a check's side when the agent leaves it out", async () => {
  const store = new InMemoryAnalysisStore();
  const id = await store.createSession("u");
  await store.saveSessionSettings(id, { ourSide: "Customer", ourRole: "customer", setBy: "agent" });
  await store.saveSessionSettings(id, { country: "United States" });
  assert.deepEqual(await store.getSessionSettings(id), { ourSide: "Customer", ourRole: "customer", setBy: "agent", country: "United States" });
  await store.saveSessionSettings(id, { country: null });
  assert.equal((await store.getSessionSettings(id)).country, undefined);

  const saved = await store.getSessionSettings(id);
  const filled = withSessionDefaults({ documents: [{ docId: "msa" }] }, saved);
  assert.equal(filled.facts?.ourSide, "Customer");
  const explicit = withSessionDefaults({ documents: [{ docId: "msa" }], facts: { ourSide: "Broadcore", statements: [] } }, saved);
  assert.equal(explicit.facts?.ourSide, "Broadcore", "what the agent passes (the user changed side) wins");
  assert.match(settingsNote(saved)!, /side: Customer \(customer\)/);
  assert.equal(settingsNote({}), null);
});

// ---------- G: "5 bullets" is counted ----------

test("1-G: explicit counts and shapes are read from the user's words, and only those", () => {
  assert.deepEqual(requestedFormats("Tell me in 5 bullet points: can we sign it?"), [{ kind: "bullets", count: 5 }]);
  assert.deepEqual(requestedFormats("give me three bullets"), [{ kind: "bullets", count: 3 }]);
  assert.deepEqual(requestedFormats("show it as a table"), [{ kind: "table" }]);
  assert.deepEqual(requestedFormats("answer in one paragraph"), [{ kind: "paragraphs", count: 1 }]);
  assert.deepEqual(requestedFormats("keep it under 150 words"), [{ kind: "words", max: 150 }]);
  assert.deepEqual(requestedFormats("what are the 3 points in clause 4?"), [], "points of a clause are not a format");
  assert.deepEqual(requestedFormats("is there a paragraph about audits?"), []);
});

test("1-G: 6 paragraphs for '5 bullet points' is a format problem; 5 bullets are fine", () => {
  const ask = "I'm the VP of Operations. Check this MSA against CCPA and tell me in 5 bullet points.";
  const six = ["No, don't sign it as-is.", "", "Risk one.", "", "Risk two.", "", "Risk three.", "", "Consequences.", "", "Next steps."].join("\n");
  assert.deepEqual(formatProblems(six, ask).map(p => p.kind), ["format"]);
  const five = ["- No, don't sign it as-is.", "- Risk one.", "- Risk two.", "- Risk three.", "- If not fixed: fines and claims."].join("\n");
  assert.deepEqual(formatProblems(five, ask), []);
});

// ---------- I: second check on permission readings ----------

test("1-I: met or partial readings that rest on a permission or consent go to the second check", () => {
  assert.equal(turnsOnPermission({ status: "met", reasoning: "Section 23 permits use with the customer's consent." }), true);
  assert.equal(turnsOnPermission({ status: "partial", reasoning: "Disclosure is allowed only to subcontractors." }), true);
  assert.equal(turnsOnPermission({ status: "met", reasoning: "Section 23 requires confidentiality for the term." }), false);
  assert.equal(turnsOnPermission({ status: "not_met", reasoning: "Nothing permits audits." }), false, "not_met is already checked");
});

// ---------- J: Gemini's two bugs ----------

test("1-J: 'Partial {{F1}}' does not repeat the verdict; 'would not satisfy' and 'gap against' are conclusions", () => {
  const facts = emptyFacts();
  facts.findings.set("F1", { id: "F1", citation: "Article 28(3)(b)", verdict: "partial", source: "law", disputed: false });
  assert.equal(expandMarkers("**Partial** {{F1}}", facts).text, "**Partial** Article 28(3)(b)");
  assert.equal(expandMarkers("{{F1}}", facts).text, "Article 28(3)(b): Partial");
  for (const s of ["This MSA would not satisfy Article 28 of the GDPR.", "There is a gap against the GDPR confidentiality duty."])
    assert.deepEqual(validateAnswer(s, sources()).map(p => p.kind).filter(k => k === "unrecorded_conclusion"), ["unrecorded_conclusion"], s);
});

// ---------- K: what the answer rests on ----------

test("1-K: the coverage record says what was read, searched, checked and not checked, from what was done", () => {
  const c = buildCoverage({ documents: [msa], reads: [{ docId: "msa", what: "4.0 Limitations" }],
    searches: [{ docId: "msa", terms: ["security"], hits: 2 }], ledger: [entry("§ 1798.100(d)", "not_met"), entry("§ 1798.140", "met")],
    runs: [run], quotesVerified: 3, side: "Customer", notDone: ["Compliance check: gdpr: requested but not checked"],
    regimeNames: { "ccpa-text": "CCPA" } });
  assert.equal(c.rules[0]!.count, 2);
  const text = coverageText(c);
  assert.match(text, /MSA - 2\.pdf \(3 pages\): read: 4\.0 Limitations/);
  assert.equal(c.documents[0]!.checkedInFull, false, "a recorded check does not imply every page was read");
  assert.match(text, /"security" in MSA - 2\.pdf \(2 places\)/);
  assert.match(text, /2 rules against CCPA \(knowledge base\)/);
  assert.match(text, /Read from the side of: Customer/);
  assert.match(text, /Not checked: Compliance check: gdpr/);
});

// ---------- Gemini review of Step 1 (chat ecf8a2e2, 2026-12-04) ----------

test("review 4: '7.0' is the parent of 7.1-7.9 (not their sibling), and 'clause 7' reads all of it", () => {
  const doc = buildDocument({ id: "d", sessionId: "s", name: "x.pdf", order: 1, text: `1.0 Definitions
Words.
7.0 Payment
Fees are payable monthly.
7.1 Invoices are due in 30 days.
7.2 Late payment bears interest.
8.0 Term
One year.
` });
  const s7 = doc.sections.find(s => s.ref === "7.0")!;
  assert.equal(s7.level, 1);
  assert.equal(doc.sections.find(s => s.ref === "7.1")!.parentId, s7.id);
  assert.equal(doc.sections.find(s => s.ref === "8.0")!.parentId, doc.sections.find(s => s.ref === "1.0")!.parentId, "8.0 is a top-level clause, like 1.0");
  assert.match(doc.text.slice(s7.start, s7.end), /Late payment/, "reading 7.0 includes 7.2");
});

test("review 1: a law article is checked even when the contract has a section with the same number", () => {
  const contract = buildDocument({ id: "c", sessionId: "s", name: "c.pdf", order: 1, text: "17 Termination\nEither party may terminate.\n" });
  assert.deepEqual(uncheckedCitations("Article 17(1)(a) GDPR gives a right to erasure.", sources({ documents: [contract] })), ["Article 17(1)(a)"]);
  const articled = buildDocument({ id: "a", sessionId: "s", name: "a.pdf", order: 1, text: "Article 5 Term\nThe term is one year.\n" });
  assert.deepEqual(uncheckedCitations("Article 5 sets the term.", sources({ documents: [articled] })), [], "the document's own words");
});

test("review 2: 'but' no longer passes the not-done check; the subject must be named", () => {
  const item = "Compliance check: ccpa: requested but not checked (no provisions were put in scope)";
  assert.equal(tellsNotDone("GDPR was checked, but Annex 3 was not covered.", item), false);
  assert.equal(tellsNotDone("CCPA was not checked: no provisions could be put in scope.", item), true);
});

test("review 3: a search that found nothing backs only a narrowed claim, not 'there is no X'", () => {
  const claim = "The agreement contains no security measures at all.";
  const zero = sources({ searches: [{ docId: "msa", terms: ["security"], hits: 0, exact: true }] });
  assert.equal(unprovenAbsences(claim, [claim], zero).length, 1);
  const narrowed = "A search of the agreement for \"security\" found no matches.";
  assert.equal(unprovenAbsences(narrowed, [narrowed], zero).length, 0);
  assert.equal(unprovenAbsences(claim, [claim], sources({ fullyRead: ["msa"] })).length, 0, "every page was read");
});

test("review 4: lowercase law names, lists of clauses, and outlines without numbered annexes", () => {
  assert.deepEqual(resolveClauseRefs("does it meet article 5 of gdpr?", [msa], ["GDPR", "gdpr"]), []);
  const both = resolveClauseRefs("compare clauses 4 and 23", [msa]);
  assert.deepEqual(both.map(r => r.matches[0]?.label.split(" ")[0]), ["4.0", "23.0"]);
  assert.deepEqual(resolveClauseRefs("articles 5 and 6 of gdpr", [msa], ["gdpr"]), [], "a law's list is dropped whole");
});

test("review 5: '45-day' in a title is not a provision number", () => {
  const ccpaCards = [{ citation: { label: "§ 1798.100", path: [] } }];
  assert.equal(provisionInKnowledgeBase({ title: "CCPA 45-day response" }, ccpaCards), true, "no provision named: the whole law, which the KB has");
  assert.equal(provisionInKnowledgeBase({ title: "Section 1798.100 notice" }, ccpaCards), true);
});

test("review 6: 'do not present this as a table' does not ask for a table", () => {
  assert.deepEqual(requestedFormats("Do not present this as a table, write prose."), []);
  assert.deepEqual(requestedFormats("Present this as a table."), [{ kind: "table" }]);
});

test("review 7: fenced JSON in an answer is data, not quotes or verdicts", () => {
  const answer = "Audit trail:\n```json\n{ \"clause\": \"Section 9.2\", \"text\": \"the supplier may assign this agreement without any consent at all\", \"source_url\": \"N/A\" }\n```";
  assert.deepEqual(validateAnswer(answer, sources()).map(p => p.kind), []);
});

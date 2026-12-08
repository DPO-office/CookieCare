import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { outlineView } from "../extraction/outline.js";
import { reconstructSource } from "../extraction/reconstruct.js";
import { parseCitation } from "../extraction/citation-grammar.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { enrichSemanticRelationships } from "../extraction/semantic-relationships.js";
import { groundedQuote } from "../extraction/graph-evidence.js";
import { buildDocumentModel } from "../extraction/document-model.js";
import { deterministicGraphCheck, FocusedGraphJudge } from "../evaluation/focused-graph-judge.js";
import type { JudgeInput } from "../evaluation/review-dataset.js";
import { doclingTexts, ownedCandidate, ownedSegment, rangeOf, type Part } from "./owned-candidate.js";

function fixture(texts: string[], structure: Array<[string[], string, Part[]?]>) {
  const map = buildSourceMap(doclingTexts(texts), 1);
  const candidate = ownedCandidate(map, structure.map(([address, kind, parts], i) =>
    ownedSegment(map, `s${i}`, address, kind, parts ?? [i])));
  return { map, candidate, draft: () => reconstructSource(map, candidate, detectReferences(map, "test-source")) };
}

const twoSections = () => fixture(["Section 1. Subject to section 2, comply with all applicable duties.",
  "Section 2. Keep a complete record of every transaction."], [[["Section 1"], "section"], [["Section 2"], "section"]]);

test("Docling markers stay separate from immutable text and reach the outline request", () => {
  const raw = doclingTexts(["(1) A duty."]);
  Object.assign(raw.texts[0]!, { label: "list_item", marker: "18.", enumerated: true });
  const map = buildSourceMap(raw, 1);
  assert.equal(map.text, "(1) A duty.");
  assert.equal(outlineView(map), '[src:0 p1 m="18."] (1) A duty.');
});

test("relative sub-section lists resolve to siblings in their own section", () => {
  const texts = ["7. Other duties.", "8. Other duties.", "9. (1) A first duty.", "(2) A second duty.", "(3) A third duty.",
    "(4) The provisions of sub-sections (1) and (3) do not apply.", "(5) Subject to notification, sub-sections (1) and (3) do not apply.",
    "10. Next duties."];
  const map = buildSourceMap(doclingTexts(texts), 1);
  const s9 = ["Section 9"];
  const f = fixture(texts, [[["Section 7"], "section"], [["Section 8"], "section"], [s9, "section", [rangeOf(map, "9.")]],
    [[...s9, "(1)"], "subsection", [rangeOf(map, "(1) A first duty.")]], [[...s9, "(2)"], "subsection", [3]],
    [[...s9, "(3)"], "subsection", [4]], [[...s9, "(4)"], "subsection", [5]], [[...s9, "(5)"], "subsection", [6]],
    [["Section 10"], "section", [7]]]);
  const d = f.draft(), byId = new Map(d.provisions.map(p => [p.id, p]));
  for (const number of [4, 5]) {
    const source = d.provisions.find(p => p.canonicalCitation === `Section 9(${number})`)!;
    const targets = d.relationships.filter(r => r.sourceProvisionId === source.id && r.status === "proposed")
      .flatMap(r => r.targetProvisionIds.map(id => byId.get(id)?.canonicalCitation));
    assert.deepEqual(targets.sort(), ["Section 9(1)", "Section 9(3)"]);
  }
});

test("explicit lists and nested clauses preserve every address level", () => {
  const read = (mention: string) => parseCitation(mention)!.targets.map(({ anchor, path }) => ({ anchor, path }));
  assert.deepEqual(read("sections 10 and 11"), [{ anchor: { kind: "section", number: "10" }, path: [] },
    { anchor: { kind: "section", number: "11" }, path: [] }]);
  assert.deepEqual(read("clause (a) of sub-section (7) of section 8"), [{ anchor: { kind: "section", number: "8" }, path: ["7", "a"] }]);
  assert.deepEqual(read("paragraphs (2) and (4) of article 6"), [{ anchor: { kind: "article", number: "6" }, path: ["2"] },
    { anchor: { kind: "article", number: "6" }, path: ["4"] }]);
});

test("external instrument qualifier prevents a local section collision", () => {
  const d = fixture(["Section 16. Local transfer provision.",
    "Section 29. Without prejudice to section 14A and section 16 of the Telecom Regulatory Authority of India Act, 1997, proceed."],
  [[["Section 16"], "section"], [["Section 29"], "section"]]).draft();
  for (const mention of ["section 14A", "section 16"]) {
    const relation = d.relationships.find(r => r.exactMention === mention)!;
    assert.equal(relation.status, "external_unavailable");
    assert.deepEqual(relation.targetProvisionIds, []);
    assert.match(relation.externalTarget!.instrumentHint, /Telecom/);
  }
});

test("model phrases wrapping citations and cross-section article ranges resolve cleanly", () => {
  const texts = [
    "Chapter III",
    "Section 2 Access",
    "Article 15 Right of access.",
    "Section 3 Rectification",
    "Article 16 Right to rectification.",
    "Article 17 Right to erasure.",
    "Article 23 Restrictions. The scope of the rights referred to in Articles 15 to 17 may be restricted, including the information referred to in Articles 15 and 16.",
  ];
  const f = fixture(texts, [
    [["Chapter III"], "chapter"],
    [["Chapter III", "Section 2"], "section"],
    [["Chapter III", "Section 2", "Article 15"], "article"],
    [["Chapter III", "Section 3"], "section"],
    [["Chapter III", "Section 3", "Article 16"], "article"],
    [["Chapter III", "Section 3", "Article 17"], "article"],
    [["Chapter III", "Article 23"], "article"],
  ]);
  const phrase = "the information referred to in Articles 15 and 16";
  const phraseStart = f.map.text.indexOf(phrase);
  f.candidate.references = [{
    start: phraseStart, end: phraseStart + phrase.length, exactMention: phrase,
    targetHint: phrase, targetSegmentIds: [], resolutionStatus: "pending", sourceSpans: [],
  }];
  const draft = f.draft();
  const byLabel = (label: string) => draft.provisions.find(p => p.label === label)!.id;

  const range = draft.relationships.find(r => r.exactMention === "Articles 15 to 17")!;
  assert.equal(range.relationType, "range_reference");
  assert.equal(range.status, "proposed");
  assert.equal(range.rangeTarget?.complete, true);
  assert.deepEqual(range.targetProvisionIds, [byLabel("Article 15"), byLabel("Article 16"), byLabel("Article 17")]);

  const phraseEdges = draft.relationships.filter(r => r.exactMention === phrase);
  assert.deepEqual(
    phraseEdges.map(r => [r.status, r.targetProvisionId]).sort(),
    [["proposed", byLabel("Article 15")], ["proposed", byLabel("Article 16")]].sort(),
  );
});

test("whitespace grounding maps to source and rejects ambiguous occurrences", () => {
  assert.deepEqual(groundedQuote("A  legal\ncondition.", "A legal condition."),
    { start: 0, end: 19, text: "A  legal\ncondition." });
  assert.equal(groundedQuote("section 2; section 2", "section 2"), null);
  assert.equal(groundedQuote("must comply", "may comply"), null);
});

const operative = "Subject to section 2";

test("competing interpretations retain the reference and request review", async () => {
  const f = twoSections();
  const result = await enrichSemanticRelationships(f.map, f.draft(), { model: "mock",
    async decide(input) { return { links: input.references.map(r => ({ relationId: r.relationId,
      kind: "depends_on", role: "controlling provision", evidenceQuote: input.sourceText, effectQuote: operative })), issues: [] }; },
    async discover(input) { return { links: input.sourceText.includes("Subject to") ? [{
      exactMention: "section 2", targetCitation: "Section 2", kind: "refers_to", role: "reference",
      evidenceQuote: input.sourceText, effectQuote: null, condition: null, typeProposal: null }] : [], issues: [] }; } });
  const relation = result.draft.relationships.find(r => r.exactMention === "section 2")!;
  assert.equal(relation.relationType, "explicit_reference");
  assert.equal(relation.semanticStatus, "needs_review");
  assert.equal(relation.status, "proposed");
});

test("ordinary reference cycles do not make retrieval incomplete", () => {
  const f = fixture(["Section 1. See section 2.", "Section 2. See section 1."], [[["Section 1"], "section"], [["Section 2"], "section"]]);
  const model = buildDocumentModel(f.map, f.draft());
  assert.ok(model.contextManifests.every(m => m.complete));
  assert.ok(model.contextManifests.every(m => m.omitted.length === 0));
});

test("reconstructSource suppresses heading self-links, whole-instrument self-names, resolves external EU/global laws, and rescues partial-range model misses", () => {
  const blocks = [
    "CHAPTER I\nGeneral provisions",
    "Section 1\nScope",
    "Article 1\n1. This Regulation applies alongside Directive 2002/58/EC and Regulation (EC) No 45/2001.",
    "Section 2\nAccess",
    "Article 2\n1. General rule under Article 4(1) and (2).",
    "CHAPTER II\nObligations",
    "Section 1\nDuties",
    "Article 3\n1. Rights laid down in Chapter I apply.",
    "Article 4\n1. See Articles 1 to 3.\n2. Second rule under point (a) of this paragraph.",
    "(a) Core duty.",
  ];
  const map = buildSourceMap(doclingTexts(blocks), 1);
  const r = (needle: string) => { const s = map.text.indexOf(needle); assert.ok(s >= 0, needle); return [s, s + needle.length] as const; };
  const [rangeStart, rangeEnd] = r("Articles 1 to 3");
  const [extStart, extEnd] = r("This Regulation applies alongside Directive 2002/58/EC");
  const [partStart, partEnd] = r("Article 4(1)");

  const candidate = {
    ...ownedCandidate(map, [
      ownedSegment(map, "ch1", ["Chapter I", "General provisions"], "chapter", [0]),
      ownedSegment(map, "ch1-s1", ["Chapter I", "Section 1", "Scope"], "section", [1]),
      ownedSegment(map, "a1", ["Chapter I", "Section 1", "Article 1"], "article", [2]),
      ownedSegment(map, "ch1-s2", ["Chapter I", "Section 2", "Access"], "section", [3]),
      ownedSegment(map, "a2", ["Chapter I", "Section 2", "Article 2"], "article", [4]),
      ownedSegment(map, "ch2", ["Chapter II", "Obligations"], "chapter", [5]),
      ownedSegment(map, "ch2-s1", ["Chapter II", "Section 1", "Duties"], "section", [6]),
      ownedSegment(map, "a3", ["Chapter II", "Section 1", "Article 3"], "article", [7]),
      ownedSegment(map, "a4", ["Chapter II", "Section 1", "Article 4"], "article", [rangeOf(map, "Article 4")]),
      ownedSegment(map, "a4-1", ["Chapter II", "Section 1", "Article 4", "1."], "paragraph", [rangeOf(map, "1. See Articles 1 to 3.")]),
      ownedSegment(map, "a4-2", ["Chapter II", "Section 1", "Article 4", "2."], "paragraph", [rangeOf(map, "2. Second rule under point (a) of this paragraph.")]),
      ownedSegment(map, "a4-2-a", ["Chapter II", "Section 1", "Article 4", "2.", "(a)"], "point", [9]),
    ], [
      // Partial model range where only Article 1 matched and Articles 2 & 3 had wrong section prefixes.
      { start: rangeStart, end: rangeEnd, exactMention: "Articles 1 to 3", targetHint: "Articles 1 to 3",
        targetSegmentIds: ["a1"], unresolvedTargets: ["Chapter I / Section 1 / Article 2", "Chapter I / Section 1 / Article 3"], sourceSpans: [] },
      // External law wrapped in a sentence mentioning "This Regulation".
      { start: extStart, end: extEnd, exactMention: "This Regulation applies alongside Directive 2002/58/EC",
        targetHint: "Directive 2002/58/EC", targetSegmentIds: [], unresolvedTargets: [], sourceSpans: [] },
      // Model read only "Article 4(1)" of "Article 4(1) and (2)"; detector covers the full list.
      { start: partStart, end: partEnd, exactMention: "Article 4(1)", targetHint: "Article 4(1)",
        targetSegmentIds: ["a4-1"], unresolvedTargets: [], sourceSpans: [] },
    ]),
    profile: { instrumentName: "Regulation (EU) 2016/679", selfNames: ["this Regulation"],
      levels: [{ name: "chapter", example: "CHAPTER I" }, { name: "section", example: "Section 1" },
        { name: "article", example: "Article 1" }, { name: "paragraph", example: "1." }, { name: "point", example: "(a)" }] },
  };
  const draft = reconstructSource(map, candidate, detectReferences(map, "test-version"));

  // Zero heading self-links ("Section 1", "CHAPTER I") and zero "this Regulation" junk unresolved links.
  assert.equal(draft.relationships.filter(rel => /^this regulation$/i.test(rel.exactMention)).length, 0);
  assert.equal(draft.relationships.filter(rel => rel.status === "ambiguous").length, 0);
  assert.equal(draft.relationships.filter(rel => (rel.reviewFlags ?? []).some(f => f.code === "self_reference")).length, 0);

  // External directives & (EC) No regulations are external_unavailable, never unresolved.
  const extLinks = draft.relationships.filter(rel => rel.status === "external_unavailable");
  assert.ok(extLinks.some(rel => rel.externalTarget?.instrumentHint === "Directive 2002/58/EC"));
  assert.ok(extLinks.some(rel => rel.externalTarget?.instrumentHint === "Regulation (EC) No 45/2001"));

  // Partial model range "Articles 1 to 3" rescued cleanly to all 3 articles with zero unresolved edges.
  const rangeEdges = draft.relationships.filter(rel => rel.exactMention === "Articles 1 to 3");
  assert.equal(rangeEdges.filter(rel => rel.status === "unresolved").length, 0);
  assert.equal(rangeEdges.filter(rel => rel.status === "proposed").length, 3);

  // "Chapter I" resolved cleanly despite titled address ["Chapter I", "General provisions"].
  const chLink = draft.relationships.find(rel => rel.exactMention === "Chapter I");
  assert.equal(chLink?.status, "proposed");

  // "Article 4(1)" is not flagged partial_citation because the enclosing "Article 4(1) and (2)" list covers (2).
  const a4Part = draft.relationships.find(rel => rel.exactMention === "Article 4(1)");
  assert.equal((a4Part?.reviewFlags ?? []).some(f => f.code === "partial_citation"), false);
});

test("empty focused evidence is review-required and complete-graph absence is factual", async () => {
  const input: JudgeInput = { caseId: "sample", method: "source_backed_comparison", grading: {}, evaluationScope: null,
    expected: { "inherited-condition:x": { children: ["Section 8(7)(a)"], parent_text: "unless required" } },
    forbidden: [], source: [], evidence: [{ ref: "graph", value: { provisions: [], relationships: [] } }] };
  const judge = new FocusedGraphJudge({ model: "mock", async judge() { throw new Error("Should not call the model"); } });
  const result = await judge.judge(input);
  assert.equal(result.fields[0]!.verdict, "needs_review");
  assert.match(result.fields[0]!.reason, /missing_evidence/);
  const full = { ...input, evidence: [{ ref: "graph", value: { selection: { completeGraph: true }, provisions: [], relationships: [] } }] };
  assert.equal(deterministicGraphCheck(full, "edge:a -> b", { from: "a", to: "b", relation: "explicit_reference" })?.verdict, "fail");
});

test("conflicting semantic meanings stay visible but cannot drive retrieval", async () => {
  const f = twoSections();
  const result = await enrichSemanticRelationships(f.map, f.draft(), { model: "mock",
    async decide(input) { return { links: input.references.map(r => ({ relationId: r.relationId,
      kind: "depends_on", role: "controlling provision", evidenceQuote: input.sourceText.replace(/\s+/g, " "),
      effectQuote: operative })), issues: [] }; },
    async discover(input) { return { links: input.sourceText.includes("Subject to") ? [{
      exactMention: "section 2", targetCitation: "Section 2", kind: "exempts_from", role: "claimed exemption",
      evidenceQuote: input.sourceText, effectQuote: operative, condition: null, typeProposal: null }] : [], issues: [] }; } });
  const relation = result.draft.relationships.find(r => r.exactMention === "section 2")!;
  assert.equal(relation.semanticStatus, "needs_review");
  assert.ok(relation.semanticIssues!.some(issue => /Conflicting/.test(issue)));
  const context = buildDocumentModel(f.map, result.draft).contextManifests.find(m => m.targetProvisionId === relation.sourceProvisionId)!;
  assert.equal(context.complete, false);
  assert.ok(context.unresolvedRelationshipIds.includes(relation.id));
  assert.ok(!context.includedProvisionIds.includes(relation.targetProvisionId!));
});

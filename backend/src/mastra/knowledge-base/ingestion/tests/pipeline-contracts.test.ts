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

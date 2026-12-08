import { buildDocumentModel } from "../extraction/document-model.js";
import { DoclingPdfExtractor } from "../extraction/docling-pdf.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { reconstructSource } from "../extraction/reconstruct.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { validateReconstruction } from "../extraction/validate-reconstruction.js";
import { singleSourceRange } from "../extraction/owned-text.js";
import { enrichSemanticRelationships } from "../extraction/semantic-relationships.js";
import { focusGraphJudgeInput } from "../evaluation/focused-graph-judge.js";
import { doclingTexts, ownedCandidate, ownedPart, ownedSegment } from "./owned-candidate.js";

function fixture() {
  const map = buildSourceMap(doclingTexts(["Section 33", "(1) After giving the", "24 of 1997.",
    "person a hearing, impose the penalty in the Schedule.", "THE SCHEDULE [See section 33(1)]"]), 1);
  map.spans[2]!.layoutZone = "margin_note";
  const candidate = ownedCandidate(map, [ownedSegment(map, "s33", ["Section 33"], "section", [0]),
    ownedSegment(map, "s33_1", ["Section 33", "(1)"], "subsection", [1, 3], [{ kind: "margin_note", parts: [2] }]),
    ownedSegment(map, "schedule", ["The Schedule"], "schedule", [4])]);
  return { map, candidate, part: (i: number) => ownedPart(map, i),
    draft: () => reconstructSource(map, candidate, detectReferences(map, "version-1")) };
}

test("owned pieces exclude margin notes, retain parent text and assign the reference to its legal owner", () => {
  const f = fixture(), draft = f.draft();
  const clause = draft.provisions.find(p => p.canonicalCitation === "Section 33(1)")!;
  assert.equal(clause.text, "(1) After giving the\nperson a hearing, impose the penalty in the Schedule.");
  assert.equal(clause.attachments?.length, 1);
  assert.ok(!draft.provisions.find(p => p.canonicalCitation === "Section 33")!.text.includes("24 of"));
  const offset = clause.text.indexOf("the Schedule");
  assert.equal(singleSourceRange(clause, offset, offset + 12)?.start, f.map.text.indexOf("the Schedule"));
  const reference = draft.relationships.find(r => r.exactMention === "the Schedule")!;
  assert.equal(reference.sourceProvisionId, clause.id);
  assert.equal(reference.targetProvisionId, draft.provisions.find(p => p.kind === "schedule")!.id);
  assert.equal(reference.relationType, "explicit_reference");
  const report = validateReconstruction("version-1", f.map, draft);
  assert.ok(!report.issues.some(i => ["invalid_provision_span", "duplicate_ownership", "invalid_address"].includes(i.code)), JSON.stringify(report));
});

test("ownership validation catches collisions and uncovered source without counting parent aggregation twice", () => {
  const f = fixture();
  f.candidate.segments.push({ ...f.candidate.segments[1]!, id: "duplicate", address: ["Section 33", "(1)"] });
  const report = validateReconstruction("version-1", f.map, f.draft());
  assert.ok(report.issues.some(i => i.code === "duplicate_ownership"));
  assert.ok(report.issues.some(i => i.code === "duplicate_citation"));
  f.candidate.segments.splice(3);
  f.candidate.segments[1]!.bodyRanges = [f.part(1)];
  assert.ok(validateReconstruction("version-1", f.map, f.draft()).issues.some(i => i.code === "unclassified_text"));
});

test("a legal effect without operative wording in the provision's own text stays a plain reference", async () => {
  const f = fixture();
  const result = await enrichSemanticRelationships(f.map, f.draft(), { model: "mock",
    async decide(request) { return { links: request.references.map(r => ({ relationId: r.relationId,
      kind: "exempts_from", role: "referenced provision", evidenceQuote: request.sourceText, effectQuote: null })), issues: [] }; } });
  const relation = result.draft.relationships.find(r => r.exactMention === "section 33(1)")!;
  assert.equal(relation.relationType, "explicit_reference");
  assert.equal(relation.semanticStatus, "needs_review");
  assert.equal(relation.status, "proposed");
  assert.deepEqual(result.report.notAnalyzedRelationIds, [], "a decision with problems is still a saved decision");
});

test("array-valued facts select the relevant saved provision and never the first Gazette record", () => {
  const f = fixture(), draft = f.draft();
  const request = { caseId: "S2-02", method: "source_backed_comparison" as const, grading: {}, evaluationScope: null,
    expected: { facts: ["person a hearing", "penalty in the Schedule"] }, forbidden: [],
    source: [{ ref: "section:33(1)", text: "source for rubric" }],
    evidence: [{ ref: "graph", value: { provisions: [{ id: "gazette", text: "Gazette" }, ...draft.provisions], relationships: [] } }] };
  const evidence = focusGraphJudgeInput(request, "facts", request.expected.facts).evidence[0]!.value as any;
  assert.ok(evidence.detailedProvisions.some((p: any) => p.canonicalCitation === "Section 33(1)" || p.id === draft.provisions[1]!.id));
  assert.ok(!evidence.detailedProvisions.some((p: any) => p.id === "gazette"));
  assert.throws(() => focusGraphJudgeInput({ ...request, source: [], evidence: [{ ref: "graph", value: {
    provisions: [{ id: "gazette", text: "Gazette" }], relationships: [] } }] }, "facts", ["unrelated requirement"]), /missing/i);
});

test("parents resolve from full addresses without numbering rewrites", () => {
  const f = fixture();
  const draft = f.draft();
  assert.equal(draft.provisions[1]!.parentId, draft.provisions[0]!.id);
  f.candidate.segments[0]!.address = ["Section 1798.105"];
  f.candidate.segments[1]!.address = ["Section 1798.105", "(aa)"];
  const decimal = f.draft();
  assert.equal(decimal.provisions[1]!.canonicalCitation, "Section 1798.105(aa)");
  assert.equal(decimal.provisions[1]!.parentId, decimal.provisions[0]!.id);
});

test("a missing native extractor fails instead of substituting a legal test fixture", async () => {
  const previousUrl = process.env.DOCLING_SERVICE_URL, previousMode = process.env.NODE_ENV;
  try {
    delete process.env.DOCLING_SERVICE_URL;
    process.env.NODE_ENV = "test";
    const extractor = new DoclingPdfExtractor();
    const missing = Object.assign(new Error("missing native module"), { code: "MODULE_NOT_FOUND" });
    (extractor as any).pipelinePromise = Promise.reject(missing);
    await assert.rejects(extractor.extract(new Uint8Array([37, 80, 68, 70]), "different-law.pdf"),
      /No substitute PDF text was used/);
  } finally {
    if (previousUrl === undefined) delete process.env.DOCLING_SERVICE_URL; else process.env.DOCLING_SERVICE_URL = previousUrl;
    if (previousMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousMode;
  }
});

test("a model-owned row joins its cells across physical Docling tables", () => {
  const f = fixture();
  f.candidate.segments[0]!.type = "table";
  f.candidate.segments[0]!.address = ["Table"];
  f.candidate.segments[1]!.type = "table_row";
  f.candidate.segments[1]!.address = ["Table", "Row 1"];
  Object.assign(f.map.spans[1]!, { kind: "table_cell", itemRef: "#/tables/0", row: 1, column: 1, page: 1 });
  Object.assign(f.map.spans[3]!, { kind: "table_cell", itemRef: "#/tables/1", row: 0, column: 1, page: 2 });
  const model = buildDocumentModel(f.map, f.draft());
  assert.equal(model.tables.length, 1);
  assert.equal(model.tables[0]!.sourceItemRefs.length, 2);
  assert.equal(model.tables[0]!.cells.length, 1);
  assert.deepEqual(model.tables[0]!.cells[0]!.pages, [1, 2]);
  assert.ok(model.tables[0]!.cells[0]!.text.includes("person a hearing"));
});

test("citations start at the citable unit, keep the chapter in the path, and widen only to stay unique", () => {
  const map = buildSourceMap(doclingTexts(["CHAPTER III", "Section 1", "Article 12", "1. Transparency.",
    "CHAPTER IV", "Section 1", "Explanation.- A note.", "THE SCHEDULE", "Breach of article 12."]), 1);
  const draft = reconstructSource(map, ownedCandidate(map, [
    ownedSegment(map, "c3", ["Chapter III"], "chapter", [0]),
    ownedSegment(map, "c3s1", ["Chapter III", "Section 1"], "section", [1]),
    ownedSegment(map, "a12", ["Chapter III", "Section 1", "Article 12"], "article", [2]),
    ownedSegment(map, "a12p1", ["Chapter III", "Section 1", "Article 12", "(1)"], "paragraph", [3]),
    ownedSegment(map, "c4", ["Chapter IV"], "chapter", [4]),
    ownedSegment(map, "c4s1", ["Chapter IV", "Section 1"], "section", [5]),
    ownedSegment(map, "c4s1e", ["Chapter IV", "Section 1", "Explanation"], "explanation", [6]),
    ownedSegment(map, "schedule", ["THE SCHEDULE"], "schedule", [7]),
    ownedSegment(map, "table", ["THE SCHEDULE", "Table"], "table", []),
    ownedSegment(map, "row", ["THE SCHEDULE", "Table", "Row 3"], "table_row", [8]),
  ]), detectReferences(map, "v"));
  const cite = (id: string) => draft.provisions.find(p => p.candidateSegmentId === id)!.canonicalCitation;
  assert.equal(cite("a12p1"), "Article 12(1)");
  assert.equal(cite("c3s1"), "Chapter III, Section 1", "two grouping sections numbered 1 are told apart by their chapter");
  assert.equal(cite("c4s1e"), "Chapter IV, Section 1, Explanation");
  assert.equal(cite("row"), "THE SCHEDULE, Row 3", "an untitled table is layout, not part of the citation");
  assert.deepEqual(draft.provisions.find(p => p.candidateSegmentId === "a12p1")!.structuralPath,
    ["Chapter III", "Section 1", "Article 12", "(1)"]);
});

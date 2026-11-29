import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { buildDocumentModel } from "../extraction/document-model.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { reconstructSource } from "../extraction/reconstruct.js";
import type { SourceMap } from "../extraction/source-map.js";
import { sourceLocations } from "../extraction/structure-provider.js";
import { validateReconstruction } from "../extraction/validate-reconstruction.js";
import { ownedCandidate, ownedSegment } from "./owned-candidate.js";

function range(text: string, quote: string, occurrence = 0) {
  let start = -1, from = 0;
  for (let i = 0; i <= occurrence; i++) { start = text.indexOf(quote, from); from = start + quote.length; }
  if (start < 0) throw new Error(`Missing fixture quote: ${quote}`);
  return { start, end: start + quote.length };
}
const parts = (...ranges: Array<{ start: number; end: number }>) => ranges.map(r => [r.start, r.end] as [number, number]);

test("document model preserves all nine structural risk categories", () => {
  const text = [
    "CHAPTER I", "Rule 8 refers to Third Schedule and Act 2020.",
    "(1) A covered controller must keep records.", "Third Schedule", "controller", "Meaning", "person",
    "Recital covered controller records safeguards", "Custom explanatory material",
  ].join("\n");
  const chapter = range(text, "CHAPTER I"), rule = range(text, "Rule 8 refers to Third Schedule and Act 2020."),
    child = range(text, "(1) A covered controller must keep records."), schedule = range(text, "Third Schedule", 1),
    controller = range(text, "controller", 1), meaning = range(text, "Meaning"), person = range(text, "person"),
    recital = range(text, "Recital covered controller records safeguards"), unknown = range(text, "Custom explanatory material");
  const baseSpan = (span: { start: number; end: number }, itemRef: string, page: number) => ({ ...span,
    itemRef, page, provenance: [{ page_no: page }], kind: "text" as const, blockType: "paragraph",
    extractionWarnings: [] as string[] });
  const map: SourceMap = { schemaVersion: 1, text,
    textHash: createHash("sha256").update(text).digest("hex"),
    spans: [baseSpan(chapter, "chapter", 1), baseSpan(rule, "rule", 1), baseSpan(child, "child", 2),
      baseSpan(schedule, "schedule", 2),
      { ...baseSpan(controller, "table", 2), kind: "table_cell", blockType: "table_cell",
        row: 0, column: 0, rowSpan: 1, columnSpan: 1, isHeader: true },
      { ...baseSpan(meaning, "table", 2), kind: "table_cell", blockType: "table_cell",
        row: 0, column: 1, rowSpan: 1, columnSpan: 1, isHeader: true },
      { ...baseSpan(person, "table", 3), kind: "table_cell", blockType: "table_cell",
        row: 1, column: 1, rowSpan: 1, columnSpan: 1, isHeader: false,
        extractionWarnings: ["uncertain_merged_cell"] },
      baseSpan(recital, "recital", 3), baseSpan(unknown, "custom", 3)],
    pages: [{ physicalPage: 1, printedPageLabel: null, width: 1, height: 1, itemCount: 2, status: "mapped" },
      { physicalPage: 2, printedPageLabel: null, width: 1, height: 1, itemCount: 3, status: "mapped" },
      { physicalPage: 3, printedPageLabel: null, width: 1, height: 1, itemCount: 3, status: "mapped" },
      { physicalPage: 4, printedPageLabel: null, width: 1, height: 1, itemCount: 0, status: "missing" }],
    warnings: ["No mapped text on physical page 4"], status: "needs_review" };
  const candidate = ownedCandidate(map, [
    ownedSegment(map, "chapter", ["Chapter I"], "chapter", parts(chapter)),
    ownedSegment(map, "rule", ["Chapter I", "Rule 8"], "rule", parts(rule)),
    ownedSegment(map, "child", ["Chapter I", "Rule 8", "(1)"], "paragraph", parts(child)),
    ownedSegment(map, "schedule", ["Third Schedule"], "schedule", parts(schedule, controller, meaning)),
    ownedSegment(map, "definition", ["Third Schedule", "Definition"], "definition", parts(person)),
    ownedSegment(map, "recital", ["Recital"], "recital", parts(recital)),
    ownedSegment(map, "unknown", ["Custom explanatory material"], "unknown", parts(unknown)),
  ], [
    { ...range(text, "Third Schedule", 0), exactMention: "Third Schedule", targetSegmentIds: ["schedule"],
      targetHint: "Third Schedule", resolutionStatus: "resolved", sourceSpans: sourceLocations(map, range(text, "Third Schedule", 0)) },
    { ...controller, exactMention: "controller", targetSegmentIds: ["definition"], targetHint: "controller",
      resolutionStatus: "resolved", sourceSpans: sourceLocations(map, controller) },
  ]);
  const draft = reconstructSource(map, candidate, detectReferences(map, "gdpr-v1"));
  const document = buildDocumentModel(map, draft, 10_000);
  assert.ok(draft.provisions.some(provision => provision.kind === "unknown" && provision.status === "needs_review"));
  assert.ok(draft.provisions.find(provision => provision.candidateSegmentId === "child")!.inheritedParentIds.length >= 2);
  // The model resolved this mention, so the pattern detector does not add a second, overlapping relation.
  assert.deepEqual(document.relationships.filter(relation => relation.start === range(text, "Third Schedule", 0).start)
    .map(relation => [relation.detectedBy, relation.status]), [[["model"], "proposed"]]);
  const ruleId = draft.provisions.find(provision => provision.candidateSegmentId === "rule")!.id;
  const definitionId = draft.provisions.find(provision => provision.candidateSegmentId === "definition")!.id;
  assert.ok(document.contextManifests.find(manifest => manifest.targetProvisionId === ruleId)!
    .includedProvisionIds.includes(definitionId));
  assert.deepEqual(document.tables[0]?.headerCells.map(cell => cell.text), ["controller", "Meaning"]);
  assert.equal(document.tables[0]?.continuationStatus, "continued");
  // No sentence says where the table definition applies: its schedule is assumed, and a reviewer must confirm it.
  assert.deepEqual([document.definitionScopes[0]?.basis, document.definitionScopes[0]?.scopeProvisionIds],
    ["unclaimed", [draft.provisions.find(provision => provision.candidateSegmentId === "schedule")!.id]]);
  assert.equal(document.definitionScopes[0]?.reviewStatus, "needs_review");
  assert.ok(document.inferredLinkCandidates.length > 0);
  assert.ok(document.relationships.some(relation => relation.status === "external_unavailable" &&
    relation.externalTarget?.versionStatus === "unresolved"));
  assert.ok(document.sourceQualityIssues.some(issue => issue.code === "missing_or_empty_page"));
  assert.ok(document.sourceQualityIssues.some(issue => issue.code === "uncertain_merged_cell"));
  const report = validateReconstruction("gdpr-v1", map, draft, document);
  assert.equal(report.status, "needs_review");
  assert.ok(report.issues.some(issue => issue.code === "unknown_structure"));
  assert.ok(report.issues.some(issue => issue.code === "unavailable_external_source"));
  assert.ok(report.issues.some(issue => issue.code === "damaged_table"));
  assert.ok(report.issues.some(issue => issue.code === "heuristic_relationship"));
});

test("document directory resolves relative and ranged references without collapsing their targets", () => {
  const text = "Article 12\n(1) See paragraph 2 of this Article and Articles 12–13.\n(2) Target.\nArticle 13\nBody.";
  const article12Label = range(text, "Article 12"), paragraph1 = range(text, "(1) See paragraph 2 of this Article and Articles 12–13."),
    paragraph2 = range(text, "(2) Target."), article13Label = range(text, "Article 13");
  const map: SourceMap = { schemaVersion: 1, text, textHash: createHash("sha256").update(text).digest("hex"),
    spans: [{ start: 0, end: text.length, itemRef: "doc", page: 1, provenance: [{ page_no: 1 }],
      kind: "text", blockType: "paragraph", extractionWarnings: [] }],
    pages: [{ physicalPage: 1, printedPageLabel: null, width: 1, height: 1, itemCount: 1, status: "mapped" }],
    warnings: [], status: "mapped" };
  const candidate = ownedCandidate(map, [
    ownedSegment(map, "a12", ["Article 12"], "article", parts(article12Label)),
    ownedSegment(map, "p1", ["Article 12", "(1)"], "paragraph", parts(paragraph1)),
    ownedSegment(map, "p2", ["Article 12", "(2)"], "paragraph", parts(paragraph2)),
    ownedSegment(map, "a13", ["Article 13"], "article", parts({ start: article13Label.start, end: text.length })),
  ]);
  const draft = reconstructSource(map, candidate, detectReferences(map, "version"));
  const p2 = draft.provisions.find(provision => provision.candidateSegmentId === "p2")!;
  const relative = draft.relationships.find(relation => relation.exactMention.startsWith("paragraph 2"))!;
  assert.equal(relative.status, "proposed");
  assert.deepEqual(relative.targetProvisionIds, [p2.id]);
  const ranged = draft.relationships.find(relation => relation.rangeTarget)!;
  assert.equal(ranged.rangeTarget?.complete, true);
  assert.equal(ranged.targetProvisionIds.length, 2);
  assert.equal(ranged.targetProvisionId, null);
});

test("citation resolution uses exact provision numbers and keeps incomplete ranges unresolved", () => {
  const text = "Rule 1\nSee Rule 8 and Articles 4\u20136.\nRule 8\nTarget.\nRule 80\nOther.\nArticle 4\nA.\nArticle 6\nB.";
  const starts = ["Rule 1", "Rule 8\n", "Rule 80", "Article 4", "Article 6"].map(label => text.indexOf(label));
  const map: SourceMap = { schemaVersion: 1, text, textHash: createHash("sha256").update(text).digest("hex"),
    spans: [{ start: 0, end: text.length, itemRef: "doc", page: 1, provenance: [{ page_no: 1 }],
      kind: "text", blockType: "paragraph", extractionWarnings: [] }],
    pages: [{ physicalPage: 1, printedPageLabel: null, width: 1, height: 1, itemCount: 1, status: "mapped" }],
    warnings: [], status: "mapped" };
  const labels = ["Rule 1", "Rule 8", "Rule 80", "Article 4", "Article 6"];
  const types = ["rule", "rule", "rule", "article", "article"];
  const candidate = ownedCandidate(map, starts.map((start, index) => ownedSegment(map, `s${index}`, [labels[index]!],
    types[index]!, parts({ start, end: (starts[index + 1] ?? text.length) - 1 }))));
  const draft = reconstructSource(map, candidate, detectReferences(map, "version"));
  const rule8 = draft.provisions.find(provision => provision.label === "Rule 8")!;
  const rule80 = draft.provisions.find(provision => provision.label === "Rule 80")!;
  const ruleReference = draft.relationships.find(relation => relation.exactMention === "Rule 8")!;
  assert.deepEqual(ruleReference.targetProvisionIds, [rule8.id]);
  assert.ok(!ruleReference.targetProvisionIds.includes(rule80.id));
  const rangeReference = draft.relationships.find(relation => relation.rangeTarget)!;
  assert.equal(rangeReference.rangeTarget?.complete, false);
  assert.equal(rangeReference.status, "unresolved");
});

test("separate Docling table items remain separate under one schedule", () => {
  const text = "Schedule 1\nPeriod\nCategory";
  const schedule = range(text, "Schedule 1"), period = range(text, "Period"), category = range(text, "Category");
  const tableSpan = (span: { start: number; end: number }, itemRef: string) => ({ ...span, itemRef, page: 1,
    provenance: [{ page_no: 1 }], kind: "table_cell" as const, blockType: "table_cell",
    extractionWarnings: [] as string[], row: 0, column: 0, rowSpan: 1, columnSpan: 1, isHeader: true });
  const map: SourceMap = { schemaVersion: 1, text, textHash: createHash("sha256").update(text).digest("hex"),
    spans: [{ ...schedule, itemRef: "heading", page: 1, provenance: [{ page_no: 1 }], kind: "text",
      blockType: "heading", extractionWarnings: [] }, tableSpan(period, "table-a"), tableSpan(category, "table-b")],
    pages: [{ physicalPage: 1, printedPageLabel: null, width: 1, height: 1, itemCount: 3, status: "mapped" }],
    warnings: [], status: "mapped" };
  const candidate = ownedCandidate(map, [ownedSegment(map, "schedule", ["Schedule 1"], "schedule", parts(schedule, period, category))]);
  const document = buildDocumentModel(map, reconstructSource(map, candidate, detectReferences(map, "version")));
  assert.equal(document.tables.length, 2);
  assert.deepEqual(document.tables.map(table => table.sourceItemRefs), [["table-a"], ["table-b"]]);
});

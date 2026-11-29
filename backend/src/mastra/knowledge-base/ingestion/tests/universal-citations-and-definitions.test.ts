import test from "node:test";
import assert from "node:assert/strict";
import { citationsIn } from "../extraction/reference-detection.js";
import { termInflections } from "../extraction/definitions.js";
import { buildSourceMap } from "../extraction/source-map.js";
import { reconstructSource } from "../extraction/reconstruct.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { doclingTexts, ownedCandidate, ownedSegment, rangeOf } from "./owned-candidate.js";

test("Layer 5: one citation reader finds chapters, parts and dotted-decimal sections", () => {
  const found = (text: string) => citationsIn(text).map(c => c.text);
  assert.deepEqual(found("The provisions of Chapter II and Chapter III shall not apply"), ["Chapter II", "Chapter III"]);
  assert.deepEqual(found("pursuant to Section 1798.100 and Section 1798.105(a)"), ["Section 1798.100", "Section 1798.105(a)"]);
  assert.deepEqual(found("under Part I and Part IV"), ["Part I", "Part IV"]);
});

test("Layer 5: Defined term inflection generator handles irregulars, -y -> -ies, and regular plurals", () => {
  assert.deepEqual(termInflections("child"), ["child", "children"]);
  assert.deepEqual(termInflections("children"), ["children", "child"]);
  assert.deepEqual(termInflections("Data Fiduciary"), ["Data Fiduciary", "Data Fiduciaries"]);
  assert.deepEqual(termInflections("Data Principal"), ["Data Principal", "Data Principals"]);
  assert.deepEqual(termInflections("penalty"), ["penalty", "penalties"]);
});

test("Layer 5: Inflected defined terms link plural occurrences in substantive text back to singular definition", () => {
  const map = buildSourceMap(doclingTexts(["CHAPTER I — PRELIMINARY",
    "2. In this Act, unless the context otherwise requires,—",
    "(f) 'child' means an individual who has not completed the age of eighteen years;",
    "(i) 'Data Fiduciary' means any person who determines the purpose and means of processing;",
    "CHAPTER II — OBLIGATIONS",
    "9. (3) A Data Fiduciary shall not undertake tracking or behavioural monitoring of children.",
    "(4) The processing of personal data of a child by such classes of Data Fiduciaries as may be prescribed."]), 1);
  const s2 = ["Chapter I", "Section 2"], s9 = ["Chapter II", "Section 9"];
  const [start, end] = rangeOf(map, "In this Act");
  const draft = reconstructSource(map, { ...ownedCandidate(map, [
    ownedSegment(map, "ch-1", ["Chapter I"], "chapter", [0]),
    ownedSegment(map, "sec-2", s2, "section", [1]),
    ownedSegment(map, "def-f", [...s2, "(f)"], "definition", [2]),
    ownedSegment(map, "def-i", [...s2, "(i)"], "definition", [3]),
    ownedSegment(map, "ch-2", ["Chapter II"], "chapter", [4]),
    ownedSegment(map, "sec-9", s9, "section", [rangeOf(map, "9.")]),
    ownedSegment(map, "sub-3", [...s9, "(3)"], "subsection", [rangeOf(map, "(3) A Data Fiduciary shall not undertake tracking or behavioural monitoring of children.")]),
    ownedSegment(map, "sub-4", [...s9, "(4)"], "subsection", [6]),
  ]), profile: { instrumentName: null, selfNames: ["this Act"], levels: [] },
  definitionScopes: [{ start, end, quote: "In this Act", introducesSegmentId: "sec-2", governsSegmentIds: [],
    governsDocument: true, unresolvedGoverns: [] }] }, detectReferences(map, "test-version"));
  const provision = (segment: string) => draft.provisions.find(p => p.candidateSegmentId === segment)!;
  const linked = (from: string, to: string) => draft.relationships.find(r =>
    r.sourceProvisionId === provision(from).id && r.targetProvisionIds.includes(provision(to).id));
  assert.equal(linked("sub-3", "def-f")?.relationType, "defined_term", "children in Section 9(3) links to the definition of child");
  assert.equal(linked("sub-4", "def-i")?.relationType, "defined_term", "Data Fiduciaries in Section 9(4) links to its definition");
});

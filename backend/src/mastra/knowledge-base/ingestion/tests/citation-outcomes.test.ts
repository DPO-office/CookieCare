import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { reconstructSource } from "../extraction/reconstruct.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { flagReview } from "../extraction/review-flags.js";
import { enrichSemanticRelationships } from "../extraction/semantic-relationships.js";
import { sourceLocations, type CandidateReference } from "../extraction/structure-provider.js";
import { doclingTexts, ownedCandidate, ownedSegment, rangeOf } from "./owned-candidate.js";

// Every citation must end as a linked, external, dismissed or flagged edge; none may vanish.
function fixture(reference: (map: ReturnType<typeof buildSourceMap>) => CandidateReference) {
  const map = buildSourceMap(doclingTexts(["Section 1", "Duties apply subject to Sections 2, 3 and 4.",
    "Section 2", "Section 3"]), 1);
  const candidate = ownedCandidate(map, [ownedSegment(map, "s1", ["Section 1"], "section", [0, 1]),
    ownedSegment(map, "s2", ["Section 2"], "section", [2]), ownedSegment(map, "s3", ["Section 3"], "section", [3])],
  [reference(map)]);
  const draft = flagReview(map, reconstructSource(map, candidate, detectReferences(map, "v1")));
  const id = (citation: string) => draft.provisions.find(p => p.canonicalCitation === citation)!.id;
  return { map, draft, id };
}
const mention = (map: ReturnType<typeof buildSourceMap>, text: string, targetSegmentIds: string[],
  extra: Partial<CandidateReference> = {}): CandidateReference => {
  const [start, end] = rangeOf(map, text);
  return { start, end, exactMention: text, targetSegmentIds, sourceSpans: sourceLocations(map, { start, end }), ...extra };
};

test("a list member that matches no provision stays as a blocking edge instead of vanishing", () => {
  const { draft, id } = fixture(map => mention(map, "Sections 2, 3 and 4", ["s2", "s3"],
    { unresolvedTargets: ["Section 4"], resolutionStatus: "pending" }));
  const edges = draft.relationships.filter(r => r.exactMention === "Sections 2, 3 and 4");
  assert.deepEqual(edges.filter(r => r.status === "proposed").map(r => r.targetProvisionId).sort(),
    [id("Section 2"), id("Section 3")].sort());
  const gap = edges.find(r => r.status === "unresolved")!;
  assert.equal(gap.targetHint, "Section 4");
  assert.deepEqual(gap.reviewFlags?.map(f => `${f.severity}:${f.code}`), ["blocking:unresolved_target"]);
  assert.match(gap.reviewFlags![0]!.message, /Section 4/u);
});

test("a citation the model read only in part keeps the detector's other members and blocks", () => {
  const { draft, id } = fixture(map => mention(map, "Sections 2", ["s2"], { resolutionStatus: "resolved" }));
  const toSection2 = draft.relationships.filter(r => r.targetProvisionId === id("Section 2"));
  assert.equal(toSection2.length, 1, "the member the model linked is not repeated");
  assert.ok(draft.relationships.some(r => r.targetProvisionId === id("Section 3")), "the member the model missed is kept");
  const flags = draft.provisions.find(p => p.id === id("Section 1"))!.reviewFlags!;
  assert.ok(flags.some(f => f.code === "citation_extent" && f.severity === "blocking"), JSON.stringify(flags));
});

test("a model target that is the mention's own provision is kept and flagged, not dropped", () => {
  const { draft, id } = fixture(map => mention(map, "Duties", ["s1"], { resolutionStatus: "resolved" }));
  const self = draft.relationships.find(r => r.exactMention === "Duties")!;
  assert.equal(self.targetProvisionId, id("Section 1"));
  assert.ok(self.reviewFlags!.some(f => f.code === "self_reference" && f.severity === "blocking"));
});

test("relations whose analysis never ran, or whose discovery failed, block", async () => {
  const { map, draft } = fixture(map => mention(map, "Sections 2, 3 and 4", ["s2", "s3"],
    { unresolvedTargets: ["Section 4"], resolutionStatus: "pending" }));
  const failing = { model: "mock",
    async decide(): Promise<never> { throw new Error("model unavailable"); },
    async discover(): Promise<never> { throw new Error("model unavailable"); } };
  const { draft: result } = await enrichSemanticRelationships(map, draft, failing);
  const unchecked = result.relationships.filter(r => r.status === "proposed" && r.detectedBy.includes("model"));
  assert.ok(unchecked.length > 0);
  for (const edge of unchecked) {
    assert.equal(edge.semanticStatus, "not_analyzed");
    assert.ok(edge.reviewFlags!.some(f => f.code === "semantic_not_run" && f.severity === "blocking"));
  }
  const section1 = result.provisions.find(p => p.canonicalCitation === "Section 1")!;
  assert.ok(section1.reviewFlags!.some(f => f.code === "relations_not_checked" && f.severity === "blocking"),
    JSON.stringify(section1.reviewFlags));
});

test("a provision's own name printed inside it is its heading, not a citation of itself", () => {
  const map = buildSourceMap(doclingTexts(["Row 1 | Breach | Penalty", "THE SCHEDULE", "Section 2"]), 1);
  const candidate = ownedCandidate(map, [ownedSegment(map, "schedule", ["THE SCHEDULE"], "schedule", [0, 1]),
    ownedSegment(map, "s2", ["Section 2"], "section", [2])]);
  const draft = reconstructSource(map, candidate, detectReferences(map, "v1"));
  assert.ok(!draft.relationships.some(r => r.exactMention === "THE SCHEDULE"), JSON.stringify(draft.relationships));
});

test("a discovery window too large for the whole citation list is sent with the citations its text prints", async () => {
  const sections = Array.from({ length: 4000 }, (_, i) => `Section 1798.199.${i + 10}`);
  const map = buildSourceMap(doclingTexts(["Section 1", "Duties apply as in Section 1798.199.2000.", ...sections]), 1);
  const candidate = ownedCandidate(map, [ownedSegment(map, "s1", ["Section 1"], "section", [0, 1]),
    ...sections.map((name, i) => ownedSegment(map, `s${i + 10}`, [name], "section", [i + 2]))]);
  const draft = reconstructSource(map, candidate, detectReferences(map, "v1"));
  const sent: string[][] = [];
  await enrichSemanticRelationships(map, draft, { model: "mock",
    async decide() { return { links: [], issues: [] }; },
    async discover(request) { if (request.sourceCitation === "Section 1") sent.push(request.directory); return { links: [], issues: [] }; } });
  assert.equal(sent.length, 1, "the window is sent, not skipped");
  assert.ok(sent[0]!.includes("Section 1798.199.2000") && sent[0]!.length < 50, `${sent[0]!.length} citations sent`);
});

test("a short mention of a chain is fine when its edge already points where the whole chain points", () => {
  const map = buildSourceMap(doclingTexts(["Section 1", "As specified in paragraph (3) of subdivision (a) of Section 2.",
    "Section 2", "(a) First.", "(3) Third.", "(b) Other.", "(3) Wrong one."]), 1);
  const candidate = (target: string) => ownedCandidate(map, [ownedSegment(map, "s1", ["Section 1"], "section", [0, 1]),
    ownedSegment(map, "s2", ["Section 2"], "section", [2]), ownedSegment(map, "s2a", ["Section 2", "(a)"], "subsection", [3]),
    ownedSegment(map, "s2a3", ["Section 2", "(a)", "(3)"], "paragraph", [4]),
    ownedSegment(map, "s2b", ["Section 2", "(b)"], "subsection", [5]),
    ownedSegment(map, "s2b3", ["Section 2", "(b)", "(3)"], "paragraph", [6])], [mention(map, "paragraph (3)", [target])]);
  const flags = (target: string) => reconstructSource(map, candidate(target), detectReferences(map, "v1")).relationships
    .find(r => r.exactMention === "paragraph (3)")!.reviewFlags!.map(f => f.code);
  assert.ok(!flags("s2a3").includes("partial_citation"), "points at Section 2(a)(3), as the whole chain does");
  assert.ok(flags("s2b3").includes("partial_citation"), "points at Section 2(b)(3): the chain names another item");
});

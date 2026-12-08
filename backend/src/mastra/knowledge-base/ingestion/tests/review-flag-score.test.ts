import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreReviewFlags } from "../evaluation/review-flag-score.js";
import type { ReconstructionDraft } from "../extraction/reconstruct.js";

test("flag recall counts failures that point at a flagged item; precision counts flagged items the dataset checks", () => {
  const provision = (id: string, citation: string, flags: Array<"blocking" | "advisory"> = [], parentId: string | null = null, start = 0) =>
    ({ id, canonicalCitation: citation, parentId, start, reviewFlags: flags.map(severity => ({ code: "x", severity, message: "" })) });
  const draft = { provisions: [provision("s24", "Section 24", ["blocking"]), provision("s29", "Section 29"),
    provision("s29-1", "Section 29(1)", ["advisory"], "s29", 5), provision("row", "THE SCHEDULE, Row 6"),
    provision("s28", "Section 28"), provision("s5", "Section 5", ["blocking"])],
  relationships: [{ id: "e", sourceProvisionId: "row", targetProvisionIds: ["s28"], reviewFlags: [] }] } as unknown as ReconstructionDraft;
  const score = scoreReviewFlags(draft, [
    { caseId: "c", field: "section-start:24", verdict: "fail" },
    { caseId: "c", field: "section-start:29", verdict: "fail" },
    { caseId: "c", field: "edge:Schedule row 6 -> Section 28", verdict: "fail" },
    { caseId: "c", field: "section-start:5", verdict: "pass" },
    { caseId: "c", field: "document_identity", verdict: "fail" },
  ]);
  assert.equal(score.failures, 4);
  assert.equal(score.mappedFailures, 3, "a document fact names no item");
  assert.equal(score.flaggedFailures, 2, "Section 29 counts through the child that holds its opening words");
  assert.equal(score.blockingFlaggedFailures, 1);
  assert.deepEqual(score.outcomes.find(o => o.field.startsWith("edge"))?.flags, [], "an unflagged edge is a miss");
  assert.equal(score.precision, 2 / 3, "Section 5 is flagged but its check passed");
  assert.equal(score.blockingPrecision, 1 / 2);
  assert.equal(score.blockingRecallOfAll, 1 / 4, "the unmapped document fact counts as not caught");
});

test("only a flag about the same kind of problem catches a failure", () => {
  const flag = (code: string, relationshipId?: string) => ({ code, severity: "blocking", message: "", relationshipId });
  const draft = { provisions: [
    { id: "s7", canonicalCitation: "Section 7", parentId: null, start: 0, reviewFlags: [flag("semantic_not_run", "e7")] },
    { id: "s8", canonicalCitation: "Section 8", parentId: null, start: 0, reviewFlags: [flag("outside_heading")] },
    { id: "s9", canonicalCitation: "Section 9", parentId: null, start: 0, reviewFlags: [] },
    { id: "s9-1", canonicalCitation: "Section 9(1)", parentId: "s9", start: 1, reviewFlags: [flag("partial_citation", "e9")] }],
  relationships: [] } as unknown as ReconstructionDraft;
  const score = scoreReviewFlags(draft, [
    { caseId: "c", field: "section-start:7", verdict: "fail" },
    { caseId: "c", field: "edge:Section 8 -> Section 7", verdict: "fail" },
    { caseId: "c", field: "edge:Section 9 -> Section 7", verdict: "fail" },
  ]);
  const caught = (field: string) => score.outcomes.find(o => o.field === field)!.flags.map(f => f.code);
  assert.deepEqual(caught("section-start:7"), [], "an edge's flag does not catch a wrong section start");
  assert.deepEqual(caught("edge:Section 8 -> Section 7"), [], "a hierarchy flag does not explain a missing edge");
  assert.deepEqual(caught("edge:Section 9 -> Section 7"), ["partial_citation"], "a cut citation in a sub-item does");
});

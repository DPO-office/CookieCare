import assert from "node:assert/strict";
import { test } from "node:test";
import { FocusedGraphJudge, deterministicGraphCheck, focusGraphJudgeInput, referenceTypeCompatible } from "../evaluation/focused-graph-judge.js";
import type { EvaluationJudge, JudgeInput } from "../evaluation/review-dataset.js";

const input: JudgeInput = {
  caseId: "S3-case", method: "source_backed_comparison", grading: {}, evaluationScope: null,
  expected: {
    "node:Section 8(1)": { id: "Section 8(1)", exact_source_text: "8. (1) A Data Fiduciary shall comply." },
    "edge:Section 8(1) -> Section 9": { from: "Section 8(1)", to: "Section 9" },
  }, forbidden: ["Invented Section 8 exception"],
  source: [{ ref: "section:8", text: "8. (1) A Data Fiduciary shall comply." }],
  evidence: [{ ref: "S3-case#", value: {
    selection: { physicalPages: [7] },
    provisions: [
      { id: "p8", kind: "subsection", label: "8. (1) A Data Fiduciary", text: "8. (1) A Data Fiduciary shall comply.",
        parentId: "section8", parentLabel: "Section 8", sourceRanges: [], status: "candidate" },
      { id: "p9", kind: "section", label: "9. Other duty", text: "9. Other duty", parentId: null,
        sourceRanges: [], status: "candidate" },
    ],
    relationships: [{ sourceId: "p8", sourceLabel: "8. (1)", targetIds: ["p9"],
      targetLabels: ["9. Other duty"], exactMention: "section 9", status: "resolved" }],
    contextPaths: [{ targetId: "p8", paths: Array.from({ length: 100 }, () => ["p8", "p9"]) }],
    tables: [],
  } }],
};

test("focused graph input keeps the full inventory and relevant text without bulky unrelated paths", () => {
  const focused = focusGraphJudgeInput(input, "node:Section 8(1)", input.expected["node:Section 8(1)"]);
  const observed = focused.evidence[0]!.value as any;
  assert.equal(observed.inventory.length, 2);
  assert.equal(observed.detailedProvisions[0].id, "p8");
  assert.equal(observed.detailedProvisions[0].text, "8. (1) A Data Fiduciary shall comply.");
  assert.deepEqual(observed.contextPaths, []);
  assert.ok(JSON.stringify(focused).length < 10_000);
});

test("focused judge batches checks, and a failing check is isolated without sinking the others", async () => {
  const calls: JudgeInput[] = [];
  const delegate: EvaluationJudge = { model: "mock-flash", async judge(request) {
    calls.push(request);
    const fields = Object.keys(request.expected);
    if (fields.some(field => field.startsWith("edge:"))) throw new Error("incomplete JSON");
    return { fields: fields.map(field => ({ field, verdict: "pass" as const, reason: "Observed text and parent match" })),
      forbidden: request.forbidden.map(claim => ({ claim, found: false, verdict: "pass" as const, reason: "Absent" })) };
  } };
  const result = await new FocusedGraphJudge(delegate).judge(input);
  assert.deepEqual(result.fields.map(field => field.verdict), ["pass", "needs_review"]);
  assert.match(result.fields[1]!.reason, /incomplete JSON/);
  assert.deepEqual(result.forbidden.map(item => item.found), [false]);
  assert.equal(Object.keys(calls[0]!.expected).length + calls[0]!.forbidden.length, 3, "all checks share the first call");
  assert.ok(calls.every(call => JSON.stringify(call).length < 110_000));
});

test("page checks retain first-line and physical-page evidence; explicit subtype compatibility is directional", () => {
  const expected = { section: 13, physical_page: 10, first_line_exact_text: "13. Right to correction." };
  const input: JudgeInput = { caseId: "page", method: "test", grading: {}, evaluationScope: null,
    expected: { "section-start:13": expected }, forbidden: [], source: [], evidence: [{ ref: "graph#", value: {
      provisions: [{ id: "13", kind: "section", text: "13. Right to correction.", sourceRanges: [{ page: 10 }] }], relationships: [] } }] };
  const focused = focusGraphJudgeInput(input, "section-start:13", expected);
  assert.equal((focused.evidence[0]!.value as any).detailedProvisions[0].id, "13");
  assert.equal(deterministicGraphCheck(input, "section-start:13", expected)?.verdict, "pass");
  assert.equal(referenceTypeCompatible("explicit_reference", "explicit_relative_reference"), true);
  assert.equal(referenceTypeCompatible("explicit_relative_reference", "explicit_reference"), false);
  assert.equal(referenceTypeCompatible("penalty_for", "explicit_reference"), false);
  const relative: JudgeInput = { ...input, evidence: [{ ref: "graph#", value: {
    relationships: [{ sourceLabel: "Section 8(8)", targetLabels: ["Section 8(7)(a)"],
      referenceType: "explicit_relative_reference", relationType: "depends_on", status: "proposed",
      exactMention: "clause ( a ) of sub-section ( 7" }] } }] };
  assert.equal(deterministicGraphCheck(relative, "edge:Section 8(8) -> Section 8(7)(a)", {
    from: "Section 8(8)", to: "Section 8(7)(a)", relation: "explicit_reference",
    source_words: "clause (a) of sub-section (7)",
    explanation: "A valid relative citation to the same provision.",
  })?.verdict, "pass");
  const contextual: JudgeInput = { ...input, evidence: [{ ref: "graph#", value: {
    relationships: [{ sourceLabel: "Section 8(11)", targetLabels: ["Section 8"],
      referenceType: "explicit_relative_reference", relationType: "defines", status: "proposed",
      exactMention: "For the purposes of this section" }] } }] };
  assert.equal(deterministicGraphCheck(contextual, "edge:Section 8(11) -> Section 8", {
    from: "Section 8(11)", to: "Section 8", relation: "explicit_relative_reference",
    source_words: "this section",
  })?.verdict, "pass");
});

test("evaluator does not confuse a continuation page with the page where a section starts", () => {
  const expected = { section: 13, physical_page: 10, first_line_exact_text: "13. Right." };
  const input: JudgeInput = { caseId: "page", method: "test", grading: {}, evaluationScope: null,
    expected: {}, forbidden: [], source: [], evidence: [{ ref: "graph#", value: { provisions: [
      { id: "13", kind: "section", start: 0, text: "13. Right. More wording", sourceRanges: [
        { page: 9, start: 0, end: 10 }, { page: 10, start: 10, end: 22 }] }], relationships: [] } }] };
  assert.equal(deterministicGraphCheck(input, "section-start:13", expected), null);
});

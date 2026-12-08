import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { sourceLocations } from "../extraction/structure-provider.js";
import { reconstructSource } from "../extraction/reconstruct.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { collectDefinitions } from "../extraction/definitions.js";
import { validateReconstruction } from "../extraction/validate-reconstruction.js";
import { enrichSemanticRelationships } from "../extraction/semantic-relationships.js";
import { doclingTexts, ownedCandidate, ownedSegment, rangeOf } from "./owned-candidate.js";

/** One block per text, each on its own page; `structure` lists [address, kind] for each block in order. */
function reconstruct(texts: string[], structure: Array<[string[], string]>) {
  const map = buildSourceMap(doclingTexts(texts, texts.map((_, i) => i + 1)), texts.length);
  const candidate = ownedCandidate(map, structure.map(([address, kind], i) => ownedSegment(map, `s${i}`, address, kind, [i])));
  return { map, candidate, draft: () => reconstructSource(map, candidate, detectReferences(map, "test")) };
}
const cite = (draft: ReturnType<typeof reconstructSource>, id: string | null) =>
  draft.provisions.find(p => p.id === id)?.canonicalCitation;

test("definitions classified as points link sibling uses within their scope", () => {
  const { draft } = reconstruct(["4. For the purposes of this section,", '(a) "record" means an audit entry.', "(b) Keep a record.", "5. Keep a record."],
    [[["Section 4"], "section"], [["Section 4", "(a)"], "point"], [["Section 4", "(b)"], "point"], [["Section 5"], "section"]]);
  const result = draft();
  assert.equal(collectDefinitions(result).length, 1);
  const links = result.relationships.filter(r => r.relationType === "defined_term");
  assert.equal(links.length, 1);
  assert.equal(result.provisions.find(p => p.id === links[0]!.sourceProvisionId)?.candidateSegmentId, "s2");
});

test("bare paragraph lists resolve to siblings in their own article", () => {
  const { draft } = reconstruct(["Article 9. Requirements.", "(1) First duty.", "(3) Third duty.",
    "(4) Paragraphs (1) and (3) apply subject to conditions.", "Article 10. Next."],
  [[["Article 9"], "article"], [["Article 9", "(1)"], "paragraph"], [["Article 9", "(3)"], "paragraph"],
    [["Article 9", "(4)"], "paragraph"], [["Article 10"], "article"]]);
  const result = draft();
  const owner = result.provisions.find(p => p.canonicalCitation === "Article 9(4)");
  const links = result.relationships.filter(r => r.sourceProvisionId === owner?.id &&
    r.exactMention.toLowerCase() === "paragraphs (1) and (3)");
  assert.deepEqual(links.map(r => cite(result, r.targetProvisionId)).sort(), ["Article 9(1)", "Article 9(3)"]);
  assert.ok(links.every(r => r.status === "proposed" && r.relationType === "explicit_relative_reference"));
});

test("numbered definitions keep document scope and point at their own clause", () => {
  const { map, candidate } = reconstruct(["2. In this Act, unless the context otherwise requires,-",
    "(f) 'child' means an individual under eighteen years;", "(u) 'personal data breach' means unauthorised disclosure;",
    "3. Application of Act.", "9. A child and a personal data breach are addressed here."],
  [[["Section 2"], "section"], [["Section 2", "(f)"], "definition"], [["Section 2", "(u)"], "definition"],
    [["Section 3"], "section"], [["Section 9"], "section"]]);
  const [start, end] = rangeOf(map, "In this Act");
  // The structure model says the sentence covers the whole Act; the outline found that the Act calls itself "this Act".
  const result = reconstructSource(map, { ...candidate, profile: { instrumentName: null, selfNames: ["this Act"], levels: [] },
    definitionScopes: [{ start, end, quote: "In this Act", introducesSegmentId: "s0", governsSegmentIds: [],
      governsDocument: true, unresolvedGoverns: [] }] }, detectReferences(map, "test"));
  assert.deepEqual(collectDefinitions(result).map(d => ({ term: d.term, scope: d.scope, basis: d.basis,
    citation: cite(result, d.provisionId) })), [
    { term: "child", scope: "document", basis: "checked", citation: "Section 2(f)" },
    { term: "personal data breach", scope: "document", basis: "checked", citation: "Section 2(u)" },
  ]);
  const use = result.provisions.find(p => p.canonicalCitation === "Section 9");
  assert.deepEqual(result.relationships.filter(r => r.sourceProvisionId === use?.id && r.relationType === "defined_term")
    .map(r => cite(result, r.targetProvisionId)).sort(), ["Section 2(f)", "Section 2(u)"]);
});

test("semantic checks send full targets, retry individual failures and reuse input-bound decisions", async () => {
  const { map, draft } = reconstruct(["1. Subject to section 2, comply.", "2. " + "Target wording. ".repeat(180)],
    [[["Section 1"], "section"], [["Section 2"], "section"]]);
  const saved = new Map<string, unknown>(); let calls = 0;
  const client = { model: "test", async decide(request: any) {
    calls++;
    assert.ok(request.references[0].targetText.length > 2000);
    if (calls === 1) throw new Error("truncated JSON");
    return { links: [{ relationId: request.references[0].relationId, kind: "depends_on", role: "condition_".repeat(12),
      evidenceQuote: request.sourceText, effectQuote: "Subject to section 2" }], issues: [] };
  } };
  const progress = { load: async (key: string) => saved.get(key) ?? null,
    save: async (key: string, value: unknown) => { saved.set(key, value); } };
  const first = await enrichSemanticRelationships(map, draft(), client, 10, progress);
  assert.equal(first.report.links.length, 1); assert.equal(calls, 2);
  assert.equal(first.report.links[0]!.role.length, 120);
  assert.equal(first.draft.relationships[0]!.relationType, "depends_on");
  const second = await enrichSemanticRelationships(map, draft(), client, 10, progress);
  assert.equal(second.report.modelCalls, 0); assert.equal(calls, 2);
  assert.ok(second.draft.relationships[0]!.referenceType);
});

test("same term in two sections resolves to the local definition", () => {
  const { draft } = reconstruct(["4. In this section,", '(a) "record" means a log.', "(b) Keep a record.",
    "5. In this section,", '(a) "record" means a file.', "(b) Keep a record."],
  [[["Section 4"], "section"], [["Section 4", "(a)"], "point"], [["Section 4", "(b)"], "point"],
    [["Section 5"], "section"], [["Section 5", "(a)"], "point"], [["Section 5", "(b)"], "point"]]);
  const result = draft();
  const links = result.relationships.filter(r => r.relationType === "defined_term");
  assert.equal(links.length, 2);
  for (const link of links) {
    const owner = result.provisions.find(p => p.id === link.sourceProvisionId)!;
    assert.equal(owner.parentId, result.provisions.find(p => p.id === link.targetProvisionId)!.parentId);
  }
});

test("same-scope duplicate definitions remain ambiguous rather than keeping the first", () => {
  const { draft } = reconstruct(["4. In this section,", '(a) "record" means a log.', '(b) "record" means a file.', "(c) Keep a record."],
    [[["Section 4"], "section"], [["Section 4", "(a)"], "point"], [["Section 4", "(b)"], "point"], [["Section 4", "(c)"], "point"]]);
  const link = draft().relationships.find(r => r.relationType === "defined_term");
  assert.equal(link?.status, "ambiguous");
  assert.equal(link?.targetProvisionIds.length, 2);
});

test("a model mention without resolved targets still resolves by exact address, and the detector does not duplicate it", () => {
  const { map, candidate, draft } = reconstruct(["Article IV Scope.", "Article V Subject to Article IV."],
    [[["Article IV"], "article"], [["Article V"], "article"]]);
  const start = map.text.lastIndexOf("Article IV");
  candidate.references.push({ start, end: start + 10, exactMention: "Article IV", targetSegmentIds: [],
    sourceSpans: sourceLocations(map, { start, end: start + 10 }), targetHint: "Article IV", resolutionStatus: "pending" });
  const result = draft();
  const mentions = result.relationships.filter(r => r.start === start);
  assert.equal(mentions.length, 1);
  assert.equal(cite(result, mentions[0]!.targetProvisionId), "Article IV");
});

test("validator flags unmarked potential cross-page continuations without silently merging them", () => {
  const { map, draft } = reconstruct(["A provider must delete records after", "the period expires."],
    [[["Paragraph 1"], "paragraph"], [["Paragraph 2"], "paragraph"]]);
  const result = draft();
  assert.equal(result.provisions.length, 2);
  assert.ok(validateReconstruction("test", map, result).issues.some(issue => issue.code === "unreconciled_boundary"));
});

test("a penalty-table row's links are interpreted by the model, never guessed from its columns", async () => {
  const map = buildSourceMap(doclingTexts(["8. Duties.", "(5) Protect personal data.", "28. The Board may impose a penalty.",
    "THE SCHEDULE", "Sl. No.", "Breach", "Penalty", "1.", "Breach of sub-section (5) of section 8.",
    "Penalty may extend to fifty crore rupees, to the extent determined under section 28."]), 1);
  [[4, 0, 0], [5, 0, 1], [6, 0, 2], [7, 1, 0], [8, 1, 1], [9, 1, 2]].forEach(([index, row, column]) =>
    Object.assign(map.spans[index!]!, { kind: "table_cell", itemRef: "#/tables/0", row, column, isHeader: row === 0 }));
  const candidate = ownedCandidate(map, [ownedSegment(map, "s8", ["Section 8"], "section", [0]),
    ownedSegment(map, "s8_5", ["Section 8", "(5)"], "subsection", [1]), ownedSegment(map, "s28", ["Section 28"], "section", [2]),
    ownedSegment(map, "schedule", ["The Schedule"], "schedule", [3]),
    ownedSegment(map, "table", ["The Schedule", "Table"], "table", [4, 5, 6]),
    ownedSegment(map, "row1", ["The Schedule", "Table", "1"], "table_row", [7, 8, 9])]);
  const reconstructed = reconstructSource(map, candidate, detectReferences(map, "test"));
  const fromRow = (draft: typeof reconstructed) => {
    const row = draft.provisions.find(p => p.candidateSegmentId === "row1")!;
    return draft.relationships.filter(r => r.sourceProvisionId === row.id)
      .map(r => `${r.relationType} -> ${cite(draft, r.targetProvisionId)}`).sort();
  };
  // No model: the row's citations stay plain references. A column layout alone proves no legal meaning.
  const { draft: plain } = await enrichSemanticRelationships(map, reconstructed);
  assert.deepEqual(fromRow(plain), ["explicit_reference -> Section 28", "explicit_reference -> Section 8(5)"]);
  const asked: string[] = [];
  const { draft: read } = await enrichSemanticRelationships(map, reconstructed, { model: "stub", async decide(request) {
    const reference = request.references[0]!;
    asked.push(reference.targetCitation);
    const penalty = reference.targetCitation === "Section 8(5)";
    return { issues: [], links: [{ relationId: reference.relationId, kind: penalty ? "penalty_for" : "depends_on",
      role: penalty ? "breached provision" : "penalty basis", evidenceQuote: reference.exactMention,
      effectQuote: penalty ? "Breach of" : "to the extent determined under", condition: null, limitedRule: null, limitedFor: null }] };
  } });
  assert.deepEqual(asked.sort(), ["Section 28", "Section 8(5)"]);
  assert.deepEqual(fromRow(read), ["depends_on -> Section 28", "penalty_for -> Section 8(5)"]);
});

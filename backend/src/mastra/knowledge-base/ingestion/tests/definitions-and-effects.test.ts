import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { reconstructSource, type ReconstructionDraft } from "../extraction/reconstruct.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { collectDefinitions } from "../extraction/definitions.js";
import { enrichSemanticRelationships, type SemanticDecisionClient } from "../extraction/semantic-relationships.js";
import { OUTLINE_SYSTEM_PROMPT } from "../extraction/outline.js";
import { MENTION_SYSTEM_PROMPT, OutlineStructureProvider } from "../extraction/outline-structure.js";
import { resolveStructureProviderConfig, type CandidateStructure } from "../extraction/structure-provider.js";
import { doclingTexts, ownedCandidate, ownedSegment, rangeOf } from "./owned-candidate.js";

const title = ["Title 1.81.5"], s100 = [...title, "Section 1798.100"], s140 = [...title, "Section 1798.140"];
// CCPA as printed: the definitions section opens with the sentence that says where its definitions apply.
const ccpa = () => {
  const map = buildSourceMap(doclingTexts(["TITLE 1.81.5. California Consumer Privacy Act of 2018",
    "1798.100. A business shall disclose its advertising and marketing to consumers.",
    "1798.140. Definitions. For purposes of this title:",
    "(a) \"Advertising and marketing\" means a communication by a business to a consumer."]), 1);
  const candidate = ownedCandidate(map, [ownedSegment(map, "title", title, "title", [0]),
    ownedSegment(map, "s100", s100, "section", [1]), ownedSegment(map, "s140", s140, "section", [2]),
    ownedSegment(map, "def-a", [...s140, "(a)"], "definition", [3])]);
  const [start, end] = rangeOf(map, "For purposes of this title");
  const claim = (governs: string[]) => ({ ...candidate, definitionScopes: [{ start, end, quote: "For purposes of this title",
    introducesSegmentId: "s140", governsSegmentIds: governs, governsDocument: false, unresolvedGoverns: [] }] });
  return { map, candidate, claim };
};
const flagsOf = (draft: ReconstructionDraft, segment: string) =>
  draft.provisions.find(p => p.candidateSegmentId === segment)!.reviewFlags!.map(flag => flag.code);
const usesDefinition = (draft: ReconstructionDraft) => draft.relationships.some(r => r.relationType === "defined_term" &&
  r.sourceProvisionId === draft.provisions.find(p => p.candidateSegmentId === "s100")!.id);

test("'For purposes of this title' is read by the citation grammar and agrees with the model: the definition reaches the whole title", () => {
  const { map, claim } = ccpa();
  const draft = reconstructSource(map, claim(["title"]), detectReferences(map, "ccpa"));
  assert.deepEqual(collectDefinitions(draft).map(d => [d.term, d.basis]), [["Advertising and marketing", "checked"]]);
  assert.ok(usesDefinition(draft), "1798.100 uses the term defined in 1798.140");
  assert.ok(!flagsOf(draft, "def-a").some(code => code.startsWith("definition_scope")), flagsOf(draft, "def-a").join(", "));
});

test("a scope the model reads differently from its own quoted sentence blocks, and the sentence's reading is used", () => {
  const { map, claim } = ccpa();
  const draft = reconstructSource(map, claim(["s140"]), detectReferences(map, "ccpa"));
  assert.deepEqual(collectDefinitions(draft).map(d => d.basis), ["conflict"]);
  assert.ok(usesDefinition(draft), "'this title' decides, not the model's narrower claim");
  const flag = draft.provisions.find(p => p.candidateSegmentId === "def-a")!.reviewFlags!
    .find(f => f.code === "definition_scope_conflict");
  assert.equal(flag?.severity, "blocking");
  assert.match(flag!.message, /reads as Title 1\.81\.5, but the structure model said .*1798\.140/u);
});

test("with no sentence saying where it applies, a definition stays inside its section and blocks", () => {
  const { map, candidate } = ccpa();
  const draft = reconstructSource(map, candidate, detectReferences(map, "ccpa"));
  assert.ok(!usesDefinition(draft), "no claim: never assume the whole instrument");
  assert.ok(flagsOf(draft, "def-a").includes("definition_scope_unclaimed"));
  assert.equal(draft.provisions.find(p => p.candidateSegmentId === "def-a")!.status, "needs_review");
});

test("the section call's scope sentence must be printed text, and names the units it governs", async () => {
  const map = buildSourceMap(doclingTexts(["TITLE 1.81.5. California Consumer Privacy Act of 2018",
    "1798.140. Definitions. For purposes of this title:", "(a) \"Consumer\" means a natural person."]), 1);
  const configuration = resolveStructureProviderConfig({});
  const prompts: string[] = [];
  const unit = (address: string[], kind: string, start: string) => ({ address, kind, title: null, start });
  const result = await new OutlineStructureProvider(configuration, { async generate(input) {
    const answer = (output: unknown) => ({ output, rawResponse: {}, usage: null });
    if (input.systemInstruction === OUTLINE_SYSTEM_PROMPT) return answer({ scheme: "Sections of one title",
      profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: [], tables: [],
      units: [unit(title, "title", "src:0"), unit(s140, "section", "src:1")] });
    if (input.systemInstruction === MENTION_SYSTEM_PROMPT) return answer({ mentions: [] });
    prompts.push(input.prompt);
    // First answer paraphrases the sentence ("the purposes"); the source says "purposes".
    const quote = prompts.length === 1 ? "For the purposes of this title" : "For purposes of this title";
    return answer({ references: [], definitionScopes: [{ sourceId: "src:1", quote, introduces: s140, governs: [title] }],
      segments: [{ address: s140, kind: "section", bodyParts: [{ sourceId: "src:1", startQuote: null, endQuote: null }], attachments: [] },
        { address: [...s140, "(a)"], kind: "definition", bodyParts: [{ sourceId: "src:2", startQuote: null, endQuote: null }], attachments: [] }] });
  } }).extract({ canonicalText: map.text, textHash: map.textHash, sourceMap: map, configuration });

  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /scope_not_found/u);
  const segment = (address: string[]) => result.candidate.segments.find(s => JSON.stringify(s.address) === JSON.stringify(address))!.id;
  assert.deepEqual(result.candidate.definitionScopes, [{ ...rangeOfScope(map), quote: "For purposes of this title",
    introducesSegmentId: segment(s140), governsSegmentIds: [segment(title)], governsDocument: false, unresolvedGoverns: [] }]);
});
const rangeOfScope = (map: ReturnType<typeof buildSourceMap>) => {
  const [start, end] = rangeOf(map, "For purposes of this title");
  return { start, end };
};

// CCPA 1798.145(m)(3): subdivision (m) is an exemption, and (3) keeps Section 1798.150 outside it.
const s145 = [...title, "Section 1798.145"], s150 = [...title, "Section 1798.150"];
const carveOut = () => {
  const map = buildSourceMap(doclingTexts(["TITLE 1.81.5. California Consumer Privacy Act of 2018",
    "1798.145. Exemptions.", "(m) (1) This title shall not apply to an employee's personal information.",
    "(3) This subdivision shall not apply to Section 1798.150.", "1798.150. A consumer may bring a civil action."]), 1);
  const candidate: CandidateStructure = { ...ownedCandidate(map, [ownedSegment(map, "title", title, "title", [0]),
    ownedSegment(map, "s145", s145, "section", [1]), ownedSegment(map, "m", [...s145, "(m)"], "subdivision", [rangeOf(map, "(m)")]),
    ownedSegment(map, "m1", [...s145, "(m)", "(1)"], "paragraph", [rangeOf(map, "(1) This title shall not apply to an employee's personal information.")]),
    ownedSegment(map, "m3", [...s145, "(m)", "(3)"], "paragraph", [3]), ownedSegment(map, "s150", s150, "section", [4])]),
  profile: { instrumentName: "California Consumer Privacy Act of 2018", selfNames: ["this title"],
    levels: [{ name: "subdivision", example: "(m)" }, { name: "paragraph", example: "(3)" }] } };
  return { map, draft: reconstructSource(map, candidate, detectReferences(map, "ccpa")) };
};
/** The model's answer for the link to Section 1798.150; every other link is a plain reference. */
const answering = (kind: string, limitedRule: string | null): SemanticDecisionClient => ({ model: "stub",
  async decide(request) {
    return { issues: [], links: request.references.map(reference => reference.targetCitation.includes("1798.150")
      ? { relationId: reference.relationId, kind, role: "carve-out", evidenceQuote: request.sourceText,
        effectQuote: "shall not apply", condition: null, limitedRule, limitedFor: "to Section 1798.150" }
      : { relationId: reference.relationId, kind: "refers_to", role: "reference", evidenceQuote: request.sourceText,
        effectQuote: null, condition: null, limitedRule: null, limitedFor: null }) };
  } });
const toSection150 = (draft: ReconstructionDraft) => draft.relationships.find(r =>
  r.targetProvisionId === draft.provisions.find(p => p.candidateSegmentId === "s150")!.id)!;

test("'This subdivision shall not apply to Section 1798.150' called exempts_from is flagged as reversed", async () => {
  const { map, draft } = carveOut();
  const { draft: enriched } = await enrichSemanticRelationships(map, draft, answering("exempts_from", "This subdivision"));
  const edge = toSection150(enriched);
  assert.equal(edge.semanticEffect?.direction, "reversed");
  const flag = edge.reviewFlags!.find(f => f.code === "effect_direction");
  assert.equal(flag?.severity, "blocking");
  assert.match(flag!.message, /limits "This subdivision" \(.*1798\.145\(m\)\)/u);
});

test("the same carve-out as exception_to agrees with its limited rule, and is still always reviewed", async () => {
  const { map, draft } = carveOut();
  const { draft: enriched } = await enrichSemanticRelationships(map, draft, answering("exception_to", "This subdivision"));
  const edge = toSection150(enriched);
  assert.equal(edge.relationType, "exception_to");
  assert.equal(edge.semanticEffect?.direction, "agrees");
  const codes = edge.reviewFlags!.map(f => f.code);
  assert.ok(!codes.includes("effect_direction"), codes.join(", "));
  const review = edge.reviewFlags!.find(f => f.code === "legal_effect_unverified");
  assert.equal(review?.severity, "blocking");
  assert.match(review!.message, /limits "This subdivision" \(.*1798\.145\(m\)\); for "to Section 1798\.150"/u);
});

test("a limited rule that is not printed in the provision rejects the decision, so the link stays unchecked and blocks", async () => {
  const { map, draft } = carveOut();
  const { draft: enriched } = await enrichSemanticRelationships(map, draft, answering("exception_to", "This chapter"));
  const edge = toSection150(enriched);
  assert.equal(edge.semanticStatus, "not_analyzed");
  assert.ok(edge.reviewFlags!.some(f => f.code === "semantic_not_run" && f.severity === "blocking"));
});

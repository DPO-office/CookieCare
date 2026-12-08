import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { reconstructSource, type ReconstructionDraft } from "../extraction/reconstruct.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { collectDefinitions } from "../extraction/definitions.js";
import { buildDocumentModel } from "../extraction/document-model.js";
import { enrichSemanticRelationships, type SemanticDecisionClient } from "../extraction/semantic-relationships.js";
import { OUTLINE_SYSTEM_PROMPT } from "../extraction/outline.js";
import { MENTION_SYSTEM_PROMPT, OutlineStructureProvider } from "../extraction/outline-structure.js";
import { resolveStructureProviderConfig, type CandidateStructure } from "../extraction/structure-provider.js";
import { doclingTexts, ownedCandidate, ownedSegment, rangeOf } from "./owned-candidate.js";

const DPDPA = "Digital Personal Data Protection Act, 2023";
const profile = { instrumentName: DPDPA, selfNames: ["this Act"], levels: [] };
const id = (draft: ReconstructionDraft, segment: string) => draft.provisions.find(p => p.candidateSegmentId === segment)!.id;
const flagCodes = (draft: ReconstructionDraft, segment: string) =>
  draft.provisions.find(p => p.candidateSegmentId === segment)!.reviewFlags!.map(f => f.code);

// DPDPA Section 1(1) names the Act itself; Section 4 cites one of its own sections by the Act's full name.
const ownName = (withProfile: boolean) => {
  const map = buildSourceMap(doclingTexts(["1. Short title.", `(1) This Act may be called the ${DPDPA}.`, "3. Application.",
    `4. As provided in section 3 of the ${DPDPA}, and section 2 of the Information Technology Act, 2000.`]), 1);
  const candidate: CandidateStructure = { ...ownedCandidate(map, [ownedSegment(map, "s1", ["Section 1"], "section", [0]),
    ownedSegment(map, "s1_1", ["Section 1", "(1)"], "subsection", [1]), ownedSegment(map, "s3", ["Section 3"], "section", [2]),
    ownedSegment(map, "s4", ["Section 4"], "section", [3])]), ...(withProfile ? { profile } : {}) };
  return { map, draft: reconstructSource(map, candidate, detectReferences(map, "dpdpa")) };
};

test("the instrument's own name is not another law, and its own sections cited by that name stay internal", () => {
  const before = ownName(false).draft;
  assert.ok(before.relationships.some(r => r.status === "external_unavailable" && r.exactMention.includes(DPDPA)),
    "without the profile the Act's own name reads as another law");
  const { map, draft } = ownName(true);
  assert.ok(!draft.relationships.some(r => r.exactMention.includes(DPDPA) && r.status === "external_unavailable"));
  assert.ok(!draft.relationships.some(r => r.sourceProvisionId === id(draft, "s1_1")), "Section 1(1) names the Act, no provision");
  const fromS4 = draft.relationships.filter(r => r.sourceProvisionId === id(draft, "s4"));
  assert.ok(fromS4.some(r => r.status === "proposed" && r.targetProvisionId === id(draft, "s3")), "section 3 of this Act");
  assert.ok(fromS4.some(r => r.status === "external_unavailable" && /Information Technology Act/u.test(r.externalTarget?.instrumentHint ?? "")));

  // Fix 24: a provision that depends on another law is complete inside this instrument, with the other law listed.
  const manifests = buildDocumentModel(map, draft).contextManifests;
  const s4 = manifests.find(m => m.targetProvisionId === id(draft, "s4"))!;
  assert.deepEqual([s4.internallyComplete, s4.complete], [true, false]);
  assert.match(s4.externalDependencies[0]!.instrument, /Information Technology Act, 2000/u);
  assert.equal(manifests.find(m => m.targetProvisionId === id(draft, "s3"))!.complete, true);
});

test("a schedule 'to the Constitution' belongs to the Constitution; the instrument's own Schedule stays internal", () => {
  const map = buildSourceMap(doclingTexts(["8. Languages.", "(a) any language specified in the Eighth Schedule to the Constitution;",
    "(b) the form set out in the Schedule to the Act.",
    "(c) the State as defined under article 12 of the Constitution.\nSubject to the provisions of this Act, it shall-",
    "(d) as required by section 3 of the Act.", "3. Application.", "THE SCHEDULE"]), 1);
  const draft = reconstructSource(map, { ...ownedCandidate(map, [ownedSegment(map, "s8", ["Section 8"], "section", [0]),
    ownedSegment(map, "a", ["Section 8", "(a)"], "paragraph", [1]), ownedSegment(map, "b", ["Section 8", "(b)"], "paragraph", [2]),
    ownedSegment(map, "c", ["Section 8", "(c)"], "paragraph", [3]), ownedSegment(map, "d", ["Section 8", "(d)"], "paragraph", [4]),
    ownedSegment(map, "s3", ["Section 3"], "section", [5]),
    ownedSegment(map, "sch", ["THE SCHEDULE"], "schedule", [6])]), profile }, detectReferences(map, "dpdpa"));
  // DPDPA Section 2(zb): article 12 is the Constitution's, not a missing article of this Act.
  const article = draft.relationships.find(r => r.exactMention === "article 12")!;
  assert.deepEqual([article.status, article.externalTarget?.instrumentHint], ["external_unavailable", "Constitution"]);
  assert.equal(draft.relationships.find(r => r.sourceProvisionId === id(draft, "d"))!.targetProvisionId, id(draft, "s3"),
    "\"the Act\" is this Act");
  const eighth = draft.relationships.find(r => r.exactMention === "Eighth Schedule")!;
  assert.equal(eighth.status, "external_unavailable");
  assert.equal(eighth.externalTarget?.instrumentHint, "Constitution");
  const own = draft.relationships.find(r => r.sourceProvisionId === id(draft, "b"))!;
  assert.equal(own.targetProvisionId, id(draft, "sch"));
});

test("the section call must name each definition's printed term, never list a non-provision as a reference, and its furniture is kept out", async () => {
  const map = buildSourceMap(doclingTexts(["xxxGIDHxxx CG-DL-E-12082023-248045 EXTRAORDINARY", "2. In this Act,",
    "(f) “child” means an individual under eighteen;", "(g) a notice published in the Official Gazette."]), 1);
  const configuration = resolveStructureProviderConfig({});
  const prompts: string[] = [];
  const s2 = ["Section 2"];
  const result = await new OutlineStructureProvider(configuration, { async generate(input) {
    const answer = (output: unknown) => ({ output, rawResponse: {}, usage: null });
    if (input.systemInstruction === OUTLINE_SYSTEM_PROMPT) return answer({ scheme: "Numbered sections",
      profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: ["src:0"], tables: [],
      units: [{ address: s2, kind: "section", title: null, start: "src:1" }] });
    if (input.systemInstruction === MENTION_SYSTEM_PROMPT) return answer({ mentions: [] });
    prompts.push(input.prompt);
    const first = prompts.length === 1;
    const part = (sourceId: string) => [{ sourceId, startQuote: null, endQuote: null }];
    return answer({ definitionScopes: [],
      references: first ? [{ sourceId: "src:3", quote: "Official Gazette", targets: [], external: null }] : [],
      segments: [{ address: s2, kind: "section", bodyParts: part("src:1"), attachments: [], term: null },
        { address: [...s2, "(f)"], kind: "definition", bodyParts: part("src:2"), attachments: [], term: first ? "children" : "child" },
        { address: [...s2, "(g)"], kind: "paragraph", bodyParts: part("src:3"), attachments: [], term: null }] });
  } }).extract({ canonicalText: map.text, textHash: map.textHash, sourceMap: map, configuration });

  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /term_not_found/u);
  assert.match(prompts[1]!, /empty_reference/u);
  const candidate = result.candidate;
  assert.equal(candidate.segments.find(s => s.address.at(-1) === "(f)")?.definedTerm, "child");
  assert.deepEqual(candidate.furniture, [{ start: map.spans[0]!.start, end: map.spans[0]!.end }]);

  const draft = reconstructSource(map, candidate, detectReferences(map, "dpdpa"));
  assert.deepEqual(collectDefinitions(draft).map(d => [d.term, d.detectedBy]), [["child", "model"]],
    "the quoted-term pattern finds the same words, so it adds nothing");
  assert.ok(!draft.unresolvedText.some(gap => gap.text.includes("xxxGIDHxxx")), "the masthead is furniture, not law text");
  const flags = draft.provisions.flatMap(p => p.reviewFlags ?? []);
  assert.ok(flags.some(f => f.code === "page_furniture" && f.severity === "advisory" && f.message.includes("xxxGIDHxxx")));
  assert.ok(!flags.some(f => ["unowned_text", "unclassified_text"].includes(f.code)), JSON.stringify(flags));
});

test("a term the model names links without quotation marks; one only the pattern found is kept and flagged", () => {
  const map = buildSourceMap(doclingTexts(["2. In this Act,", "(h) Data Principal means the individual to whom the data relates;",
    "(i) 'Board' means the Data Protection Board.", "9. A Data Principal may complain to the Board."]), 1);
  const [start, end] = rangeOf(map, "In this Act");
  const draft = reconstructSource(map, { ...ownedCandidate(map, [ownedSegment(map, "s2", ["Section 2"], "section", [0]),
    { ...ownedSegment(map, "h", ["Section 2", "(h)"], "definition", [1]), definedTerm: "Data Principal" },
    ownedSegment(map, "i", ["Section 2", "(i)"], "definition", [2]), ownedSegment(map, "s9", ["Section 9"], "section", [3])]),
  profile, definitionScopes: [{ start, end, quote: "In this Act", introducesSegmentId: "s2", governsSegmentIds: [],
    governsDocument: true, unresolvedGoverns: [] }] }, detectReferences(map, "dpdpa"));
  assert.deepEqual(collectDefinitions(draft).map(d => [d.term, d.detectedBy]).sort(),
    [["Board", "pattern"], ["Data Principal", "model"]]);
  const linked = draft.relationships.filter(r => r.sourceProvisionId === id(draft, "s9") && r.relationType === "defined_term")
    .map(r => r.targetProvisionId);
  assert.deepEqual(linked.sort(), [id(draft, "h"), id(draft, "i")].sort());
  assert.ok(flagCodes(draft, "i").includes("definition_detector_only"));
  assert.ok(!flagCodes(draft, "h").includes("definition_detector_only"));
});

test("discovery's self-links are rejected unless their words cite the provision, and the Act named as a whole is not linked", async () => {
  const map = buildSourceMap(doclingTexts(["5. Notice.", "( a ) A notice under this section names different provisions of this Act."]), 1);
  const draft = reconstructSource(map, { ...ownedCandidate(map, [ownedSegment(map, "s5", ["Section 5"], "section", [0, 1])]), profile },
    detectReferences(map, "dpdpa"));
  const link = (exactMention: string, targetCitation: string) => ({ exactMention, targetCitation, kind: "refers_to",
    role: "reference", condition: null, typeProposal: null, evidenceQuote: map.text.slice(map.spans[1]!.start, map.spans[1]!.end),
    effectQuote: null, limitedRule: null, limitedFor: null });
  const client: SemanticDecisionClient = { model: "stub",
    async decide(request) { return { issues: [], links: request.references.map(reference => ({ relationId: reference.relationId,
      kind: "refers_to", role: "reference", evidenceQuote: request.sourceText, effectQuote: null, condition: null,
      limitedRule: null, limitedFor: null })) }; },
    async discover() { return { issues: [], links: [link("( a )", "Section 5"), link("different provisions of this Act", "this Act"),
      link("this section", "Section 5")] }; } };
  const { draft: result, report } = await enrichSemanticRelationships(map, draft, client);
  assert.ok(!result.relationships.some(r => r.exactMention === "( a )" || r.exactMention.includes("provisions of this Act")));
  assert.ok(report.issues.some(issue => issue.includes('self-link rejected: "( a )"')));
  assert.ok(report.issues.some(issue => issue.includes("names the instrument itself")));
  const own = result.relationships.find(r => r.exactMention === "this section")!;
  assert.equal(own.targetProvisionId, id(result, "s5"));
  assert.deepEqual(own.reviewFlags!.filter(f => f.code.startsWith("self")).map(f => [f.code, f.severity]), [["self_citation", "advisory"]]);
});

test("a discovery window still too large after narrowing its citations is read in halves, not skipped", async () => {
  const lines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1} sets out a duty that the controller must meet in full.`.repeat(3));
  const map = buildSourceMap(doclingTexts(["1. Duties.", ...lines]), 1);
  const draft = reconstructSource(map, ownedCandidate(map, [ownedSegment(map, "s1", ["Section 1"], "section",
    Array.from({ length: 21 }, (_, i) => i))]), detectReferences(map, "v1"));
  const sent: string[] = [];
  const { draft: result } = await enrichSemanticRelationships(map, draft, { model: "stub",
    async decide() { return { links: [], issues: [] }; },
    async discover(request) { sent.push(request.sourceText); return { links: [], issues: [] }; } },
  Number.MAX_SAFE_INTEGER, {}, { discoveryCharacters: 2_500 });
  const text = draft.provisions[0]!.text;
  assert.ok(sent.length >= 2, `${sent.length} request(s)`);
  assert.ok(sent.every(part => part.length < text.length));
  assert.equal(sent.join(""), text, "the halves cover the whole window, in order");
  assert.ok(!result.provisions[0]!.reviewFlags!.some(f => f.code === "relations_not_checked"));
});

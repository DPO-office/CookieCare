import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { OUTLINE_SYSTEM_PROMPT, outlineIssues, planOutline, siblingOrderIssues, sourceIndexOf,
  type Outline } from "../extraction/outline.js";
import { MENTION_SYSTEM_PROMPT, OutlineStructureProvider, type LlmStructureClient } from "../extraction/outline-structure.js";
import { createAuthorizedProductionStructureProvider } from "../extraction/structure-provider-factory.js";
import { resolveStructureProviderConfig } from "../extraction/structure-provider.js";
import { reconstructSource } from "../extraction/reconstruct.js";
import { detectReferences } from "../extraction/reference-detection.js";
import { doclingTexts, ownedCandidate, ownedSegment, rangeOf } from "./owned-candidate.js";
import { assembleText } from "../extraction/owned-text.js";

function instrument() {
  const map = buildSourceMap(doclingTexts(["GAZETTE OF TESTLAND", "CHAPTER I", "PRELIMINARY",
    "1. (1) This Act may be called the Test Act.", "(2) It applies to everyone, except as provided in sections 2 to 3.",
    "Subject to this Act, it shall apply.", "3. The Board may make rules.", "2."]), 1);
  map.spans[5]!.marker = "2.";
  map.spans[7]!.kind = "table_cell";
  return map;
}

const unit = (address: string[], kind: Outline["units"][number]["kind"], start: string) => ({ address, kind, title: null, start });
const goodOutline: Outline = { scheme: "Chapters contain sections numbered 1., 2., ...", profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: ["src:0"], units: [
  unit(["Chapter I"], "chapter", "src:1"), unit(["Chapter I", "Section 1"], "section", "src:3"),
  unit(["Chapter I", "Section 2"], "section", "src:5"), unit(["Chapter I", "Section 3"], "section", "src:6")],
  tables: [{ table: "table#0", owner: ["Chapter I", "Section 3"] }] };

test("outline checks report problems that hold for any instrument, and never repair them", () => {
  const map = instrument();
  assert.deepEqual(outlineIssues(map, goodOutline), []);
  const issues = outlineIssues(map, { ...goodOutline, furniture: [], units: [goodOutline.units[0]!,
    goodOutline.units[1]!, unit(["Chapter I", "Section 2"], "section", "src:7"), unit(["Chapter I", "Section 3"], "section", "src:6"),
    unit(["Chapter I", "Section 3"], "section", "src:6"), unit(["Chapter II", "Section 9"], "section", "src:9")] });
  for (const code of ["starts_in_table", "out_of_order", "duplicate_address", "unknown_source", "unowned_front_matter"])
    assert.ok(issues.some(issue => issue.startsWith(code)), `${code} missing from ${issues.join(" | ")}`);
  assert.ok(outlineIssues(map, { ...goodOutline, units: [goodOutline.units[0]!, unit(["Chapter I", "Section 4"], "section", "src:3")] })
    .some(issue => issue.startsWith("number_not_shown")));
  assert.ok(outlineIssues(map, { ...goodOutline, units: [unit(["Chapter I", "Section 1"], "section", "src:3")] })
    .some(issue => issue.startsWith("missing_parent")));
  assert.ok(outlineIssues(map, { ...goodOutline, units: [goodOutline.units[0]!, unit(["Chapter I", "PRELIMINARY"], "chapter", "src:2"),
    ...goodOutline.units.slice(1)] }).some(issue => issue.startsWith("title_listed_as_unit")), "a chapter's heading is its title");
  assert.ok(outlineIssues(map, { ...goodOutline, tables: [] }).some(issue => issue.startsWith("table_without_owner")));
  assert.equal(sourceIndexOf(map, "3"), 3, "a bare block number names the same block");
});

test("a table printed before its heading goes whole to the unit the outline names", () => {
  const map = buildSourceMap(doclingTexts(["1. Duties.", "1.", "Breach of section 1.", "THE SCHEDULE"]), 1);
  for (const i of [1, 2]) Object.assign(map.spans[i]!, { kind: "table_cell", itemRef: "#/tables/0" });
  const outline: Outline = { scheme: "Sections and one Schedule", profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: [], units: [
    unit(["Section 1"], "section", "src:0"), unit(["The Schedule"], "schedule", "src:3")],
    tables: [{ table: "table#0", owner: ["The Schedule"] }] };
  assert.deepEqual(outlineIssues(map, outline), []);
  assert.deepEqual(planOutline(map, outline).map(u => u.blocks), [[0], [3, 1, 2]], "the heading leads, then the cells");
});

test("sibling numbering is read once per group, so letters and Roman numerals are never confused", () => {
  const points = (...labels: string[]) => labels.map(label => ({ address: ["Section 2", `(${label})`], kind: "point" }));
  assert.deepEqual(siblingOrderIssues(points("a", "b", "c", "d")), []);
  assert.deepEqual(siblingOrderIssues(points("i", "ii", "iii", "iv")), []);
  assert.deepEqual(siblingOrderIssues(points("y", "z", "za", "zb")), []);
  assert.equal(siblingOrderIssues(points("c", "b")).length, 1);
  const sections = (...numbers: string[]) => numbers.map(number => ({ address: [`Section ${number}`], kind: "section" }));
  assert.deepEqual(siblingOrderIssues(sections("1798.100", "1798.105", "1798.110")), [], "gaps are allowed");
  assert.equal(siblingOrderIssues(sections("1798.100", "105")).length, 1);
});

test("a block that shows only the last part of a dotted number is accepted and flagged for review", () => {
  const map = buildSourceMap(doclingTexts(["1798.100. General Duties", "105. Right to Delete"]), 1);
  const outline: Outline = { scheme: "Sections of Title 1.81.5", profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: [], tables: [], units: [
    unit(["Section 1798.100"], "section", "src:0"), unit(["Section 1798.105"], "section", "src:1")] };
  assert.deepEqual(outlineIssues(map, outline), []);
  assert.deepEqual(planOutline(map, outline).map(u => u.inferredNumber), [false, true]);
});

const part = (sourceId: string, startQuote: string | null = null, endQuote: string | null = null) => ({ sourceId, startQuote, endQuote });
const segment = (address: string[], kind: string, bodyParts: ReturnType<typeof part>[]) => ({ address, kind, bodyParts, attachments: [] });

function client(calls: Array<{ unit: string; prompt: string }>): LlmStructureClient {
  return { async generate(input) {
    const unitLine = /^Unit: (.+) \(/mu.exec(input.prompt)?.[1] ?? "outline";
    const round = calls.filter(call => call.unit === unitLine).length;
    calls.push({ unit: unitLine, prompt: input.prompt });
    const answer = (output: unknown) => ({ output, rawResponse: {}, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    if (input.systemInstruction === OUTLINE_SYSTEM_PROMPT) return answer(round === 0
      ? { ...goodOutline, furniture: [], units: goodOutline.units.map(u => u.address[1] === "Section 2" ? { ...u, start: "src:7" } : u) }
      : goodOutline);
    const address = JSON.parse(unitLine) as string[];
    if (address[1] === "Section 1") return answer({ segments: [segment(address, "section", [part("src:3", null, "1.")]),
      segment([...address, "(1)"], "subsection", [part("src:3", "(1)")]),
      ...(round === 0 ? [] : [segment([...address, "(2)"], "subsection", [part("src:4")])])],
    references: [{ sourceId: "src:4", quote: "sections 2 to 3", targets: [["Chapter I", "Section 2"], ["Section 3"]], external: null }] });
    return answer({ segments: [segment(address, "section", address[1] === "Section 2" ? [part("src:5")] : [part("src:6"), part("src:7")])],
      references: [] });
  } };
}

test("the provider re-asks with the problems it found and assembles one owned structure", async () => {
  const map = instrument(), configuration = resolveStructureProviderConfig({});
  const calls: Array<{ unit: string; prompt: string }> = [];
  const saved = new Map<string, unknown>();
  const checkpoints = { load: async (step: string, hash: string) => saved.get(`${step}:${hash}`) ?? null,
    save: async (step: string, hash: string, value: unknown) => { saved.set(`${step}:${hash}`, value); } };
  const extract = () => new OutlineStructureProvider(configuration, client(calls)).extract({ canonicalText: map.text,
    textHash: map.textHash, sourceMap: map, configuration, checkpoints });
  const result = await extract();

  const outlineCalls = calls.filter(call => call.unit === "outline");
  assert.equal(outlineCalls.length, 2);
  assert.match(outlineCalls[1]!.prompt, /starts_in_table/);
  assert.match(outlineCalls[1]!.prompt, /unowned_front_matter/);
  const sectionOne = calls.filter(call => call.unit.includes("Section 1"));
  assert.equal(sectionOne.length, 2);
  assert.match(sectionOne[1]!.prompt, /unowned_block: src:4/);
  assert.equal(calls.length, 6);
  assert.deepEqual(result.candidate.warnings, []);
  assert.equal(result.usage?.totalTokens, 90);

  const chapter = result.candidate.segments.find(s => s.address.length === 1)!;
  assert.deepEqual(chapter.bodyRanges.map(r => r.sourceId), ["src:1", "src:2"], "a container owns its heading blocks");
  assert.deepEqual(result.candidate.segments.map(s => s.address.join(" / ")), ["Chapter I", "Chapter I / Section 1",
    "Chapter I / Section 1 / (1)", "Chapter I / Section 1 / (2)", "Chapter I / Section 2", "Chapter I / Section 3"]);
  const [reference] = result.candidate.references;
  assert.equal(reference!.exactMention, "sections 2 to 3");
  assert.equal(reference!.targetSegmentIds.length, 2, "the range is expanded and a short address resolves by suffix");

  const draft = reconstructSource(map, result.candidate, detectReferences(map, "version-1"));
  const range = draft.relationships.filter(r => r.start === reference!.start);
  assert.deepEqual(range.map(r => draft.provisions.find(p => p.id === r.targetProvisionId)!.canonicalCitation).sort(),
    ["Section 2", "Section 3"], "a citation starts at the section; the chapter stays in the path");
  assert.ok(range.every(r => r.detectedBy.join() === "model"), "the pattern detector does not override the model's range");

  calls.length = 0;
  await extract();
  assert.equal(calls.length, 0, "a resumed run reuses every completed step");
});

test("residual problems after the last re-ask become review warnings instead of guessed structure", async () => {
  const map = instrument(), configuration = resolveStructureProviderConfig({});
  const result = await new OutlineStructureProvider(configuration, { async generate(input) {
    const output = input.systemInstruction === OUTLINE_SYSTEM_PROMPT ? { ...goodOutline, furniture: [] }
      : { segments: [segment(JSON.parse(/^Unit: (.+) \(/mu.exec(input.prompt)![1]!), "section", [])], references: [] };
    return { output, rawResponse: {}, usage: null };
  } }).extract({ canonicalText: map.text, textHash: map.textHash, sourceMap: map, configuration });
  assert.ok(result.candidate.warnings.some(w => w.startsWith("outline_review: unowned_front_matter")));
  assert.ok(result.candidate.warnings.some(w => w.includes("section_review") && w.includes("unowned_block")));
});

test("production structure extraction requires the DigitalOcean key", () => {
  const configuration = resolveStructureProviderConfig({});
  assert.throws(() => createAuthorizedProductionStructureProvider(configuration, {}), /DO_MODEL_ACCESS_KEY/);
  assert.equal(createAuthorizedProductionStructureProvider(configuration, { DO_MODEL_ACCESS_KEY: "key" }).configuration.model, "glm-5.3");
});

for (const failures of [1, 2]) test(`a section with ${failures} incomplete responses has a durable outcome`, async () => {
  const map = instrument(), configuration = resolveStructureProviderConfig({});
  const entries = new Map<string, unknown>();
  const checkpoints = {
    load: async (key: string, hash: string) => entries.get(key + hash),
    save: async (key: string, hash: string, value: unknown) => { entries.set(key + hash, structuredClone(value)); },
  };
  let count = 0, total = 0;
  const normal = client([]);
  const provider = new OutlineStructureProvider(configuration, { async generate(req) {
    total++;
    if (req.prompt.includes('Unit: ["Chapter I","Section 2"]')) {
      count++;
      if (count === 2) assert.match(req.prompt, /only compact/);
      if (count <= failures) return { output: null, finishReason: "length", rawResponse: {
        choices: [{ finish_reason: "stop", message: { content: "" } }] },
        usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } };
    }
    return normal.generate(req);
  } });
  const run = () => provider.extract({ configuration, canonicalText: map.text, textHash: map.textHash, sourceMap: map, checkpoints });
  const result = await run();
  assert.equal(count, 2);
  assert.equal(result.candidate.unresolvedItems.some(s => s.includes("src:5")), failures === 2);
  assert.ok(result.candidate.segments.some(s => s.address.includes("Section 3") && s.bodyRanges.length));
  const journal = [...entries.values()].find((v: any) => v.step === "section_002" && v.attempts.length === 2) as any;
  assert.equal(journal.attempts[0].finishReason, "stop");
  assert.equal(journal.attempts[0].hasAnswer, false);
  assert.equal(journal.attempts[0].usage.totalTokens, 125);
  const before = total;
  await run();
  assert.equal(total, before);
});

test("a repair that truncates retains the earlier grounded detail and its review issues", async () => {
  const map = instrument(), configuration = resolveStructureProviderConfig({});
  const normal = client([]);
  const provider = new OutlineStructureProvider(configuration, { async generate(req) {
    if (req.prompt.includes('Unit: ["Chapter I","Section 1"]') && req.prompt.includes("previous answer"))
      return { output: null, rawResponse: {}, finishReason: "length", usage: null };
    return normal.generate(req);
  } });
  const result = await provider.extract({ configuration, canonicalText: map.text, textHash: map.textHash, sourceMap: map });
  assert.ok(result.candidate.segments.some(s => s.address.at(-1) === "(1)" && s.bodyRanges.length));
  assert.ok(result.candidate.warnings.some(s => s.includes("unowned_block: src:4")));
});

test("an interrupted process resumes the focused retry and preserves the section for review", async () => {
  const map = instrument(), configuration = resolveStructureProviderConfig({});
  const entries = new Map<string, unknown>();
  let interrupted = false, requests = 0;
  const checkpoints = {
    load: async (key: string, hash: string) => entries.get(key + hash),
    save: async (key: string, hash: string, value: unknown) => {
      if (!entries.has(key + hash)) entries.set(key + hash, structuredClone(value));
      if (key === "section_002_attempt_1_result" && !interrupted) {
        interrupted = true;
        throw new Error("simulated restart");
      }
    },
  };
  const normal = client([]);
  const provider = new OutlineStructureProvider(configuration, { async generate(req) {
    if (!req.prompt.includes('Unit: ["Chapter I","Section 2"]')) return normal.generate(req);
    requests++;
    if (requests === 2) assert.match(req.prompt, /only compact/);
    return { output: null, rawResponse: {}, finishReason: "length", usage: null };
  } }, 1);
  const run = () => provider.extract({ configuration, canonicalText: map.text, textHash: map.textHash, sourceMap: map, checkpoints });
  await assert.rejects(run, /simulated restart/);
  const result = await run();
  const incomplete = result.candidate.segments.find(s => s.address.at(-1) === "Section 2")!;
  assert.equal(incomplete.needsReview, true);
  assert.deepEqual(incomplete.bodyRanges.map(r => r.sourceId), ["src:5"]);
  await run();
  assert.equal(requests, 2);
});

test("a large table spans requests with complete rows and a single owner for every source cell", async () => {
  const rows = 301;
  const map = buildSourceMap(doclingTexts(["Schedule", ...Array.from({ length: rows }, (_, i) => [String(i), "Penalty " + i]).flat()]), 1);
  for (const [i, span] of map.spans.entries()) if (i > 0) Object.assign(span, {
    kind: "table_cell", itemRef: "#/tables/0", row: Math.floor((i - 1) / 2), column: (i - 1) % 2, isHeader: i <= 2,
  });
  const configuration = resolveStructureProviderConfig({});
  let outlineCalls = 0, detailCalls = 0;
  const provider = new OutlineStructureProvider(configuration, { async generate(req) {
    let output;
    if (req.systemInstruction === OUTLINE_SYSTEM_PROMPT) {
      outlineCalls++;
      output = { scheme: "One schedule", profile: { instrumentName: null, selfNames: [], levels: [] }, units: req.prompt.includes("[src:0 ") ? [unit(["Schedule"], "schedule", "src:0")] : [],
        furniture: [], tables: [{ table: "table#0", owner: ["Schedule"] }] };
    } else {
      detailCalls++;
      const ids = [...req.prompt.matchAll(/^\[src:(\d+) /gmu)].map(m => Number(m[1]));
      const segments = [segment(["Schedule"], "schedule", ids.filter(i => i <= 2).map(i => part("src:" + i)))];
      for (const id of ids.filter(i => i > 2 && i % 2 === 1)) {
        assert.ok(ids.includes(id + 1), "both row cells in the same request");
        segments.push(segment(["Schedule", "Row " + ((id - 1) / 2)], "table_row", [part("src:" + id), part("src:" + (id + 1))]));
      }
      output = { segments, references: [] };
    }
    return { output, rawResponse: {}, usage: null };
  } });
  const result = await provider.extract({ configuration, canonicalText: map.text, textHash: map.textHash, sourceMap: map });
  assert.ok(outlineCalls > 1 && detailCalls > 1);
  assert.deepEqual(result.candidate.warnings, []);
  assert.equal(result.candidate.segments.filter(s => s.type === "table_row").length, rows - 1);
  const ranges = result.candidate.segments.flatMap(s => s.bodyRanges);
  assert.equal(ranges.length, map.spans.length);
  assert.equal(new Set(ranges.map(r => r.sourceId)).size, ranges.length);
});

test("a heading printed after its table opens the unit's text, and a missed mention is settled in its own call", async () => {
  const map = buildSourceMap(doclingTexts(["Duties of the Board.", "1.", "Breach of section 1.", "THE SCHEDULE"]), 1);
  for (const i of [1, 2]) Object.assign(map.spans[i]!, { kind: "table_cell", itemRef: "#/tables/0" });
  map.spans[0]!.marker = "1.";
  map.spans[2]!.marker = "-";
  const outline: Outline = { scheme: "Sections and one Schedule", profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: [], units: [
    unit(["Section 1"], "section", "src:0"), unit(["The Schedule"], "schedule", "src:3")],
    tables: [{ table: "table#0", owner: ["The Schedule"] }] };
  const prompts: string[] = [], mentionPrompts: string[] = [];
  const configuration = resolveStructureProviderConfig({});
  const result = await new OutlineStructureProvider(configuration, { async generate(input) {
    const answer = (output: unknown) => ({ output, rawResponse: {}, usage: null });
    if (input.systemInstruction === OUTLINE_SYSTEM_PROMPT) return answer(outline);
    if (input.systemInstruction === MENTION_SYSTEM_PROMPT) {
      mentionPrompts.push(input.prompt);
      return answer({ mentions: [{ id: "m1", refersTo: "provision", targets: [["Section 1"]], external: null, reason: "names Section 1" }] });
    }
    if (input.prompt.includes('"Section 1"')) return answer({ segments: [segment(["Section 1"], "section", [part("src:0")])], references: [] });
    prompts.push(input.prompt);
    return answer({ segments: prompts.length === 1
      ? [{ ...segment(["The Schedule"], "schedule", [part("src:1"), part("src:2")]), attachments: [{ kind: "heading", parts: [part("src:3")] }] }]
      : [segment(["The Schedule"], "schedule", [part("src:3"), part("src:1"), part("src:2")])], references: [] });
  } }).extract({ canonicalText: map.text, textHash: map.textHash, sourceMap: map, configuration });

  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /Your previous answer:\n\{"segments"/, "a re-ask shows the answer it corrects");
  assert.match(prompts[1]!, /opening_not_body: src:3/);
  assert.doesNotMatch(prompts[1]!, /src:2 mentions/, "a missed mention never re-reads the whole section");
  assert.equal(mentionPrompts.length, 1);
  assert.match(mentionPrompts[0]!, /m1 \[src:2\] "section 1"/);
  assert.deepEqual(result.candidate.warnings, []);
  const draft = reconstructSource(map, result.candidate, detectReferences(map, "version-1"));
  const provision = (citation: string) => draft.provisions.find(p => p.canonicalCitation === citation)!;
  assert.equal(provision("Section 1").text, "1. Duties of the Board.", "a detached printed number reads as printed");
  assert.equal(provision("The Schedule").text, "THE SCHEDULE\n1.\nBreach of section 1.", "the heading leads; a default bullet is not text");
  const [edge] = draft.relationships.filter(r => r.exactMention === "section 1");
  assert.equal(edge?.targetProvisionId, provision("Section 1").id);
  assert.deepEqual(edge?.detectedBy, ["model"]);
  assert.deepEqual(draft.provisions.flatMap(p => p.reviewFlags ?? []), [], "nothing is left to review");
});

test("printed numbering the model skipped is claimed by its segment, and repeated wording resolves in order", async () => {
  const map = buildSourceMap(doclingTexts(["24. (1) The Board may act under sub-section (2). (2) It may also act under sub-section (2)."]), 1);
  const configuration = resolveStructureProviderConfig({});
  const result = await new OutlineStructureProvider(configuration, { async generate(input) {
    const answer = (output: unknown) => ({ output, rawResponse: {}, usage: null });
    if (input.systemInstruction === OUTLINE_SYSTEM_PROMPT) return answer({ scheme: "Sections", profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: [], tables: [],
      units: [unit(["Section 24"], "section", "src:0")] });
    return answer({ segments: [segment(["Section 24"], "section", []),
      segment(["Section 24", "(1)"], "subsection", [part("src:0", "The Board", "sub-section (2).")]),
      segment(["Section 24", "(2)"], "subsection", [part("src:0", "(2) It", null)])],
    references: [{ sourceId: "src:0", quote: "sub-section (2)", targets: [["Section 24", "(2)"]], external: null },
      { sourceId: "src:0", quote: "sub-section (2)", targets: [["Section 24", "(2)"]], external: null }] });
  } }).extract({ canonicalText: map.text, textHash: map.textHash, sourceMap: map, configuration });

  assert.deepEqual(result.candidate.warnings, [], "the skipped \"24. (1) \" is exactly the subsection's printed address");
  const first = result.candidate.segments.find(s => s.address.at(-1) === "(1)")!;
  assert.equal(map.text.slice(first.bodyRanges[0]!.start, first.bodyRanges[0]!.end), "24. (1) The Board may act under sub-section (2).");
  const [one, two] = result.candidate.references;
  assert.ok(one!.start < two!.start, "the second mention of the same words is located at its own position");
});

test("a parent's number or an unnumbered label before a child's words is claimed; other words are not", async () => {
  const map = buildSourceMap(doclingTexts(["8. (1) Duties apply.", "Explanation.- Duty includes care.", "(a) Stray words. (b) Kept."]), 1);
  const configuration = resolveStructureProviderConfig({});
  const result = await new OutlineStructureProvider(configuration, { async generate(input) {
    const answer = (output: unknown) => ({ output, rawResponse: {}, usage: null });
    if (input.systemInstruction === OUTLINE_SYSTEM_PROMPT) return answer({ scheme: "Sections", profile: { instrumentName: null, selfNames: [], levels: [] }, furniture: [], tables: [],
      units: [unit(["Section 8"], "section", "src:0")] });
    if (input.systemInstruction === MENTION_SYSTEM_PROMPT) return answer({ mentions: [] });
    return answer({ references: [], segments: [segment(["Section 8"], "section", []),
      segment(["Section 8", "(1)"], "subsection", [part("src:0", "(1)")]),
      segment(["Section 8", "(1)", "Explanation"], "explanation", [part("src:1", "Duty includes")]),
      segment(["Section 8", "(1)", "(b)"], "point", [part("src:2", "(b)")])] });
  } }).extract({ canonicalText: map.text, textHash: map.textHash, sourceMap: map, configuration });
  const text = (label: string) => result.candidate.segments.find(s => s.address.at(-1) === label)!.bodyRanges
    .map(r => map.text.slice(r.start, r.end)).join("");
  assert.equal(text("(1)"), "8. (1) Duties apply.", "the parent's printed number");
  assert.equal(text("Explanation"), "Explanation.- Duty includes care.", "an unnumbered printed label");
  assert.equal(text("(b)"), "(b) Kept.", "a sibling's label and words are never claimed");
  assert.ok(result.candidate.warnings.some(w => w.includes("unowned_text: src:2")), "so they stay flagged");
});

test("review flags sit on the item they concern, and a parent whose words are all in its children is not flagged", () => {
  const map = buildSourceMap(doclingTexts(["1. Scope.", "(1) This Act applies. (2) It applies widely."]), 1);
  const candidate = { ...ownedCandidate(map, [ownedSegment(map, "seg:1", ["Section 1"], "section", [0]),
    ownedSegment(map, "seg:2", ["Section 1", "(1)"], "subsection", [rangeOf(map, "(1) This Act applies.")]),
    ownedSegment(map, "seg:3", ["Section 1", "(2)"], "subsection", [])]),
  warnings: ['section_review: ["Section 1"]: quote_not_found: src:1 does not contain "x"'] };
  const draft = reconstructSource(map, candidate, detectReferences(map, "version-1"));
  const at = (address: string) => draft.provisions.find(p => p.address?.join("/") === address)!;
  const flags = (address: string) => at(address).reviewFlags!.map(f => `${f.code}:${f.severity}`);
  assert.deepEqual(flags("Section 1"), ["quote_not_found:blocking"], "a structure problem is shown on its unit");
  assert.deepEqual(flags("Section 1/(1)"), ["unowned_text:blocking"], "words dropped from a block belong to the block's provision");
  assert.equal(at("Section 1/(1)").reviewFlags![0]!.evidence?.text, "(2) It applies widely.");
  assert.deepEqual(flags("Section 1/(2)"), ["missing_ownership:blocking"]);
  assert.equal(at("Section 1/(1)").status, "needs_review");
});

test("a detached dotted number joins its block as printed, and inserted text has no source coordinates", () => {
  const map = buildSourceMap(doclingTexts(["105. Right to Delete", "1798.110. Right to Know"]), 1);
  map.spans[0]!.marker = "1798.";
  map.spans[1]!.marker = "1798.";
  const assembled = assembleText(map, map.spans.map(s => ({ start: s.start, end: s.end })));
  assert.equal(assembled.text, "1798.105. Right to Delete\n1798.110. Right to Know", "a marker the text already shows is not repeated");
  assert.equal(assembled.textPieces[0]!.textStart, 5);
});

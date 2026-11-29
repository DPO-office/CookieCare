import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSourceMap } from "../extraction/source-map.js";
import { OUTLINE_SYSTEM_PROMPT, outlineIssues, type Outline } from "../extraction/outline.js";
import { MENTION_SYSTEM_PROMPT, OutlineStructureProvider } from "../extraction/outline-structure.js";
import { resolveStructureProviderConfig } from "../extraction/structure-provider.js";
import { documentLevels, parseCitation, resolveCitation } from "../extraction/citation-grammar.js";
import type { DraftProvision } from "../extraction/reconstruct.js";
import { doclingTexts } from "./owned-candidate.js";

const noProfile = { instrumentName: null, selfNames: [], levels: [] };
const unit = (address: string[], kind: Outline["units"][number]["kind"], start: string) => ({ address, kind, title: null, start });

test("a section printed after a title heading must sit inside it, and the profile must be printed text", () => {
  const map = buildSourceMap(doclingTexts(["TITLE 1.81.5. California Consumer Privacy Act of 2018",
    "1798.100. Duties.", "1798.105. Deletion. This title applies."]), 1);
  const inside: Outline = { scheme: "Sections of one title", furniture: [], tables: [],
    profile: { instrumentName: "California Consumer Privacy Act of 2018", selfNames: ["this title"], levels: [] },
    units: [unit(["Title 1.81.5"], "title", "src:0"), unit(["Title 1.81.5", "Section 1798.100"], "section", "src:1"),
      unit(["Title 1.81.5", "Section 1798.105"], "section", "src:2")] };
  assert.deepEqual(outlineIssues(map, inside), []);
  const outside = { ...inside, units: [inside.units[0]!, unit(["Section 1798.100"], "section", "src:1"),
    unit(["Section 1798.105"], "section", "src:2")] };
  assert.equal(outlineIssues(map, outside).filter(issue => issue.startsWith("outside_container")).length, 2);
  const invented = { ...inside, profile: { instrumentName: "Privacy Code", selfNames: ["this Act"],
    levels: [{ name: "subdivision", example: "the first one" }] } };
  assert.deepEqual(outlineIssues(map, invented).map(issue => issue.split(":")[0]),
    ["profile_not_in_source", "profile_not_in_source", "profile_level"]);
});

test("a long unit read in parts keeps its place across the cut: an item under a parent no part has is re-asked", async () => {
  const items = Array.from({ length: 90 }, (_, i) => `(${i + 1}) Item ${i + 1} applies.`);
  const map = buildSourceMap(doclingTexts(["1. Terms.", ...items]), 1);
  const configuration = resolveStructureProviderConfig({});
  const prompts: string[] = [];
  let wrongOnce = true;
  const result = await new OutlineStructureProvider(configuration, { async generate(input) {
    const answer = (output: unknown) => ({ output, rawResponse: {}, usage: null });
    if (input.systemInstruction === OUTLINE_SYSTEM_PROMPT) return answer({ scheme: "Sections with numbered items",
      profile: noProfile, furniture: [], tables: [], units: [unit(["Section 1"], "section", "src:0")] });
    if (input.systemInstruction === MENTION_SYSTEM_PROMPT) return answer({ mentions: [] });
    prompts.push(input.prompt);
    const blocks = [...input.prompt.matchAll(/^\[src:(\d+)/gmu)].map(match => Number(match[1]));
    const later = !blocks.includes(0), first = blocks.find(b => b > 0);
    // The first answer for the second part hangs its opening item under "(9)", "(x)", which no part has.
    const misplace = later && wrongOnce;
    if (later) wrongOnce = false;
    return answer({ references: [], segments: [{ address: ["Section 1"], kind: "section",
      bodyParts: blocks.includes(0) ? [{ sourceId: "src:0", startQuote: null, endQuote: null }] : [], attachments: [] },
    ...blocks.filter(b => b > 0).map(b => ({
      address: misplace && b === first ? ["Section 1", "(9)", "(x)", `(${b})`] : ["Section 1", `(${b})`],
      kind: "subsection", bodyParts: [{ sourceId: `src:${b}`, startQuote: null, endQuote: null }], attachments: [] }))] });
  } }).extract({ canonicalText: map.text, textHash: map.textHash, sourceMap: map, configuration });

  const second = prompts.filter(prompt => !/^\[src:0 /mu.test(prompt));
  assert.ok(second.length >= 2, "the misplaced answer is asked again");
  assert.match(second[0]!, /The previous part ended inside \["Section 1","\(\d+\)"\]/u);
  assert.match(second[1]!, /missing_parent/u);
  assert.ok(!result.candidate.warnings.some(w => w.includes("missing_parent")), result.candidate.warnings.join("\n"));
  assert.ok(result.candidate.segments.some(s => JSON.stringify(s.address) === JSON.stringify(["Section 1", "(80)"])));
});

// Section 1798.145 > (m) > (2); (a) > (1); Section 1798.150 > (a) > (1) > (A)
const tree = (() => {
  const nodes: Array<[string, string[], string | null]> = [
    ["s145", ["Section 1798.145"], null], ["s145a", ["Section 1798.145", "(a)"], "s145"],
    ["s145a1", ["Section 1798.145", "(a)", "(1)"], "s145a"], ["s145m", ["Section 1798.145", "(m)"], "s145"],
    ["s145m2", ["Section 1798.145", "(m)", "(2)"], "s145m"], ["s150", ["Section 1798.150"], null],
    ["s150a", ["Section 1798.150", "(a)"], "s150"], ["s150a1", ["Section 1798.150", "(a)", "(1)"], "s150a"],
    ["s150a1A", ["Section 1798.150", "(a)", "(1)", "(A)"], "s150a1"]];
  return nodes.map(([id, address, parentId], start) => ({ id, address, parentId, start, end: start + 1,
    kind: address.length === 1 ? "section" : "paragraph", label: address.at(-1)! }) as unknown as DraftProvision);
})();

test("the instrument's own resolving citations teach its level names, so 'this subdivision' resolves", () => {
  const { depths, conflicts } = documentLevels(["paragraph (2) of subdivision (m) of Section 1798.145"], tree, []);
  assert.deepEqual(Object.fromEntries(depths), { subdivision: 1, paragraph: 2 });
  assert.deepEqual(conflicts, []);
  const from = (mention: string, owner: string) => resolveCitation(parseCitation(mention)!,
    tree.find(node => node.id === owner)!, tree, depths).flatMap(target => target.ids);
  assert.deepEqual(from("this subdivision", "s150a1A"), ["s150a"]);
  assert.deepEqual(from("this paragraph", "s150a1A"), ["s150a1"]);
  assert.deepEqual(from("paragraph (1)", "s150a1A"), ["s150a1"], "paragraph is level 2, so (1) is looked up under (a)");
});

test("level names the outline and the citations disagree on decide nothing and are reported", () => {
  const { depths, conflicts } = documentLevels(["paragraph (2) of subdivision (m) of Section 1798.145"], tree,
    ["paragraph", "subdivision"]);
  assert.equal(depths.size, 0);
  assert.equal(conflicts.length, 2);
  const filled = documentLevels([], tree, ["subdivision", "paragraph", "subparagraph"]);
  assert.deepEqual(Object.fromEntries(filled.depths), { subdivision: 1, paragraph: 2, subparagraph: 3 },
    "with no citations to test it, the outline's profile is used");
});

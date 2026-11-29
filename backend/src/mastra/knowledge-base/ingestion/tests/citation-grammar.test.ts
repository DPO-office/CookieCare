import assert from "node:assert/strict";
import { test } from "node:test";
import { matchAddress, parseCitation, resolveCitation, sameComponent } from "../extraction/citation-grammar.js";
import type { DraftProvision } from "../extraction/reconstruct.js";

const read = (mention: string) => parseCitation(mention)?.targets.map(target => target.hint) ?? null;

test("lists, ranges and chains are read whole in every drafting style", () => {
  assert.deepEqual(read("Sections 1798.100, 1798.105, and 1798.106"),
    ["section 1798.100", "section 1798.105", "section 1798.106"], "a comma before 'and' keeps the last member");
  assert.deepEqual(read("paragraph (2) of subdivision (m) of Section 1798.145"), ["section 1798.145 (m) (2)"]);
  assert.deepEqual(read("clause (i) of sub-section (2) of section 40"), ["section 40 (2) (i)"]);
  assert.deepEqual(read("point (a) of Article 6(1)"), ["article 6 (1) (a)"]);
  assert.deepEqual(read("subparagraph (A) of paragraph (1) of subdivision (a)"), ["(a) (1) (A)"], "relative, case kept");
  assert.deepEqual(read("paragraphs (2) and (4) of this section"), ["this section (2)", "this section (4)"]);
  assert.deepEqual(read("the Schedule"), ["schedule"]);
  assert.deepEqual(read("Third Schedule"), ["schedule 3"]);
  assert.deepEqual(parseCitation("Articles 15 to 22")?.ranges.map(range => range.hint), ["article 15 to article 22"]);
  assert.equal(parseCitation("rules made under this Act"), null, "words that are not a citation are not guessed at");
});

// Section 1798.100 > (a) > (1), (2); (b); Section 1798.105; Section 1798.110 > (a) > (1) > (A), (B)
const tree = (() => {
  const nodes: Array<[string, string[], string | null]> = [
    ["s100", ["Section 1798.100"], null], ["s100a", ["Section 1798.100", "(a)"], "s100"],
    ["s100a1", ["Section 1798.100", "(a)", "(1)"], "s100a"], ["s100a2", ["Section 1798.100", "(a)", "(2)"], "s100a"],
    ["s100b", ["Section 1798.100", "(b)"], "s100"], ["s105", ["Section 1798.105"], null],
    ["s110", ["Section 1798.110"], null], ["s110a", ["Section 1798.110", "(a)"], "s110"],
    ["s110a1", ["Section 1798.110", "(a)", "(1)"], "s110a"], ["s110a1A", ["Section 1798.110", "(a)", "(1)", "(A)"], "s110a1"],
    ["s110a1B", ["Section 1798.110", "(a)", "(1)", "(B)"], "s110a1"]];
  return nodes.map(([id, address, parentId], start) => ({ id, address, parentId, start, end: start + 1,
    kind: address.length === 1 ? "section" : "paragraph", label: address.at(-1)! }) as unknown as DraftProvision);
})();
const resolve = (mention: string, ownerId: string | null) =>
  resolveCitation(parseCitation(mention)!, tree.find(node => node.id === ownerId) ?? null, tree);

test("targets are found by walking the tree: anchored, relative and self", () => {
  assert.deepEqual(resolve("paragraph (2) of subdivision (a) of Section 1798.100", "s110a1A").map(t => t.ids), [["s100a2"]]);
  assert.deepEqual(resolve("Section 1798.100(a)(1)", null).map(t => t.ids), [["s100a1"]]);
  assert.deepEqual(resolve("paragraph (2)", "s100a1").map(t => t.ids), [["s100a2"]], "the nearest unit holding (2)");
  assert.deepEqual(resolve("subparagraph (A)", "s110a1B").map(t => t.ids), [["s110a1A"]]);
  assert.deepEqual(resolve("this section", "s110a1B").map(t => t.ids), [["s110"]]);
  assert.deepEqual(resolve("subdivision (c) of Section 1798.100", null).map(t => t.ids), [[]], "a missing member stays empty");
  assert.deepEqual(resolve("subparagraph (a)", "s110a1B").map(t => t.ids), [["s110a"]],
    "(a) walks up to subdivision (a); it never matches subparagraph (A)");
});

test("ranges keep every member between their ends, and whole-number gaps leave them incomplete", () => {
  const [decimal] = resolve("Sections 1798.100 to 1798.110", null);
  assert.deepEqual(decimal!.ids, ["s100", "s105", "s110"]);
  assert.equal(decimal!.range?.complete, true, "dotted numbers have no fixed members");
  const articles = [4, 6].map((n, start) => ({ id: `a${n}`, address: [`Article ${n}`], parentId: null, start, end: start + 1,
    kind: "article", label: `Article ${n}` }) as unknown as DraftProvision);
  const [gap] = resolveCitation(parseCitation("Articles 4 to 6")!, null, articles);
  assert.equal(gap!.range?.complete, false, "Article 5 is missing");
  const [letters] = resolve("paragraphs (1) to (2) of subdivision (a) of Section 1798.100", null);
  assert.deepEqual(letters!.ids, ["s100a1", "s100a2"]);
  assert.equal(letters!.range?.complete, true);
});

test("a model's short address finds its provision component by component, keeping case", () => {
  const segments = [
    { id: "185a3", address: ["Title 1.81.5", "Section 1798.185", "(a)", "(3)"] },
    { id: "185aA", address: ["Title 1.81.5", "Section 1798.185", "(a)", "(A)"] },
    { id: "105", address: ["Section 1798.105"] }];
  assert.equal(matchAddress(["1798.185", "a", "3"], segments)?.id, "185a3", "the CCPA 100(f) target that was lost");
  assert.equal(matchAddress(["Section 1798.185", "(a)", "(3)"], segments)?.id, "185a3");
  assert.equal(matchAddress(["1798.185", "a", "a"], segments), null, "(a) is not (A)");
  assert.equal(matchAddress(["section 1798.105"], segments)?.id, "105");
  assert.ok(sameComponent("THE  SCHEDULE", "The Schedule"));
  assert.ok(!sameComponent("Article 5", "Section 5"));
});

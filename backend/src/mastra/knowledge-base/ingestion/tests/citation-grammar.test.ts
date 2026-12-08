import assert from "node:assert/strict";
import { test } from "node:test";
import { documentLevels, isSelfCitation, matchAddress, parseCitation, printedIdentity, resolveCitation, sameComponent } from "../extraction/citation-grammar.js";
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

test("document-wide unit ranges cross chapter/section containers and tolerate inserted lettered amendments", () => {
  // Mirrors GDPR Chapter III: Article 15 sits in Section 2 while Articles 16-20 sit in Section 3.
  const gdprNodes: Array<[string, string[], string | null, string]> = [
    ["ch3", ["Chapter III"], null, "chapter"],
    ["ch3-s2", ["Chapter III", "Section 2"], "ch3", "section"],
    ["a15", ["Chapter III", "Section 2", "Article 15"], "ch3-s2", "article"],
    ["a15-1", ["Chapter III", "Section 2", "Article 15", "(1)"], "a15", "paragraph"],
    ["ch3-s3", ["Chapter III", "Section 3"], "ch3", "section"],
    ["a16", ["Chapter III", "Section 3", "Article 16"], "ch3-s3", "article"],
    ["a17", ["Chapter III", "Section 3", "Article 17"], "ch3-s3", "article"],
    ["a18", ["Chapter III", "Section 3", "Article 18"], "ch3-s3", "article"],
    ["a19", ["Chapter III", "Section 3", "Article 19"], "ch3-s3", "article"],
    ["a20", ["Chapter III", "Section 3", "Article 20"], "ch3-s3", "article"],
    ["ch4", ["Chapter IV"], null, "chapter"],
    ["ch4-s2", ["Chapter IV", "Section 2"], "ch4", "section"],
  ];
  const gdpr = gdprNodes.map(([id, address, parentId, kind], start) => ({
    id, address, parentId, kind, start, end: start + 1, label: address.at(-1)!,
  }) as unknown as DraftProvision);

  const [crossSection] = resolveCitation(parseCitation("Articles 15 to 20")!, null, gdpr);
  assert.deepEqual(crossSection!.ids, ["a15", "a16", "a17", "a18", "a19", "a20"]);
  assert.equal(crossSection!.range?.complete, true);

  const [inclusive] = resolveCitation(parseCitation("Articles 15 to 17, inclusive")!, null, gdpr);
  assert.deepEqual(inclusive!.ids, ["a15", "a16", "a17"]);
  assert.equal(inclusive!.range?.complete, true);

  // Repeating container units ("Section 2" exists in both Chapter III and Chapter IV) never bridge across chapters.
  const [ambiguousSections] = resolveCitation(parseCitation("Sections 2 to 3")!, null, gdpr);
  assert.equal(ambiguousSections!.ids.length, 0);
  assert.equal(ambiguousSections!.range?.complete, false);

  // Inserted statutory amendments (Section 15A between 15 and 16) are kept and stay complete.
  const amended = ["15", "15A", "16"].map((n, start) => ({
    id: `s${n}`, address: [`Section ${n}`], parentId: null, kind: "section", start, end: start + 1, label: `Section ${n}`,
  }) as unknown as DraftProvision);
  const [withAmendment] = resolveCitation(parseCitation("Sections 15 to 16")!, null, amended);
  assert.deepEqual(withAmendment!.ids, ["s15", "s15A", "s16"]);
  assert.equal(withAmendment!.range?.complete, true);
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

test("sub-level profile depths ignore top-level containers, titled containers resolve, and shared-anchor lists/ordinals parse", () => {
  // Mirrors statutory hierarchy with titled Chapter/Section containers and unnumbered subparagraphs.
  const nodes: Array<[string, string[], string | null, string]> = [
    ["ch3", ["Chapter III", "Rights of the data subject"], null, "chapter"],
    ["ch3-s1", ["Chapter III", "Section 1", "Transparency and modalities"], "ch3", "section"],
    ["a49", ["Chapter III", "Section 1", "Article 49"], "ch3-s1", "article"],
    ["a49-1", ["Chapter III", "Section 1", "Article 49", "1."], "a49", "paragraph"],
    ["a49-1-a", ["Chapter III", "Section 1", "Article 49", "1.", "(a)"], "a49-1", "point"],
    ["a49-1-b", ["Chapter III", "Section 1", "Article 49", "1.", "(b)"], "a49-1", "point"],
    ["a49-1-c", ["Chapter III", "Section 1", "Article 49", "1.", "(c)"], "a49-1", "point"],
    ["a49-1-g", ["Chapter III", "Section 1", "Article 49", "1.", "(g)"], "a49-1", "point"],
    ["a49-2", ["Chapter III", "Section 1", "Article 49", "2."], "a49", "paragraph"],
    ["a49-4", ["Chapter III", "Section 1", "Article 49", "4."], "a49", "paragraph"],
  ];
  const provisions = nodes.map(([id, address, parentId, kind], start) => ({
    id, address, parentId, kind, start, end: start + 1, label: address.at(-1)!,
  }) as unknown as DraftProvision);

  // Titled container identity walks back past the heading title to the numbered unit.
  assert.deepEqual(printedIdentity(provisions[0]!), { kind: "chapter", label: "III" });
  assert.deepEqual(printedIdentity(provisions[1]!), { kind: "section", label: "1" });
  assert.deepEqual(resolveCitation(parseCitation("Chapter III")!, null, provisions).map(t => t.ids), [["ch3"]]);

  // Top-level containers in profileLevels do not shift sub-unit depths: paragraph=1, point=2.
  const levels = documentLevels(["point (a) of Article 49(1)"], provisions,
    ["chapter", "section", "article", "paragraph", "point"]);
  assert.equal(levels.depths.get("paragraph"), 1);
  assert.equal(levels.depths.get("point"), 2);
  assert.deepEqual(levels.conflicts, []);
  const ownerPointG = provisions.find(p => p.id === "a49-1-g")!;
  assert.deepEqual(
    resolveCitation(parseCitation("point (a) of this paragraph")!, ownerPointG, provisions, levels.depths).map(t => t.ids),
    [["a49-1-a"]],
  );

  // Shared-anchor subpoint lists and ranges inherit the preceding anchor.
  assert.deepEqual(
    resolveCitation(parseCitation("Article 49(1) and (4)")!, null, provisions, levels.depths).map(t => t.ids),
    [["a49-1"], ["a49-4"]],
  );
  const [subRange] = resolveCitation(parseCitation("Article 49(1)(a) to (c)")!, null, provisions, levels.depths);
  assert.deepEqual(subRange!.ids, ["a49-1-a", "a49-1-b", "a49-1-c"]);
  assert.equal(subRange!.range?.complete, true);

  // Ordinal subparagraphs stay on the enclosing paragraph when subparagraphs are unsplit, and chains descend through.
  assert.deepEqual(
    resolveCitation(parseCitation("the second subparagraph of Article 49(1)")!, null, provisions, levels.depths).map(t => t.ids),
    [["a49-1"]],
  );
  assert.deepEqual(
    resolveCitation(parseCitation("point (g) of the first subparagraph of paragraph 1")!, provisions.find(p => p.id === "a49-2")!, provisions, levels.depths).map(t => t.ids),
    [["a49-1-g"]],
  );
  assert.equal(isSelfCitation("the first subparagraph of this paragraph"), true);
});

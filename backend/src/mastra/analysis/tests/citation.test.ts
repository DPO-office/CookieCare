import assert from "node:assert/strict";
import { test } from "node:test";
import { exactCitation, matchCitation, parseCitation } from "../utils/citation.js";

const card = (id: string, label: string, path: string[]) => ({ id, citation: { label, path } });
const cards = [
  card("28", "Article 28", ["Chapter IV", "Article 28"]),
  card("28-3", "Article 28(3)", ["Chapter IV", "Article 28", "(3)"]),
  card("28-3-a", "Article 28(3)(a)", ["Chapter IV", "Article 28", "(3)", "(a)"]),
  card("28-3-h", "Article 28(3)(h)", ["Chapter IV", "Article 28", "(3)", "(h)"]),
  card("28-4", "Article 28(4)", ["Chapter IV", "Article 28", "(4)"]),
  card("44", "Article 44", ["Chapter V", "Article 44"]),
  card("46-2-c", "Article 46(2)(c)", ["Chapter V", "Article 46", "(2)", "(c)"]),
  card("1798.100-d", "Section 1798.100(d)", ["Section 1798.100", "(d)"]),
  card("8-6", "Section 8(6)", ["Chapter II", "Section 8", "(6)"]),
];

test("a comma before a numbered paragraph is one provision; a comma between plain numbers is a list", () => {
  assert.deepEqual(parseCitation("Article 28, 1."), [{ tokens: ["28", "1"], grouping: null }]);
  assert.deepEqual(parseCitation("Article 28, 3.(a)"), [{ tokens: ["28", "3", "a"], grouping: null }]);
  assert.deepEqual(parseCitation("Article 83, 6."), [{ tokens: ["83", "6"], grouping: null }]);
  assert.deepEqual(parseCitation("Articles 28, 29 and 30").map(p => p.tokens), [["28"], ["29"], ["30"]]);
  assert.deepEqual(parseCitation("Article 28, 29").map(p => p.tokens), [["28"], ["29"]]);
  assert.deepEqual(parseCitation("Sections 1798.100, 1798.105").map(p => p.tokens), [["1798.100"], ["1798.105"]]);

  // KB labels in the comma style select only their own provision, never Article 1 or Article 3.
  const kb = [
    card("a1", "Article 1, 1.", ["Chapter I", "Article 1", "1."]),
    card("a3", "Article 3, 1.", ["Chapter I", "Article 3", "1."]),
    card("28-1", "Article 28, 1.", ["Chapter IV", "Section 1", "Article 28", "1."]),
    card("28-3", "Article 28, 3.", ["Chapter IV", "Section 1", "Article 28", "3."]),
    card("28-3-a", "Article 28, 3.(a)", ["Chapter IV", "Section 1", "Article 28", "3.", "(a)"]),
  ];
  assert.deepEqual(matchCitation("Article 28, 1.", kb).map(c => c.id), ["28-1"]);
  assert.deepEqual(matchCitation("Article 28, 3.", kb).map(c => c.id), ["28-3", "28-3-a"]);
  assert.deepEqual(matchCitation("Article 28(3)(a)", kb).map(c => c.id), ["28-3-a"]);
  assert.deepEqual(matchCitation("THE SCHEDULE, Row 5", [card("s5", "THE SCHEDULE, Row 5", ["THE SCHEDULE", "Row 5"])]).map(c => c.id), ["s5"]);
});

test("parses the ways people and models write citations, with no table of law names", () => {
  assert.deepEqual(parseCitation("Art. 28(3)(a) GDPR"), [{ tokens: ["28", "3", "a"], grouping: null }]);
  assert.deepEqual(parseCitation("Articles 44–46").map(p => p.tokens[0]), ["44", "45", "46"]);
  assert.deepEqual(parseCitation("Articles 28, 32 and 33").map(p => p.tokens[0]), ["28", "32", "33"]);
  assert.deepEqual(parseCitation("§1798.100(d)"), [{ tokens: ["1798.100", "d"], grouping: null }]);
  assert.deepEqual(parseCitation("Chapter V"), [{ tokens: [], grouping: "chapter:v" }]);
  assert.deepEqual(parseCitation("transfers"), []);
});

test("a citation names the provision and everything inside it, lead-in included", () => {
  assert.deepEqual(matchCitation("Art 28(3)", cards).map(c => c.id), ["28-3", "28-3-a", "28-3-h"]);
  assert.deepEqual(matchCitation("Article 28", cards).map(c => c.id), ["28", "28-3", "28-3-a", "28-3-h", "28-4"]);
  assert.deepEqual(matchCitation("Chapter V", cards).map(c => c.id), ["44", "46-2-c"]);
  assert.deepEqual(matchCitation("s. 8(6)", cards).map(c => c.id), ["8-6"]);
  assert.deepEqual(matchCitation("Section 1798.100(d)", cards).map(c => c.id), ["1798.100-d"]);
  assert.deepEqual(matchCitation("Article 99", cards), []);
  assert.equal(exactCitation("Art 28(3)", cards)?.id, "28-3");
  assert.equal(exactCitation("Article 46", cards)?.id, "46-2-c");
});

test("citations match the knowledge base's real path shapes (G3, 2026-12-01: every Article 28 citation was 'not found')", () => {
  const card = (path: string[], label: string) => ({ id: path.join("/"), citation: { label, path } });
  const gdpr = [
    card(["Chapter IV", "Section 1", "Article 28", "3."], "Article 28, 3."),
    card(["Chapter IV", "Section 1", "Article 28", "3.", "(a)"], "Article 28, 3.(a)"),
    card(["Chapter IV", "Section 1", "Article 28", "9."], "Article 28, 9."),
    card(["Chapter VI", "Section 2", "Article 58", "2.", "(j)"], "Article 58, 2.(j)"),
  ];
  assert.deepEqual(matchCitation("Article 28(3)", gdpr).map(c => c.citation.label), ["Article 28, 3.", "Article 28, 3.(a)"]);
  assert.deepEqual(matchCitation("Art. 28(3)(a) GDPR", gdpr).map(c => c.citation.label), ["Article 28, 3.(a)"]);
  assert.deepEqual(matchCitation("Article 58(2)(j)", gdpr).map(c => c.citation.label), ["Article 58, 2.(j)"]);
  assert.equal(matchCitation("Article 2", gdpr).length, 0, "a heading 'Section 2' is not provision 2");
  const statute = [card(["Chapter I", "Section 2", "(p)", "(ii)"], "Section 2(p)(ii)"),
    card(["DIVISION 3. OBLIGATIONS", "TITLE 1.81.5. Act", "Section 1798.100", "(d)"], "Section 1798.100(d)")];
  assert.deepEqual(matchCitation("Section 2(p)", statute).map(c => c.citation.label), ["Section 2(p)(ii)"]);
  assert.deepEqual(matchCitation("§1798.100(d)", statute).map(c => c.citation.label), ["Section 1798.100(d)"]);
});

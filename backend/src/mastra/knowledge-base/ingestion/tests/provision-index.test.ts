import assert from "node:assert/strict";
import { test } from "node:test";
import { buildContextPack, citationAliases, citationFromPath, edgeIndex, normalizeCitationAlias, selectIndexable,
  type LockedEdge, type LockedProvision } from "../publication/provision-index.js";
import { buildSearchTextDrafts } from "../publication/search-entries.js";

const p = (value: Partial<LockedProvision> & { id: string }): LockedProvision => ({ revision: 1, kind: "section",
  parentId: null, label: value.id, path: [], text: "Some text.", ...value });

test("citation aliases cover the usual ways a provision is cited, in one normal spelling", () => {
  assert.deepEqual(citationAliases({ label: "Article 28(3)(a)", path: [] }),
    ["28(3)(a)", "art.28(3)(a)", "art28(3)(a)", "article28(3)(a)"]);
  const ccpa = citationAliases({ label: "Section 1798.100(a)", path: [] });
  for (const alias of ["section1798.100(a)", "§1798.100(a)", "1798.100(a)", "sec.1798.100(a)"]) assert.ok(ccpa.includes(alias), alias);
  assert.equal(citationFromPath(["CHAPTER II", "Section 8", "(6)"], "(6)"), "Section 8(6)");
  assert.equal(citationFromPath(["Schedule", "Row 6"], "Row 6"), "Row 6", "no invented citation for unbracketed parts");
  assert.ok(!citationAliases({ label: "Chapter II", path: [] }).includes("ii"), "a bare chapter number is not an alias");
  assert.equal(normalizeCitationAlias(" Sec.  8 (6). "), "sec.8(6)");
});

test("headings with children and giant wrappers are not passages; their children are", () => {
  const picked = selectIndexable([
    p({ id: "ch", kind: "chapter", text: "CHAPTER II" }),
    p({ id: "s8", parentId: "ch", text: "8. (1) A Data Fiduciary shall—" }),
    p({ id: "s8-1", parentId: "s8", kind: "subsection", text: "(1) comply." }),
    p({ id: "defs", text: "x".repeat(25_000) }),
    p({ id: "def-a", parentId: "defs", kind: "definition", text: "\"a\" means b." }),
    p({ id: "lone", text: "Standalone section." }),
    p({ id: "blank", text: "   " }),
  ]).map(item => item.id);
  assert.deepEqual(picked, ["s8", "s8-1", "def-a", "lone"]);
});

test("context packs bring parents, carve-outs on the passage or its section, definitions, then references", () => {
  const provisions = [
    p({ id: "ch", kind: "chapter", text: "CHAPTER II" }),
    p({ id: "s8", parentId: "ch" }),
    p({ id: "s8-6", parentId: "s8", kind: "subsection" }),
    p({ id: "s17", text: "17. Section 8 shall not apply to..." }),
    p({ id: "chapter-exempt", text: "Nothing in this Chapter applies to..." }),
    p({ id: "def", kind: "definition" }),
    p({ id: "s40" }), p({ id: "s41" }), p({ id: "s42" }),
    p({ id: "row6", kind: "table_row" }),
  ];
  const edge = (id: string, kind: string, source: string, target: string | null, extra: Partial<LockedEdge> = {}): LockedEdge =>
    ({ id, kind, sourceProvisionId: source, targetProvisionId: target, exactMention: id, externalTarget: null,
      status: "proposed", ...extra });
  const edges = edgeIndex([
    edge("e1", "exempts_from", "s17", "s8"),
    edge("e2", "exempts_from", "chapter-exempt", "ch"),
    edge("e3", "penalty_for", "row6", "s8-6"),
    edge("e4", "defined_term", "s8-6", "def"),
    edge("e5", "refers_to", "s8-6", "s40"),
    edge("e6", "refers_to", "s40", "s41"),
    edge("e7", "refers_to", "s41", "s42"),
    edge("e8", "refers_to", "s8-6", null, { externalTarget: { instrumentHint: "IT Act", provisionHint: "section 43A" } }),
  ]);
  const pack = buildContextPack(provisions[2]!, new Map(provisions.map(item => [item.id, item])), edges);
  assert.deepEqual(pack.reasons.map(item => [item.provisionId, item.reason, item.hop]), [
    ["s8", "parent", 0], ["ch", "parent", 0], ["row6", "penalty", 1], ["s17", "exception", 1],
    ["def", "definition", 1], ["s40", "reference", 1], ["s41", "reference", 2]]);
  assert.ok(!pack.provisionIds.includes("chapter-exempt"), "chapter-wide carve-outs do not flood every clause");
  assert.ok(!pack.provisionIds.includes("s42"), "references stop after two hops");
  assert.deepEqual(pack.external, [{ exactMention: "e8", instrumentHint: "IT Act", provisionHint: "section 43A", relationId: "e8" }]);
});

test("large parent chapters do not drain the context-pack budget for definitions and cross-references", () => {
  const provisions = [
    p({ id: "ch4", kind: "chapter", text: "Chapter IV ".repeat(4_500) }),
    p({ id: "sec1", kind: "section", parentId: "ch4", text: "Section 1 ".repeat(1_800) }),
    p({ id: "a28", kind: "article", parentId: "sec1", text: "Article 28 ".repeat(500) }),
    p({ id: "a28-3-c", kind: "point", parentId: "a28", text: "(c) takes all measures required pursuant to Article 32;" }),
    p({ id: "def-proc", kind: "definition", text: "'processor' means a natural or legal person which processes personal data on behalf of the controller." }),
    p({ id: "a32", kind: "article", text: "Article 32 Security of processing. ".repeat(50) }),
    p({ id: "ch3", kind: "chapter", text: "Chapter III ".repeat(2_500) }),
  ];
  const edge = (id: string, kind: string, source: string, target: string): LockedEdge =>
    ({ id, kind, sourceProvisionId: source, targetProvisionId: target, exactMention: id, externalTarget: null, status: "proposed" });
  const edges = edgeIndex([
    edge("e-def", "defined_term", "a28-3-c", "def-proc"),
    edge("e-ref", "refers_to", "a28-3-c", "a32"),
    edge("e-ch", "refers_to", "a28-3-c", "ch3"),
  ]);
  const pack = buildContextPack(provisions[3]!, new Map(provisions.map(item => [item.id, item])), edges);
  assert.ok(pack.reasons.some(r => r.provisionId === "def-proc" && r.reason === "definition"),
    "definition must survive even inside a 45k-char Chapter");
  assert.ok(pack.reasons.some(r => r.provisionId === "a32" && r.reason === "reference"),
    "Article 32 cross-reference must survive even inside a 45k-char Chapter");
  assert.ok(!pack.reasons.some(r => r.provisionId === "ch3"),
    "whole structural Chapter container is not dumped as a reference target");
});

test("long passages split at line or sentence ends, repeat the header, and cover every character", () => {
  const body = Array.from({ length: 12 }, (_, i) => `(${i + 1}) The fiduciary shall do thing number ${i + 1}.`).join("\n");
  const drafts = buildSearchTextDrafts("idx", [{ kind: "provision", id: "p", revision: 1, sourceVersionId: "v",
    citation: "Section 8", header: "Act › Section 8", text: body }], 200);
  assert.ok(drafts.length > 1);
  assert.equal(drafts.map(draft => body.slice(draft.sourceStart, draft.sourceEnd)).join(""), body);
  assert.ok(drafts.every(draft => draft.text.startsWith("Act › Section 8\n")));
  assert.ok(drafts.slice(0, -1).every(draft => body[draft.sourceEnd - 1] === "\n" || body[draft.sourceEnd - 1] === "."),
    "no chunk ends mid-sentence when a boundary exists");
  assert.deepEqual(drafts.map(draft => [draft.chunkIndex, draft.chunkCount]),
    drafts.map((_, i) => [i, drafts.length]));
});

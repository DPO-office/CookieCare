import assert from "node:assert/strict";
import { test } from "node:test";
import { PRESENTATION_CASES } from "../evaluation/presentation/cases.js";
import { answersFirst, hasTable, runChecks, topLevelItems } from "../evaluation/presentation/checks.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import { buildDocument } from "../utils/build-document.js";
import { checkQuote } from "../utils/quote.js";

test("W0: the eval set covers every kind of request in the plan, and each case can be checked", () => {
  const ids = PRESENTATION_CASES.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ["full-auto", "gaps-only", "explicit-table", "toggle-narrative", "three-bullets", "ceo-brief", "vendor-email", "memo",
    "hindi", "what-if", "unverified", "narrow-question", "comparison", "safe-to-sign"]) assert.ok(ids.includes(id), id);
  for (const c of PRESENTATION_CASES) assert.ok(c.checks.length, `${c.id} has a code check`);
  // The same writer must produce opposite shapes for the same results when the request differs.
  const table = PRESENTATION_CASES.find(c => c.id === "explicit-table")!.checks;
  const prose = PRESENTATION_CASES.find(c => c.id === "toggle-narrative")!.checks;
  assert.ok(table.some(k => k.kind === "table" && k.present) && prose.some(k => k.kind === "table" && !k.present));
});

test("W0: every quote of a made-up case is really in its document", () => {
  for (const c of PRESENTATION_CASES) {
    if (c.source.kind !== "synthetic") continue;
    const docs = c.source.docs.map((d, i) => buildDocument({ id: d.id, sessionId: "t", name: d.name, order: i + 1, text: d.text }));
    for (const q of c.source.quotes)
      assert.notEqual(checkQuote(docs.find(d => d.id === q.docId)!, { blockId: "", text: q.text }).status, "missing", `${c.id}: ${q.text}`);
  }
});

test("W0: code checks see tables, list items, an answer-first opening and named gaps", () => {
  assert.ok(hasTable("Intro\n\n| A | B |\n|---|---|\n| 1 | 2 |"));
  assert.ok(!hasTable("A | B is not a table"));
  assert.equal(topLevelItems("- one\n  - sub\n- two\n1. three\n| - | x |"), 3);
  assert.ok(answersFirst("Yes. It is capped at 12 months.\n\n## Detail").ok);
  assert.ok(!answersFirst("## Summary\nYes.").ok);
  const gap = { citationLabel: "Article 9(9)", verdict: "partial" } as LedgerEntry;
  assert.deepEqual(runChecks("Only Article 9(9) is partly met.", [{ kind: "all_gaps" }], [gap]).map(r => r.ok), [true]);
  assert.deepEqual(runChecks("All fine.", [{ kind: "all_gaps" }, { kind: "script", pattern: "[\\u0900-\\u097F]", why: "hindi" }], [gap]).map(r => r.ok), [false, false]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILT, PLANNED, readiness, SCENARIOS } from "../evaluation/scenarios.js";
import { allTools } from "./helpers.js";

test("R0: 50 scenarios, every need is either built (tool or proven capability) or assigned to a named phase", () => {
  assert.equal(SCENARIOS.length, 50);
  assert.deepEqual(SCENARIOS.map(s => s.id), Array.from({ length: 50 }, (_, i) => i + 1));
  const tools = Object.keys(allTools());
  for (const s of SCENARIOS) {
    assert.ok(s.needs.length && s.mustHold.length, `scenario ${s.id} says what it needs and what must hold`);
    for (const need of s.needs)
      assert.ok(tools.includes(need) || need in BUILT || need in PLANNED, `scenario ${s.id} needs "${need}", which is neither built nor planned`);
  }
  for (const name of Object.keys(PLANNED)) assert.ok(!tools.includes(name), `"${name}" is built now: move it out of PLANNED`);
  assert.ok(readiness(tools).every(r => !r.waitingFor.some(w => w.startsWith("UNKNOWN"))));
});

test("R0: every route has scenarios, and nothing needs the old compliance-only brief to answer a plain question", () => {
  const routes = new Set(SCENARIOS.map(s => s.route));
  for (const r of ["answer", "compliance", "risk", "compare", "redline", "ask", "refuse"]) assert.ok(routes.has(r as never), r);
  // Plain document and law questions must be answerable without run_compliance_check.
  for (const s of SCENARIOS.filter(x => x.route === "answer")) assert.ok(!s.needs.includes("run_compliance_check"), `scenario ${s.id}`);
});

test("R2: the shared tools exist for the plain-question scenarios", () => {
  const tools = Object.keys(allTools());
  for (const id of ["documents_list", "document_outline", "read_section", "read_page", "search_document", "find_phrases",
    "read_definitions", "follow_references", "fetch_reference", "list_regimes", "find_rules", "lookup_provision",
    "ledger_query", "verify_quote", "create_hypothetical", "set_scope", "assess_batches", "reassess_rule", "progress"])
    assert.ok(tools.includes(id), id);
  const ready = readiness(tools);
  // With R4 built, document Q&A, follow-ups on recorded results and pasted text need nothing more.
  for (const id of [1, 2, 3, 4, 8, 19, 20, 21, 32, 33, 35, 36, 37, 38, 47])
    assert.deepEqual(ready.find(r => r.id === id)?.waitingFor, [], `scenario ${id}`);
});

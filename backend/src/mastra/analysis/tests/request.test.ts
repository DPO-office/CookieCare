import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { BriefSchema } from "../schemas/brief.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { assessorPrompt, parseModelJson } from "../utils/assess.js";
import type { ModelCall, RequestContext } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { ledgerEntriesFor } from "../utils/ledger.js";
import { assessWithReading } from "../utils/reading.js";

/** A supply agreement: the request plumbing must not depend on any one area of law. */
const doc = buildDocument({ id: "sa", sessionId: "s", name: "supply.pdf", order: 1, text: `1. Definitions
1.1 "Goods" means the products listed in Schedule 1.
9. Delivery
9.1 The Supplier shall deliver the Goods within 30 days of each order.
9.2 The Supplier may suspend delivery at its sole discretion.
12. Liability
12.1 The Supplier's liability is capped at the fees paid in the previous 12 months.
` });
const blockOf = (words: string) => doc.blocks.find(b => doc.text.slice(b.start, b.end).includes(words))!.id;

function card(overrides: Partial<RuleCard> & { items: string[] }): RuleCard {
  const { items, ...rest } = overrides;
  return { id: "r1", regimeId: "pb", regimeName: "Acme buying playbook", source: "playbook",
    citation: { label: "Delivery terms", path: ["delivery"] }, title: "Delivery terms", text: "Delivery must be within 30 days, with no right to suspend.",
    parentText: null, definitions: [{ term: "Order", text: "a purchase order issued under the agreement" }], linked: [],
    tags: { addressees: [], documentTypes: [], triggers: null, checkable: null }, relations: [],
    checklist: items.map(id => ({ id, description: `Item ${id}`, kind: "mandatory" as const, proofGuidance: null, traps: id === "X2" ? ["A right to suspend undoes the deadline"] : [] })),
    traps: ["Watch 'sole discretion'"], positions: { preferred: "30 days, no suspension", fallback: "45 days", unacceptable: "No deadline" },
    provenance: { publicationId: null, record: null, playbookQuote: null }, reviewStatus: "playbook", ...rest };
}

const request: RequestContext = { userWords: "Check delivery from our side, be strict", side: "Acme Ltd", role: "buyer",
  statements: ["We order every week"], strictness: "strict", focus: ["Delivery terms"] };

test("the request reaches the Assessor: side, facts, strictness, focus, the user's words; playbook positions, traps, definitions", () => {
  const prompt = assessorPrompt([card({ items: ["X1", "X2"] })], doc, { request });
  for (const expected of ["company playbook: Acme buying playbook", "preferred: 30 days, no suspension", "fallback: 45 days",
    "unacceptable: No deadline", "Watch 'sole discretion'", "A right to suspend undoes the deadline", '"Order": a purchase order',
    "We act for: Acme Ltd (role: buyer)", "- We order every week", "Strict reading", "closer look at: Delivery terms",
    '"Check delivery from our side, be strict"'])
    assert.ok(prompt.includes(expected), expected);
  assert.doesNotMatch(assessorPrompt([card({ items: ["X1"] })], doc), /# The request/, "no request section when nothing was asked");
});

test("'check only section 9': the Assessor reads section 9 with the definitions it uses, nothing else", async () => {
  const prompts: string[] = [];
  const call: ModelCall = async ({ prompt }) => { prompts.push(prompt); return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: [] }) }; };
  await assessWithReading({ call, cards: [card({ items: ["X1"] })], subject: doc, references: [], unavailable: [], evidence: new Map(),
    request: { sections: ["9"] } });
  assert.match(prompts[0]!, /only the parts the user asked to check/);
  assert.match(prompts[0]!, /within 30 days of each order/);
  assert.match(prompts[0]!, /"Goods" means/, "the definition the section uses comes with it");
  assert.doesNotMatch(prompts[0]!.split("<document")[1]!, /liability is capped/, "other clauses are not shown");
  await assert.rejects(assessWithReading({ call, cards: [card({ items: ["X1"] })], subject: doc, references: [], unavailable: [],
    evidence: new Map(), request: { sections: ["77"] } }), /None of the sections 77/);
});

/** Assessor: X1 met, X2 partial, X3 not_met, X4 met with one real and one invented quote. Verifier: scripted per test. */
function fakes(verifier: (ids: string[]) => unknown) {
  const seen: { verifierItems: string[][] } = { verifierItems: [] };
  const call: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) {
      const ids = [...prompt.split("# First lawyer's findings")[1]!.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
      seen.verifierItems.push(ids);
      const out = verifier(ids);
      if (out instanceof Error) throw out;
      return { inputTokens: 5, outputTokens: 5, text: JSON.stringify(out) };
    }
    const quote = (words: string) => [{ blockId: blockOf(words), text: words }];
    return { inputTokens: 10, outputTokens: 10, text: JSON.stringify({ elements: [
      { elementId: "X1", status: "met", reasoning: "Deadline stated.", quotes: quote("within 30 days of each order"), position: "preferred" },
      { elementId: "X2", status: "partial", reasoning: "Suspension right.", quotes: quote("suspend delivery at its sole discretion"), position: "fallback",
        conflict: "The document allows suspension, but the user says orders are weekly." },
      { elementId: "X3", status: "not_met", reasoning: "No penalty.", quotes: [] },
      { elementId: "X4", status: "met", reasoning: "Capped.", quotes: [...quote("capped at the fees paid"), { blockId: "b1", text: "unlimited liability for late delivery" }] },
    ] }) };
  };
  return { call, seen };
}
const four = () => card({ items: ["X1", "X2", "X3", "X4"] });
const read = (call: ModelCall, strictness: RequestContext["strictness"]) => assessWithReading({ call, cards: [four()], subject: doc,
  references: [], unavailable: [], evidence: new Map(), request: { strictness }, verify: true });

test("second check: gaps and repaired quotes only; partial too when the user asked for strict", async () => {
  const agree = (ids: string[]) => ({ elements: ids.map(id => ({ elementId: id, agree: true, status: id === "X3" ? "not_met" : "met", quotes: [], note: "Agree." })) });
  const standard = fakes(agree);
  const result = await read(standard.call, "standard");
  assert.deepEqual(standard.seen.verifierItems, [["X3", "X4"]], "not_met and the item whose invented quote was removed");
  assert.equal(result.verified, 2);
  assert.deepEqual(result.elements.map(e => [e.elementId, e.status, e.verification?.agree ?? null]),
    [["X1", "met", null], ["X2", "partial", null], ["X3", "not_met", true], ["X4", "met", true]]);
  const strict = fakes(agree);
  await read(strict.call, "strict");
  assert.deepEqual(strict.seen.verifierItems, [["X2", "X3", "X4"]]);
});

test("second check disagrees: the item needs review with both views and the entry is disputed; a failed check is noted", async () => {
  const found = fakes(() => ({ elements: [
    { elementId: "X3", agree: false, status: "met", note: "Clause 12.1 is the remedy.", quotes: [{ blockId: blockOf("capped at the fees paid"), text: "capped at the fees paid" }] },
    { elementId: "X4", agree: true, status: "met", note: "Agree.", quotes: [] }] }));
  const { elements } = await read(found.call, "standard");
  const x3 = elements.find(e => e.elementId === "X3")!;
  assert.equal(x3.status, "needs_review");
  assert.equal(x3.verification?.status, "met");
  assert.match(x3.reasoning, /second, independent check disagreed \(met\)/);
  assert.equal(x3.quotes[0]!.text, "capped at the fees paid", "the verifier's checked quote is kept for the reviewer");
  const run = { id: "run", sessionId: "s", brief: BriefSchema.parse({ task: "compliance", documents: [{ docId: "sa" }], verbatim: "x",
    facts: { ourSide: "Acme Ltd", ourRole: "buyer", statements: [] } }), status: "assessing" as const, facts: [], factConflicts: [],
    scope: [], notChecked: [], summary: null, usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0 }, createdAt: "", updatedAt: "" };
  const [entry] = ledgerEntriesFor(run, ["sa"], [four()], elements, { assumptions: ["We order every week (stated by the user)"] });
  assert.equal(entry!.status, "disputed");
  assert.equal(entry!.verification.independent, "disagree");
  assert.equal(entry!.position, "fallback", "the worst position of the playbook rule's items");
  assert.deepEqual(entry!.conflicts, ["The document allows suspension, but the user says orders are weekly."]);
  assert.equal(entry!.perspective, "Acme Ltd (buyer)");
  assert.deepEqual(entry!.assumptions, ["We order every week (stated by the user)"]);

  const broken = fakes(() => new Error("timeout"));
  const after = await read(broken.call, "standard");
  assert.equal(after.elements.find(e => e.elementId === "X3")!.status, "not_met");
  assert.match(after.elements.find(e => e.elementId === "X3")!.reasoning, /second check could not run/);
});

test("JSON from a model: a fenced block wins over braces in the prose around it", () => {
  const schema = z.object({ elements: z.array(z.unknown()) });
  assert.deepEqual(parseModelJson('I checked {the clauses}. ```json\n{"elements":[1]}\n``` Done {ok}.', schema), { elements: [1] });
  assert.deepEqual(parseModelJson('Note {x}: {"elements":[]}', schema), { elements: [] });
  assert.throws(() => parseModelJson("no json here", schema), /did not return JSON/);
});

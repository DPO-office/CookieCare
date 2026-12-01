import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { gdprArticle28Groups } from "../evaluation/gdpr-art28-cards.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { PLAYBOOK_READER_PROMPT } from "../prompts/playbook-reader.js";
import { BriefSchema } from "../schemas/brief.js";
import type { BriefInput } from "../schemas/brief.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { criteriaCards } from "../utils/criteria.js";
import { scriptedModel, textStep, toolStep, verifierAgrees } from "./helpers.js";

const REGIME = "gdpr-test-fixture";
const cards = gdprArticle28Groups().flatMap(g => g.cards);
const SUPPLY = `1. Service
1.1 The Supplier provides the hosting service described in Schedule 1.
2. Incidents
2.1 The Supplier notifies the Customer of any incident within 72 hours.
`;
const MSA = `1. Scope
1.1 This agreement governs all orders.
7. Incident notice
7.2 Any supplier must notify the Customer of an incident within 48 hours of discovery.
`;
const PLAYBOOK = `BUYING PLAYBOOK
1. Incident notice
1.1 Preferred: notice within 24 hours.
1.2 Fallback: notice within 72 hours.
1.3 Never accept: notice "without undue delay" with no deadline.
`;

async function setup() {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "sa", sessionId, name: "supply.pdf", order: 1, text: SUPPLY }));
  await store.saveDocument(buildDocument({ id: "msa", sessionId, name: "msa.pdf", order: 2, text: MSA }));
  await store.saveDocument(buildDocument({ id: "pb", sessionId, name: "playbook.docx", order: 3, text: PLAYBOOK }));
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  const calls = { reader: 0, assessor: [] as string[] };
  const pb = (await store.getDocument(sessionId, "pb"))!;
  const block = (prefix: string) => pb.blocks.find(b => pb.text.slice(b.start, b.end).startsWith(prefix))!.id;
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === PLAYBOOK_READER_PROMPT) {
      calls.reader++;
      return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ title: "Buying playbook", appliesTo: [], positions: [
        { topic: "Incident notice", preferred: "Notice within 24 hours", fallback: "Notice within 72 hours", unacceptable: "No deadline",
          quotes: [{ blockId: block("1.1"), text: "Preferred: notice within 24 hours." }], checklist: [], relatedLaw: [] },
        { topic: "Audit", preferred: "Annual audit", fallback: null, unacceptable: null,
          quotes: [{ blockId: block("1.1"), text: "We audit every supplier each year." }], checklist: [], relatedLaw: [] }] }) };
    }
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    calls.assessor.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id => ({ elementId: id, status: "partial",
      reasoning: "72 hours, not the required deadline.", position: "fallback",
      quotes: [{ blockId: "b4", text: "notifies the Customer of any incident within 72 hours" }] })) }) };
  };
  const run = (brief: Partial<BriefInput>, specialist: (() => ReturnType<typeof textStep>)[], seen: string[] = []) =>
    runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel(specialist, seen) as never },
      { actorId: "alice", sessionId, brief: { documents: [{ docId: "sa" }], confirmScope: false, verbatim: "check it", ...brief } as BriefInput });
  return { store, sessionId, calls, run };
}

test("criteria: the user's rule, another document's clause (read word for word) and an unverified law are checked and labelled", async () => {
  const { run, calls } = await setup();
  const result = await run({ criteria: [
    { title: "Incident notice within 24 hours", source: "user", text: "The supplier must notify incidents within 24 hours." },
    { title: "MSA incident deadline", source: "document", docId: "msa", sectionRef: "7.2" },
    { title: "Review step 3", source: "skill", docId: "msa", sectionRef: "Step 3" },
    { title: "Breach notice", source: "unverified_law", law: "Act X, section 12", text: "Notify within 60 days." },
  ] }, [() => toolStep([{ name: "assess_batches", args: { batchKeys: ["criteria#1"] } }]), () => textStep("Done.")]);

  assert.equal(result.run.status, "complete");
  const scope = result.run.scope.find(s => s.regimeId === "criteria")!;
  assert.deepEqual(scope.unmatched, [{ citation: "Review step 3", reason: 'Section "Step 3" was not found in msa.pdf' }], "never guessed");
  const prompt = calls.assessor[0]!;
  assert.match(prompt, /must notify the Customer of an incident within 48 hours of discovery/, "the clause itself, not a retelling");
  assert.match(prompt, /from the request: requirement stated by the user/);
  assert.match(prompt, /NOT from the knowledge base: written from general knowledge and unverified/);
  const bySource = Object.fromEntries(result.ledger.map(e => [e.citationLabel, e.ruleSource]));
  assert.deepEqual(bySource, { "Incident notice within 24 hours": "custom", "msa.pdf 7.2": "custom", "Act X, section 12 (unverified)": "unverified_law" });
  const unverified = result.ledger.find(e => e.ruleSource === "unverified_law")!;
  assert.match(unverified.verification.note!, /not from the knowledge base/);
});

test("playbook: read once into positions (quotes checked), in scope in full, positions recorded; later checks reuse it", async () => {
  const { run, calls, store, sessionId } = await setup();
  const specialist = () => [() => toolStep([{ name: "set_scope", args: { regimeId: "playbook:pb", rules: [] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: ["playbook:pb#1"] } }]), () => textStep("Done.")];
  const seen: string[] = [];
  const result = await run({ documents: [{ docId: "sa" }, { docId: "pb", role: "playbook" }] }, specialist(), seen);
  assert.equal(calls.reader, 1);
  assert.ok(seen.some(p => p.includes("supplied by the user and is already in scope")), "set_scope cannot replace a supplied scope");
  const scope = result.run.scope.find(s => s.regimeId === "playbook:pb")!;
  assert.deepEqual(scope.items.map(i => i.citationLabel), ["Buying playbook 1.1"]);
  assert.deepEqual(scope.unmatched.map(u => u.citation), ["Audit"], "a position the playbook never wrote is rejected");
  assert.match(calls.assessor[0]!, /company playbook: Buying playbook[\s\S]*preferred: Notice within 24 hours/);
  assert.equal(result.ledger[0]!.position, "fallback");
  assert.equal(result.ledger[0]!.ruleSource, "playbook");
  assert.ok((await store.getDocument(sessionId, "pb"))!.playbook, "the reading is kept with the document");
  await run({ documents: [{ docId: "sa" }, { docId: "pb", role: "playbook" }] }, specialist());
  assert.equal(calls.reader, 1, "not read again");
});

test("criteria plus a named law: the run cannot finish until the law has a scope too", async () => {
  const { run } = await setup();
  const seen: string[] = [];
  const result = await run({ regimes: [{ id: REGIME }], criteria: [{ title: "24h notice", source: "user", text: "Notify within 24 hours." }] }, [
    () => toolStep([{ name: "assess_batches", args: { batchKeys: ["criteria#1"] } }]),
    () => textStep("Done."),
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "x" }] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: ["gdpr-test-fixture:28/3#1"] } }]),
    () => textStep("Done."),
  ], seen);
  assert.ok(seen.some(p => p.includes("No scope is set yet for: gdpr-test-fixture")));
  assert.equal(result.run.status, "complete");
  assert.deepEqual(result.run.scope.map(s => s.regimeId).sort(), ["criteria", REGIME]);
});

test("criteria input: a user criterion without text or a document criterion without a section is rejected with a reason", () => {
  const brief = BriefSchema.parse({ documents: [{ docId: "sa" }], verbatim: "x", criteria: [
    { title: "No text", source: "user" }, { title: "No section", source: "document", docId: "msa" },
    { title: "Checked", source: "user", text: "Notify within 24 hours.", checklist: ["Deadline of 24 hours or less", "Written notice"] }] });
  const msa = buildDocument({ id: "msa", sessionId: "s", name: "msa.pdf", order: 1, text: MSA });
  const { cards, rejected } = criteriaCards(brief.criteria, [msa]);
  assert.deepEqual(rejected, [{ title: "No text", reason: "No requirement text was given" },
    { title: "No section", reason: 'Section "" was not found in msa.pdf' }]);
  assert.deepEqual(cards[0]!.checklist.map(i => i.description), ["Deadline of 24 hours or less", "Written notice"]);
});

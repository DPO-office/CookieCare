import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { gdprArticle28Groups } from "../evaluation/gdpr-art28-cards.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { runWriter } from "../lead/run-writer.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import { BriefSchema } from "../schemas/brief.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { PRESENTATION_SKILLS } from "../skills/presentation/index.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { buildFactsPacket } from "../utils/facts-packet.js";
import { createStepGuard } from "../utils/step-guard.js";
import { validateAnswer } from "../utils/validate-answer.js";
import { decideScope } from "../utils/scope.js";
import { scriptedModel, textStep, toolStep, verifierAgrees } from "./helpers.js";

const REGIME = "gdpr-test-fixture";
const OTHER = "other-law";
const cards: RuleCard[] = gdprArticle28Groups().flatMap(g => g.cards);
const DPA = "1. Processing\n1.1 Processor processes Personal Data only on documented instructions from the Customer.\n";

const call = (name: string, args: unknown) => ({ toolCalls: [{ toolName: name, args }] });

test("step guard: a repeated call with nothing changed is redirected, then stopped; the last step never runs a tool", () => {
  let state = "0";
  const guard = createStepGuard({ maxSteps: 10, stateKey: () => state });
  const steps: unknown[] = [];
  const sys: unknown[] = [];
  assert.equal(guard.prepareStep({ stepNumber: 0, steps, systemMessages: sys }), undefined);
  steps.push(call("find_rules", { q: "x" }));
  assert.equal(guard.prepareStep({ stepNumber: 1, steps, systemMessages: sys }), undefined);
  steps.push(call("find_rules", { q: "x" }));
  const redirect = guard.prepareStep({ stepNumber: 2, steps, systemMessages: sys }) as { systemMessages: { content: string }[] };
  assert.match(redirect.systemMessages.at(-1)!.content, /same input and nothing changed/);
  state = "1"; // progress in between: the same call again is not a stall
  steps.push(call("find_rules", { q: "x" }));
  assert.equal(guard.prepareStep({ stepNumber: 3, steps, systemMessages: sys }), undefined);
  steps.push(call("find_rules", { q: "x" }), call("find_rules", { q: "x" }));
  const stop = guard.prepareStep({ stepNumber: 5, steps, systemMessages: sys }) as { activeTools: string[] };
  assert.deepEqual(stop.activeTools, []);
  assert.match(guard.stopReason({ steps: 6 }), /stalled: find_rules repeated 3 times/);

  const last = createStepGuard({ maxSteps: 4 });
  assert.deepEqual((last.prepareStep({ stepNumber: 3, steps: [], systemMessages: [] }) as { activeTools: string[] }).activeTools, []);
  assert.equal(last.stopReason({ steps: 4 }), "step limit");
});

test("writer guard: after two skill loads the tools are gone, so the answer is still written", async () => {
  const offered: string[][] = [];
  const model = scriptedModel([
    () => toolStep([{ name: "load_skill", args: { id: "direct-answer" } }]),
    () => toolStep([{ name: "load_skill", args: { id: "summary" } }]),
    () => textStep("The answer."),
  ], [], offered);
  const packet = buildFactsPacket({ userMessage: "q", history: [], appNotes: [], documents: [], analystNotes: "n", verifiedQuotes: [],
    ledger: [], lawTexts: [], links: [] });
  const written = await runWriter({ model: model as never, skills: PRESENTATION_SKILLS }, packet, async () => []);
  assert.equal(written.text, "The answer.");
  assert.ok(offered[0]!.includes("load_skill") && offered[1]!.includes("load_skill"));
  assert.deepEqual(offered[2], [], "third step: no tools offered");
});

async function complianceSetup(regimes: string[]) {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "dpa.pdf", order: 1, text: DPA }));
  const info = (id: string) => ({ id, name: id, shortName: id, jurisdiction: "EU", publicationId: null, ruleCount: cards.length,
    taggedRuleCount: 0, checklistRuleCount: cards.length });
  const catalog = new InMemoryRuleCatalog([info(REGIME), info(OTHER)], { [REGIME]: cards, [OTHER]: cards.map(c => ({ ...c, id: c.id.replace(REGIME, OTHER), regimeId: OTHER })) });
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id => ({ elementId: id, status: "met", reasoning: "Stated.",
      quotes: [{ blockId: "b2", text: "only on documented instructions" }] })) }) };
  };
  const brief = BriefSchema.parse({ task: "compliance", documents: [{ docId: "d1" }], regimes: regimes.map(id => ({ id })), confirmScope: false, verbatim: "check" });
  return { store, sessionId, catalog, assessor, brief };
}

test("specialist guard: before a scope only light tools (no whole pages, no fetching); two empty scopes end the run honestly", async () => {
  const { store, sessionId, catalog, assessor, brief } = await complianceSetup([REGIME]);
  const offered: string[][] = [];
  const bogus = { regimeId: REGIME, rules: [{ citation: "Article 99(9)", reason: "x" }] };
  const model = scriptedModel([
    () => toolStep([{ name: "set_scope", args: bogus }]),
    () => toolStep([{ name: "set_scope", args: { ...bogus, rules: [{ citation: "Art. 99(9)", reason: "x" }] } }]),
    () => textStep("I could not find those provisions."),
    () => toolStep([{ name: "set_scope", args: bogus }]),
  ], [], offered);
  const result = await runComplianceCheck({ store, catalog, assessor, specialistModel: model as never }, { actorId: "alice", sessionId, brief });
  assert.ok(!offered[0]!.includes("read_page") && !offered[0]!.includes("fetch_reference") && offered[0]!.includes("set_scope"));
  assert.deepEqual(offered[2], [], "after two empty scopes the agent may only wrap up");
  assert.equal(result.run.stopReason, "scope could not be resolved");
  assert.equal(result.run.status, "failed");
  assert.match(result.run.openWork!.join(" "), /gdpr-test-fixture: requested but not checked.*could not be found/);
});

test("completion: two laws requested and one checked is 'incomplete', with the other named as not done", async () => {
  const { store, sessionId, catalog, assessor, brief } = await complianceSetup([REGIME, OTHER]);
  const offered: string[][] = [];
  const model = scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "x" }] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: ["gdpr-test-fixture:28(3)(a)"] } }]),
    () => textStep("Done."), () => textStep("Done."), () => textStep("Done."), () => textStep("Done."),
  ], [], offered);
  const result = await runComplianceCheck({ store, catalog, assessor, specialistModel: model as never, maxNudges: 1 },
    { actorId: "alice", sessionId, brief });
  assert.ok(offered[1]!.includes("assess_batches") && !offered[1]!.includes("read_page"));
  assert.equal(result.run.status, "incomplete");
  assert.match(result.run.openWork!.join(" "), /other-law: requested but not checked/);
});

test("verdicts are held to the document a sentence names: 'met in the draft' cannot borrow the original's 'met'", () => {
  const original = buildDocument({ id: "o", sessionId: "s", name: "agreement.pdf", order: 1, text: DPA });
  const draft = { ...buildDocument({ id: "w", sessionId: "s", name: "agreement-whatif.pdf", order: 2, text: DPA }), derivedFrom: { docId: "o", sectionRef: "1" } };
  const entry = (doc: string, verdict: "met" | "partial", hypothetical: boolean) =>
    ({ citationLabel: "Requirement 1.1", verdict, documentIds: [doc], hypothetical, runId: "r", ruleSource: "law" } as LedgerEntry);
  const sources = { documents: [original, draft], lawTexts: [], userTexts: [], runsThisTurn: [],
    ledger: [entry("o", "met", false), entry("w", "partial", true)] };
  assert.equal(validateAnswer("Requirement 1.1 is met in the draft.", sources)[0]?.kind, "verdict");
  assert.deepEqual(validateAnswer("Requirement 1.1 is met in agreement.", sources), []);
  assert.deepEqual(validateAnswer("Requirement 1.1 is partially met in the draft.", sources), []);
});

test("lead: a part of the request left open gets one nudge, then reaches the writer as 'Not done'", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "agreement.pdf", order: 1, text: DPA }));
  const profiler: ModelCall = async ({ system }) => {
    assert.equal(system, PROFILER_PROMPT);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ documentType: "agreement", title: null, summary: "x", parties: [], governingLaw: null,
      regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false }) };
  };
  const leadSeen: string[] = [];
  const writerSeen: string[] = [];
  const result = await runLeadAgent({ store, catalog: new InMemoryRuleCatalog([], {}), assessor: profiler, specialistModel: scriptedModel([], []) as never,
    leadModel: scriptedModel([
      () => toolStep([{ name: "track_tasks", args: { tasks: [{ id: "t1", deliverable: "notice period", status: "open" },
        { id: "t2", deliverable: "vendor email", status: "open" }] } }]),
      () => toolStep([{ name: "track_tasks", args: { tasks: [{ id: "t1", status: "done", evidence: "verified clause 1.1" },
        { id: "t2", status: "done", evidence: "run-12345678" }] } }]),
      () => textStep("Notice: see 1.1."),
      () => textStep("Notice: see 1.1. The email is still to do."),
    ], leadSeen) as never,
    writerModel: scriptedModel([() => textStep("Here is the notice period. The vendor email is not done yet.")], writerSeen) as never },
  { actorId: "alice", sessionId, message: "Tell me the notice period and draft a vendor email." });
  assert.ok(leadSeen.some(p => p.includes("run-12345678 was not run in this answer")), "done needs real evidence");
  assert.ok(leadSeen.some(p => p.includes("You have not finished")), "one nudge for the open part");
  assert.match(writerSeen[0]!, /Not done[\s\S]*vendor email: not done/);
  assert.equal(result.stops.lead, "finished");
});

test("specialist guard: batches waiting and the agent keeps doing other things: it is made to assess", async () => {
  const { store, sessionId, catalog, assessor, brief } = await complianceSetup([REGIME]);
  const offered: string[][] = [];
  const keys = [...new Set(decideScope({ regimeId: REGIME, cards, brief, documentTypes: [],
    proposed: [{ citation: "Article 28(3)(a)", reason: "x" }] }).items.map(i => i.batchKey))];
  const model = scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "x" }] } }]),
    () => toolStep([{ name: "progress", args: {} }]),
    () => toolStep([{ name: "progress", args: {} }]),
    () => toolStep([{ name: "progress", args: {} }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: keys } }]),
    () => textStep("Done."),
  ], [], offered);
  const result = await runComplianceCheck({ store, catalog, assessor, specialistModel: model as never }, { actorId: "alice", sessionId, brief });
  assert.deepEqual(offered[4], ["assess_batches"], "after three calls without assessing, only assess_batches is offered");
  assert.equal(result.run.status, "complete");
});

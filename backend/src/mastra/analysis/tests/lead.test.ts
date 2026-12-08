import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { gdprArticle28Groups } from "../evaluation/gdpr-art28-cards.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import type { DocumentProfile } from "../schemas/document.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { checkProfile, ensureProfiles } from "../utils/profile.js";
import { decideScope } from "../utils/scope.js";
import { BriefSchema } from "../schemas/brief.js";
import { scriptedModel, textStep, toolStep, verifierAgrees } from "./helpers.js";

const REGIME = "gdpr-test-fixture";
const cards: RuleCard[] = gdprArticle28Groups().flatMap(g => g.cards);
const TEXT = `1. Processing
1.1 Processor processes Personal Data only on documented instructions from the Customer.
1.2 Processor ensures that its personnel are bound by confidentiality.
2. Term
2.1 Either party may terminate this agreement on 90 days' written notice.
`;

const profileOf = (type: string): DocumentProfile => ({ documentType: type, title: null, summary: "An agreement between two parties.",
  parties: [{ name: "Processor", roles: ["processor"], quote: { blockId: "b2", text: "Processor processes Personal Data" } }],
  governingLaw: null, regimeSignals: [{ regimeId: REGIME, quote: { blockId: "b2", text: "processes Personal Data only on documented instructions" } }],
  activities: [], externalReferences: [{ mention: "invented", quote: { blockId: "b2", text: "a clause that does not exist anywhere" } }],
  language: "en", isPlaybook: false });

/** Fake model calls: the profiler says "DPA"; the Assessor finds 28(3)(b) needs review unless a reference shows staff confidentiality. */
function fakeCalls() {
  const calls = { profiler: 0, assessor: [] as string[] };
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === PROFILER_PROMPT) { calls.profiler++; return { inputTokens: 1, outputTokens: 1, text: JSON.stringify(profileOf("DPA")) }; }
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    calls.assessor.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    const reference = prompt.includes("Reference document: msa.pdf");
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id => id === "C1"
      ? reference ? { elementId: id, status: "met", reasoning: "The MSA binds all staff.", quotes: [{ blockId: "msa:b2", text: "All staff sign confidentiality undertakings" }] }
        : { elementId: id, status: "needs_review", reasoning: "Depends on the MSA, which is not available.", quotes: [] }
      : { elementId: id, status: "met", reasoning: "Stated.", quotes: [{ blockId: "b2", text: "only on documented instructions" }] }) }) };
  };
  return { calls, assessor };
}

async function setup() {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "agreement.pdf", order: 1, text: TEXT }));
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  const fakes = fakeCalls();
  const turn = async (message: string, lead: (() => ReturnType<typeof textStep>)[], specialist: (() => ReturnType<typeof textStep>)[] = [], seen: string[] = []) =>
    runLeadAgent({ store, catalog, assessor: fakes.assessor, leadModel: scriptedModel(lead, seen) as never,
      specialistModel: scriptedModel(specialist, []) as never }, { actorId: "alice", sessionId, message });
  return { store, sessionId, turn, ...fakes };
}

const batchKeysFor = (citation: string) => [...new Set(decideScope({ regimeId: REGIME, cards, documentTypes: [],
  brief: BriefSchema.parse({ documents: [{ docId: "d1" }], verbatim: "x" }), proposed: [{ citation, reason: "x" }] }).items.map(i => i.batchKey))];

test("lead (scenario 1): a plain question is answered with reading tools; no compliance check is started", async () => {
  const { turn, store, sessionId, calls } = await setup();
  const result = await turn("What is the termination notice period?", [
    () => toolStep([{ name: "search_document", args: { docId: "d1", query: "terminate notice" } }]),
    () => toolStep([{ name: "verify_quote", args: { quotes: [{ docId: "d1", text: "terminate this agreement on 90 days' written notice" }] } }]),
    () => textStep("90 days' written notice (clause 2.1)."),
  ]);
  assert.deepEqual(result.toolsCalled, ["search_document", "verify_quote"]);
  assert.deepEqual(result.runIds, []);
  assert.deepEqual(await store.listRuns(sessionId), []);
  assert.equal(result.text, "90 days' written notice (clause 2.1).");
  assert.equal(result.profiled, 1, "the new upload was profiled once");
  assert.equal(calls.profiler, 1);
  const doc = await store.getDocument(sessionId, "d1");
  assert.equal(doc!.profile!.documentType, "DPA");
  assert.deepEqual(doc!.profile!.externalReferences, [], "a profile claim whose quote is not in the document is dropped");
  assert.deepEqual((await store.listMessages(sessionId, 10)).map(m => m.role), ["user", "assistant"]);
});

test("lead (scenario 21): a compliance question goes to the specialist with the user's exact words; the profile fills the scope gap", async () => {
  const { turn, store, sessionId } = await setup();
  const message = "Is this compliant with   GDPR? We are the customer.";
  const seen: string[] = [];
  const result = await turn(message, [
    () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }],
      facts: { ourSide: "Customer", statements: [] }, confirmScope: false } }]),
    () => textStep("Summary from the recorded results."),
  ], [
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "instructions" }] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: [...batchKeysFor("Article 28(3)(a)"), "gdpr-test-fixture:28#1"] } }]),
    () => textStep("Done."),
  ], seen);
  assert.deepEqual(result.toolsCalled, ["run_compliance_check"]);
  const [run] = await store.listRuns(sessionId);
  assert.equal(run!.brief.verbatim, message, "the user's words, not the agent's retelling");
  assert.equal(run!.brief.facts.ourSide, "Customer");
  assert.ok(run!.scope[0]!.items.some(i => i.citationLabel === "Article 28(3), second subparagraph" && i.group === "expected"),
    "the profiled type lets the KB add the rule the agent left out");
  assert.ok(seen.some(p => p.includes("These verdicts are final as recorded")), "the lead sees the recorded results");
  assert.equal(result.runIds.length, 1);
});

test("lead (scenario 16): pasted text becomes a document only if it is really in the user's message", async () => {
  const { turn, store, sessionId } = await setup();
  const clause = "The Supplier may engage subcontractors without notice.";
  const seen: string[] = [];
  await turn(`Is this clause acceptable: "${clause}"`, [
    () => toolStep([{ name: "add_text_document", args: { name: "Pasted clause", text: "The Supplier may engage subcontractors with notice." } }]),
    () => toolStep([{ name: "add_text_document", args: { name: "Pasted clause", text: clause } }]),
    () => textStep("Added."),
  ], [], seen);
  assert.ok(seen.some(p => p.includes("That text is not in the user's message")), "the agent cannot invent the text it checks");
  const pasted = await store.getDocument(sessionId, "pasted-1");
  assert.equal(pasted!.text, clause);
  assert.equal(await store.getDocument(sessionId, "pasted-2"), null);
});

test("lead (scenario 31): the next message sees the conversation so far", async () => {
  const { turn } = await setup();
  await turn("Who are the parties?", [() => textStep("The Processor and the Customer.")]);
  const seen: string[] = [];
  await turn("And which of them gives instructions?", [() => textStep("The Customer.")], [], seen);
  assert.match(seen[0]!, /Who are the parties\?[\s\S]*The Processor and the Customer\.[\s\S]*which of them gives instructions/);
});

test("lead (scenario 35): after the missing agreement is uploaded, only the needs-review results are checked again", async () => {
  const { turn, store, sessionId, calls } = await setup();
  const keys = batchKeysFor("Article 28(3)(b)").concat(batchKeysFor("Article 28(3)(a)"));
  const first = await turn("Check Article 28(3)(a) and (b).", [
    () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }], confirmScope: false,
      scope: { mode: "explicit", include: ["Article 28(3)(a)", "Article 28(3)(b)"] } } }]),
    () => textStep("28(3)(b) needs the MSA."),
  ], [() => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: [...new Set(keys)] } }]), () => textStep("Done.")]);
  const runId = first.runIds[0]!;
  const before = await store.listLedger(sessionId, { runId });
  assert.equal(before.find(e => e.citationLabel === "Article 28(3)(b)")!.verdict, "needs_review");

  await store.saveDocument(buildDocument({ id: "msa", sessionId, name: "msa.pdf", order: 2, text: "1. Staff\nAll staff sign confidentiality undertakings before access.\n" }));
  calls.assessor.length = 0;
  await turn("Here is the MSA it refers to. Re-check what was open.", [
    () => toolStep([{ name: "continue_compliance_check", args: { runId, addDocuments: [{ docId: "msa", role: "reference" }],
      recheck: { verdicts: ["needs_review"] } } }]),
    () => textStep("28(3)(b) is now met, based on the MSA."),
  ], [() => toolStep([{ name: "assess_batches", args: { batchKeys: batchKeysFor("Article 28(3)(b)") } }]), () => textStep("Done.")]);
  assert.equal(calls.assessor.length, 1, "only the reopened result is assessed again");
  assert.match(calls.assessor[0]!, /Reference document: msa\.pdf/);
  const after = await store.listLedger(sessionId, { runId });
  const b = after.find(e => e.citationLabel === "Article 28(3)(b)")!;
  assert.equal(b.verdict, "met");
  assert.equal(b.supersedes, before.find(e => e.citationLabel === "Article 28(3)(b)")!.id, "the new result points to the one it replaces");
  assert.deepEqual(b.documentIds, ["d1", "msa"]);
  assert.equal(after.find(e => e.citationLabel === "Article 28(3)(a)")!.id, before.find(e => e.citationLabel === "Article 28(3)(a)")!.id,
    "results that were not reopened are untouched");
});

test("answer check: an invented quote sends the agent back once; a fixed answer passes, a repeated fault is shown with a note", async () => {
  const fixed = await setup();
  const seen: string[] = [];
  const good = await fixed.turn("What does clause 2.1 say?", [
    () => textStep(`Clause 2.1:\n> "Either party may terminate this agreement at any time without notice."`),
    () => textStep(`Clause 2.1:\n> "Either party may terminate this agreement on 90 days' written notice."`),
  ], [], seen);
  assert.equal(good.check.revisions, 1);
  assert.deepEqual(good.check.problems, []);
  assert.ok(seen.some(p => p.includes("is not in the documents")), "the agent was told what was wrong");
  assert.doesNotMatch(good.text, /Note from the system/);

  const stubborn = await setup();
  const bad = await stubborn.turn("Is this agreement compliant?", [
    () => textStep("Yes, this agreement is fully compliant with the law."),
    () => textStep("Yes, this agreement is fully compliant with the law."),
  ]);
  assert.equal(bad.check.revisions, 1);
  assert.deepEqual(bad.check.problems.map(p => p.kind), ["unrecorded_conclusion"]);
  assert.match(bad.text, /Note from the system: these points could not be confirmed/);
  const stored = await stubborn.store.listMessages(stubborn.sessionId, 2);
  assert.match(stored[1]!.text, /Note from the system/, "the stored answer is the one the user saw");
});

test("profiler: claims without a real quote are dropped; a failure is a warning, not retried every turn", async () => {
  const doc = buildDocument({ id: "d", sessionId: "s", name: "x", order: 1, text: TEXT });
  const checked = checkProfile(doc, { ...profileOf("DPA"), regimeSignals: [{ regimeId: "x", quote: { blockId: "b2", text: "made-up words about a law" } }] });
  assert.deepEqual(checked.regimeSignals, []);
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  const failing = buildDocument({ id: "d1", sessionId, name: "x", order: 1, text: TEXT });
  const ctx = { actorId: "alice", sessionId, store, documents: [failing], cards: new Map(), catalog: new InMemoryRuleCatalog([], {}),
    fetcher: async () => { throw new Error("no"); }, links: { list: [], save: async () => {} } };
  let attempts = 0;
  const broken: ModelCall = async () => { attempts++; throw new Error("model down"); };
  await ensureProfiles(ctx, broken);
  await ensureProfiles(ctx, broken);
  assert.equal(attempts, 1);
  assert.match(failing.warnings.join(" "), /could not be profiled/);
});

test("a second check in the same message reuses what is recorded; an empty second request is refused with the checkpoint", async () => {
  // Live 2026-12-03: an empty second request re-assessed the same 60 provisions. Now: a request naming more provisions
  // runs, but a rule already recorded for the same document and side is copied, not assessed again.
  const { turn, store, sessionId } = await setup();
  const both = [...new Set([...batchKeysFor("Article 28(3)(a)"), ...batchKeysFor("Article 28(3)(b)")])];
  const res = await turn("Check Article 28(3)(a), then (b) as well.", [
    () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }], confirmScope: false,
      scope: { mode: "explicit", include: ["Article 28(3)(a)"] } } }]),
    () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }], confirmScope: false,
      scope: { mode: "explicit", include: ["Article 28(3)(a)", "Article 28(3)(b)"] } } }]),
    () => textStep("Both checked."),
  ], [
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: batchKeysFor("Article 28(3)(a)") } }]),
    () => textStep("Done."),
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: both } }]),
    () => textStep("Done."),
  ]);
  assert.equal(res.runIds.length, 2, "a request that names something new runs");
  const second = await store.listLedger(sessionId, { runId: res.runIds[1]! });
  const reusedA = second.find(e => e.citationLabel === "Article 28(3)(a)");
  assert.ok(reusedA?.reusedFrom, "28(3)(a) was copied from the first check, not assessed again");
  assert.ok(second.some(e => e.citationLabel === "Article 28(3)(b)" && !e.reusedFrom), "28(3)(b) was assessed");

  const { turn: turn2 } = await setup();
  const seen: string[] = [];
  const res2 = await turn2("Check Article 28(3)(a).", [
    () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }], confirmScope: false,
      scope: { mode: "explicit", include: ["Article 28(3)(a)"] } } }]),
    () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], confirmScope: false } }]),
    () => textStep("Done."),
  ], [
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: batchKeysFor("Article 28(3)(a)") } }]),
    () => textStep("Done."),
  ], seen);
  assert.equal(res2.runIds.length, 1, "an empty second request does not start a check");
  assert.ok(seen.some(s => s.includes("names nothing new") && s.includes("checkpoint")), "the lead gets the existing check's checkpoint");
});

test("explicit scope.focus citations are included in the run instead of dropped", async () => {
  const { turn, store, sessionId } = await setup();
  const keys = [...new Set([...batchKeysFor("Article 28(3)(a)"), ...batchKeysFor("Article 28(3)(b)")])];
  const res = await turn("Check 28(3)(a) with focus on 28(3)(b).", [
    () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }], confirmScope: false,
      scope: { mode: "explicit", include: ["Article 28(3)(a)"], focus: ["Article 28(3)(b)"] } } }]),
    () => textStep("Checked both (a) and (b)."),
  ], [
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: keys } }]),
    () => textStep("Done."),
  ]);

  const ledger = await store.listLedger(sessionId, { runId: res.runIds[0]! });
  assert.ok(ledger.some(e => e.citationLabel === "Article 28(3)(a)"));
  assert.ok(ledger.some(e => e.citationLabel === "Article 28(3)(b)"), "explicit focus citation was included and assessed");
});

test("estimate before spending: a check above the threshold waits for the user, and the lead gets a checkpoint saying how to ask", async () => {
  const before = process.env.ANALYSIS_CONFIRM_ABOVE_USD;
  process.env.ANALYSIS_CONFIRM_ABOVE_USD = "0";
  try {
    const { turn, store, sessionId, calls } = await setup();
    const seen: string[] = [];
    const res = await turn("Check Article 28(3).", [
      () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }], confirmScope: false,
        scope: { mode: "explicit", include: ["Article 28(3)(a)", "Article 28(3)(b)"] } } }]),
      () => textStep("This check covers 2 provisions; shall I run it?"),
    ], [
      () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [] } }]),
      () => textStep("Scope proposed."),
    ], seen);
    const run = await store.getRun(sessionId, res.runIds[0]!);
    assert.equal(run!.status, "awaiting_scope_confirmation", "nothing is spent before the user's go");
    assert.ok(run!.estimate?.needsConfirmation && run!.estimate.modelCalls > 0);
    assert.equal(calls.assessor.length, 0);
    const toolResult = seen.find(s => s.includes("\"needs_decision\""));
    assert.ok(toolResult && toolResult.includes("ask_user") && toolResult.includes("~$"), "the checkpoint tells the lead to ask, with the estimate");
  } finally {
    if (before === undefined) delete process.env.ANALYSIS_CONFIRM_ABOVE_USD; else process.env.ANALYSIS_CONFIRM_ABOVE_USD = before;
  }
});

test("turn controller: the same checkpoint twice means no progress, and the lead's turn status lists each check's next step", async () => {
  const { complianceCheckpoint } = await import("../orchestration/checkpoint.js");
  const { noProgress, turnStatus } = await import("../orchestration/turn-controller.js");
  const run = { id: "run-1", status: "incomplete", scope: [{ items: [{}, {}] }], openWork: ["1 rule(s) in scope were not assessed"],
    stopReason: "step limit", notChecked: [] } as never;
  const ledger = [{ status: "verified", verdict: "met", reasoning: "Stated.", citationLabel: "Art 1" },
    { status: "needs_review", verdict: "needs_review", reasoning: "Not checked: stopped.", citationLabel: "Art 2" }] as never;
  const cp = complianceCheckpoint(run, ledger);
  assert.equal(cp.status, "partial");
  assert.deepEqual(cp.next, ["continue", "accept_partial", "ask_user"]);
  assert.match(cp.how.continue!, /continue_compliance_check\(\{ runId: "run-1", confirmScope: true \}\).*Never start a new check/);
  const ctx = { checkpoints: [cp] } as never;
  assert.equal(noProgress(ctx), false);
  assert.match(turnStatus(ctx)!, /run-1: partial; 1 of 2 rule\(s\) recorded.*1 left \(Art 2/);
  (ctx as { checkpoints: unknown[] }).checkpoints.push(complianceCheckpoint(run, ledger));
  assert.equal(noProgress(ctx), true, "the same state reported twice: code stops the work");
});

test("the writer can send work back once: the lead does only that part, then the writer writes from the new notes", async () => {
  const { store, sessionId, assessor } = await setup();
  const catalog = new InMemoryRuleCatalog([], {});
  const leadSeen: string[] = [];
  const res = await runLeadAgent({ store, catalog, assessor,
    leadModel: scriptedModel([() => textStep("Notes: the notice period is 90 days (2.1)."),
      () => textStep("Notes: notice is 90 days (2.1); clause 1.2 binds personnel to confidentiality.")], leadSeen) as never,
    specialistModel: scriptedModel([], []) as never,
    writerModel: scriptedModel([
      () => toolStep([{ name: "request_more_work", args: { what: "the confidentiality part of the question", why: "no facts about it" } }]),
      () => textStep("OK"),
      () => textStep("Notice is **90 days** (2.1), and staff are bound to confidentiality (1.2)."),
    ], []) as never,
  }, { actorId: "alice", sessionId, message: "What is the notice period, and are staff bound to confidentiality?" });
  assert.ok(leadSeen.some(s => s.includes("the writer found a part of the request with no facts: the confidentiality part")));
  assert.match(res.text, /bound to confidentiality/);
  assert.ok(res.traceSteps.some(s => s.id === "writer-sendback" && s.status === "done"));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import type { RuleCatalog } from "../catalog.js";
import { gdprArticle28Groups } from "../evaluation/gdpr-art28-cards.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import { BriefSchema } from "../schemas/brief.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";
import { InMemoryAnalysisStore } from "../storage.js";
import { buildTopicResolver } from "../tools/compliance-tools.js";
import { summarizeRun } from "../tools/lead-tools.js";
import { createSessionTools } from "../tools/session-tools.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument, deriveHypotheticalMany } from "../utils/build-document.js";
import { decideScope } from "../utils/scope.js";
import { scriptedModel, textStep, toolStep, verifierAgrees } from "./helpers.js";

const REGIME = "gdpr-test-fixture";
const cards: RuleCard[] = gdprArticle28Groups().flatMap(g => g.cards);
const brief = (extra: Record<string, unknown> = {}) => BriefSchema.parse({
  task: "compliance", documents: [{ docId: "d1" }], regimes: [{ id: REGIME }],
  confirmScope: false, verbatim: "check this document", ...extra,
});

const DOC_TEXT = `1. Processing
1.1 Processor processes Personal Data only on documented instructions from the Customer.
1.2 Processor ensures that its personnel are bound by confidentiality.
1.3 External policy: https://vendor.example.com/missing-policy
2. Term
2.1 Either party may terminate on 90 days' written notice.
`;

test("topic scope: include and focus resolve topics; unknown citations stay unmatched; explicit synonyms accept specialist proposal", async () => {
  // Topic include ("confidentiality") + topic focus + bogus citation ("Article 28(9)")
  const d = decideScope({
    regimeId: REGIME, cards, documentTypes: [],
    brief: brief({ scope: { mode: "explicit", include: ["confidentiality", "Article 28(9)"], exclude: [], focus: ["confidentiality"] } }),
    proposed: [{ citation: "Article 28(3)(a)", reason: "should stay ignored because explicit had a matched topic" }],
  });
  const labels = d.items.map(i => i.citationLabel);
  assert.ok(labels.includes("Article 28(3)(b)"), "topic 'confidentiality' resolves to 28(3)(b)");
  assert.equal(d.items.find(i => i.citationLabel === "Article 28(3)(b)")!.focus, true, "topic focus marks matching rule");
  assert.deepEqual(d.unmatched.map(u => u.citation), ["Article 28(9)"], "unknown citation is never guessed");
  assert.ok(d.notes.some(n => n.includes('Matched topic "confidentiality"')));

  // Synonym topic in explicit mode: keyword match finds nothing, so specialist's researched proposal is used instead of empty scope
  const syn = decideScope({
    regimeId: REGIME, cards, documentTypes: [],
    brief: brief({ scope: { mode: "explicit", include: ["cross-border obligations"], exclude: [], focus: [] } }),
    proposed: [{ citation: "Article 28(3)(a)", reason: "covers third-country transfers" }],
  });
  assert.deepEqual(syn.items.map(i => i.citationLabel), ["Article 28(3)(a)"]);
  assert.ok(syn.notes.some(n => n.includes("cross-border obligations")));

  // Topic exclude via buildTopicResolver when catalog.search is wired
  const catalog: RuleCatalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  catalog.search = async (_a, _r, q) => q.includes("confidential") ? cards.filter(c => c.citation.label === "Article 28(3)(b)") : [];
  const resolver = await buildTopicResolver({ actorId: "alice", catalog }, REGIME, cards, { exclude: ["confidentiality rules"] });
  const ex = decideScope({
    regimeId: REGIME, cards, documentTypes: [], resolveTopic: resolver,
    brief: brief({ scope: { mode: "auto", include: [], exclude: ["confidentiality rules"], focus: [] } }),
    proposed: [{ citation: "Article 28(3)(a)", reason: "a" }, { citation: "Article 28(3)(b)", reason: "b" }],
  });
  assert.deepEqual(ex.items.map(i => i.citationLabel), ["Article 28(3)(a)"]);
  assert.ok(ex.dropped.some(x => x.citationLabel === "Article 28(3)(b)" && x.reason.includes("confidentiality rules")));
});

test("continue_compliance_check: edit paused scope without confirming, then confirm and assess updated scope", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "dpa.pdf", order: 1, text: DOC_TEXT }));
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 10, outputTokens: 5, text: JSON.stringify({ elements: ids.map(id =>
      ({ elementId: id, status: "met", reasoning: "Covered.", quotes: [{ blockId: "b2", text: "only on documented instructions" }] })) }) };
  };
  const paused = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [
      { citation: "Article 28(3)(a)", reason: "instructions" }, { citation: "Article 28(3)(b)", reason: "confidentiality" }] } }]),
    () => textStep("Please confirm this scope."),
  ], []) as never }, { actorId: "alice", sessionId, brief: brief({ confirmScope: true }) });
  assert.equal(paused.run.status, "awaiting_scope_confirmation");

  // Edit paused scope without confirming yet: zero specialist steps needed, scope updates immediately.
  let specialistCalled = false;
  const edited = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => { specialistCalled = true; return textStep("unexpected"); },
  ], []) as never }, { actorId: "alice", sessionId, runId: paused.run.id,
    scopeChanges: { remove: ["Article 28(3)(b)"], add: ["Article 28(2)"], focus: ["Article 28(2)"] } });
  assert.equal(specialistCalled, false, "editing an unconfirmed scope returns right away without extra LLM calls");
  assert.equal(edited.run.status, "awaiting_scope_confirmation");
  const updatedLabels = edited.run.scope[0]!.items.map(i => i.citationLabel).sort();
  assert.deepEqual(updatedLabels, ["Article 28(2)", "Article 28(3)(a)"]);
  assert.equal(edited.run.scope[0]!.items.find(i => i.citationLabel === "Article 28(2)")!.focus, true);

  // Confirm and run: only the edited scope's batches are assessed.
  const batches = [...new Set(edited.run.scope[0]!.items.map(i => i.batchKey))];
  const done = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => toolStep([{ name: "assess_batches", args: { batchKeys: batches } }]), () => textStep("Done."),
  ], []) as never }, { actorId: "alice", sessionId, runId: paused.run.id, confirmScope: true });
  assert.equal(done.run.status, "complete");
  assert.deepEqual(done.ledger.map(e => e.citationLabel).sort(), ["Article 28(2)", "Article 28(3)(a)"]);

  // summarizeRun exposes verified quotes directly
  const summary = summarizeRun(done);
  assert.ok(summary.results.every(r => (r.quotes?.length ?? 0) > 0), "summarizeRun includes verified quotes");
});

test("follow-up recheck: flexible citation matching delivers user pointer note and follow-up words to Assessor; active runs & failed links persist across turns", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "dpa.pdf", order: 1, text: DOC_TEXT }));
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });

  let fetchCalls = 0;
  const fetchReference = async (url: string) => { fetchCalls++; return { ok: false as const, url, reason: "the server answered HTTP 404" }; };

  const assessorPrompts: string[] = [];
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === PROFILER_PROMPT) return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({
      documentType: "Agreement", title: null, summary: "An agreement.", parties: [], governingLaw: null,
      regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false }) };
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    assessorPrompts.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    const sawNote = prompt.includes("Clause 1.2");
    return { inputTokens: 10, outputTokens: 5, text: JSON.stringify({ elements: ids.map(id => id === "C1"
      ? sawNote
        ? { elementId: id, status: "met", reasoning: "Clause 1.2 binds personnel.", quotes: [{ blockId: "b3", text: "personnel are bound by confidentiality" }] }
        : { elementId: id, status: "not_met", reasoning: "Missed clause 1.2.", quotes: [] }
      : { elementId: id, status: "met", reasoning: "Ok.", quotes: [{ blockId: "b2", text: "only on documented instructions" }] }) }) };
  };

  const bKeys = [...new Set(decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: [],
    proposed: [{ citation: "Article 28(3)(b)", reason: "confidentiality" }] }).items.map(i => i.batchKey))];

  // Turn 1: Lead fetches failing link + runs compliance check (28(3)(b) ends not_met)
  const turn1 = await runLeadAgent({
    store, catalog, assessor, fetchReference,
    leadModel: scriptedModel([
      () => toolStep([{ name: "fetch_reference", args: { url: "https://vendor.example.com/missing-policy" } }]),
      () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], regimes: [{ id: REGIME }],
        confirmScope: false, scope: { mode: "explicit", include: ["Article 28(3)(b)"] } } }]),
      () => textStep("Article 28(3)(b) is not met."),
    ], []) as never,
    specialistModel: scriptedModel([
      () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [] } }]),
      () => toolStep([{ name: "assess_batches", args: { batchKeys: bKeys } }]),
      () => textStep("Done."),
    ], []) as never,
  }, { actorId: "alice", sessionId, message: "Check Article 28(3)(b) and fetch the linked policy." });
  const runId = turn1.runIds[0]!;
  assert.equal(fetchCalls, 1);
  assert.match(assessorPrompts[0]!, /missing-policy \(the server answered HTTP 404\)/, "failed link from Turn 1 reaches compliance run");

  // Turn 2: Lead sees active runId in prompt, remembers failed fetch without hitting network, and re-checks with short citation + pointer note
  const leadSeen: string[] = [];
  assessorPrompts.length = 0;
  await runLeadAgent({
    store, catalog, assessor, fetchReference,
    leadModel: scriptedModel([
      () => toolStep([{ name: "fetch_reference", args: { url: "https://vendor.example.com/missing-policy" } }]),
      () => toolStep([{ name: "continue_compliance_check", args: {
        runId, recheck: { citations: ["Art 28(3)(b)"] }, note: "User pointed to Clause 1.2 for confidentiality" } }]),
      () => textStep("After re-checking Clause 1.2, Article 28(3)(b) is met."),
    ], leadSeen) as never,
    specialistModel: scriptedModel([
      () => toolStep([{ name: "assess_batches", args: { batchKeys: bKeys } }]),
      () => textStep("Re-checked."),
    ], []) as never,
  }, { actorId: "alice", sessionId, message: "Clause 1.2 DOES cover confidentiality — check again." });

  assert.equal(fetchCalls, 1, "failed URL from Turn 1 is remembered on Turn 2 without re-fetching");
  assert.ok(leadSeen[0]!.includes(runId), "Turn 2 lead prompt includes earlier runId");
  assert.ok(leadSeen.some(p => p.includes("Already tried: the server answered HTTP 404")));
  assert.equal(assessorPrompts.length, 1);
  assert.match(assessorPrompts[0]!, /User pointed to Clause 1\.2 for confidentiality/, "recheck note reaches Assessor");
  assert.match(assessorPrompts[0]!, /Follow-up: Clause 1\.2 DOES cover confidentiality/, "follow-up message reaches Assessor");
  const updated = (await store.listLedger(sessionId, { runId })).find(e => e.citationLabel === "Article 28(3)(b)")!;
  assert.equal(updated.verdict, "met");
  assert.match(updated.verification.note ?? "", /User pointed to Clause 1\.2/);
});

test("multi-edit what-ifs: deriveHypotheticalMany, create_hypothetical edits, and brief.hypothetical.edits", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  const doc = buildDocument({ id: "d1", sessionId, name: "contract.pdf", order: 1, text: DOC_TEXT });
  await store.saveDocument(doc);

  // Overlapping sections are rejected cleanly
  assert.throws(() => deriveHypotheticalMany(doc, [
    { sectionRef: "1", replacementText: "1. New" },
    { sectionRef: "1.2", replacementText: "1.2 New" },
  ], "bad"), /overlap/);

  // Tool supports multiple edits in one call and chaining preserves original docId
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  const ctx = { actorId: "alice", sessionId, catalog, store, documents: [doc], cards: new Map(),
    fetcher: async () => { throw new Error("no network"); }, links: { list: [], save: async () => {} } };
  const tools = createSessionTools(ctx);
  const made = await (tools.create_hypothetical as any).execute({
    docId: "d1", edits: [
      { section: "1.2", replacementText: "1.2 Every authorised person signs a strict confidentiality covenant." },
      { section: "2.1", replacementText: "2.1 Either party may terminate on 30 days' written notice." },
    ],
  }, {});
  const copy = (await store.getDocument(sessionId, made.docId))!;
  assert.match(copy.text, /strict confidentiality covenant/);
  assert.match(copy.text, /30 days' written notice/);
  assert.equal(copy.derivedFrom?.docId, "d1");
  assert.equal(copy.derivedFrom?.sectionRef, "1.2, 2.1");

  // brief.hypothetical.edits in runComplianceCheck checks the multi-edited copy
  const seenPrompts: string[] = [];
  const assessor: ModelCall = async ({ prompt }) => {
    seenPrompts.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id =>
      ({ elementId: id, status: "met", reasoning: "Ok.", quotes: [{ blockId: "b3", text: "strict confidentiality covenant" }] })) }) };
  };
  const bKeys = [...new Set(decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: [],
    proposed: [{ citation: "Article 28(3)(b)", reason: "confidentiality" }] }).items.map(i => i.batchKey))];
  const res = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(b)", reason: "confidentiality" }] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: bKeys } }]), () => textStep("Done."),
  ], []) as never }, { actorId: "alice", sessionId, brief: brief({
    hypothetical: { docId: "d1", edits: [
      { sectionRef: "1.2", replacementText: "1.2 Every authorised person signs a strict confidentiality covenant." },
      { sectionRef: "2.1", replacementText: "2.1 Either party may terminate on 30 days' written notice." },
    ] },
  }) });
  assert.equal(res.ledger[0]!.hypothetical, true);
  assert.match(seenPrompts[0]!, /strict confidentiality covenant/);
  assert.match(seenPrompts[0]!, /30 days' written notice/);
  assert.doesNotMatch(seenPrompts[0]!, /90 days' written notice/);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { scriptedModel, textStep, toolStep, verifierAgrees } from "./helpers.js";
import { gdprArticle28Groups } from "../evaluation/gdpr-art28-cards.js";
import { BriefSchema } from "../schemas/brief.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { buildDocument } from "../utils/build-document.js";
import { aggregate, checklistOf, decideScope } from "../utils/scope.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";

const REGIME = "gdpr-test-fixture";
const cards: RuleCard[] = gdprArticle28Groups().flatMap(g => g.cards);
const brief = (extra: Record<string, unknown> = {}) => BriefSchema.parse({ task: "compliance", documents: [{ docId: "d1" }],
  regimes: [{ id: REGIME }], confirmScope: false, verbatim: "check this DPA against GDPR", ...extra });

test("scope: code matches the AI's citations, reports unknown ones, and batches siblings", () => {
  const d = decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: [], proposed: [
    { citation: "Article 28(3)", reason: "processor contract terms" },
    { citation: "Art 28(2)", reason: "sub-processors" },
    { citation: "Article 99", reason: "made up" },
  ] });
  const labels = d.items.map(i => i.citationLabel);
  assert.ok(labels.includes("Article 28(3)") && labels.includes("Article 28(3)(h)") && labels.includes("Article 28(2)"));
  assert.ok(!labels.includes("Article 28(4)"), "nothing the AI did not propose and the KB does not require");
  assert.deepEqual(d.unmatched.map(u => u.citation), ["Article 99"]);
  const pointBatch = d.items.find(i => i.citationLabel === "Article 28(3)(a)")!.batchKey;
  assert.equal(d.items.find(i => i.citationLabel === "Article 28(3)(b)")!.batchKey, pointBatch, "siblings share a batch");
  assert.ok(d.items.filter(i => i.batchKey === pointBatch).length <= 8);
});

test("scope: a rule the AI forgot is added by KB tags once the document type is known (live smoke 2026-11-30)", () => {
  // The live specialist proposed these and left out the second subparagraph of 28(3).
  const proposed = ["28(2)", "28(3)", "28(3)(a)", "28(3)(b)", "28(3)(c)", "28(3)(e)", "28(3)(f)", "28(3)(g)", "28(3)(h)", "28(4)"]
    .map(c => ({ citation: `Article ${c}`, reason: "proposed" }));
  const second = "Article 28(3), second subparagraph";
  const blind = decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: [], proposed });
  assert.ok(!blind.items.some(i => i.citationLabel === second), "without a document type there is no safety net");
  const typed = decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: ["DPA"], proposed });
  const item = typed.items.find(i => i.citationLabel === second);
  assert.equal(item?.group, "expected");
});

test("scope: KB tags add required rules, drop uncheckable ones; the user's include/exclude/focus win", () => {
  const tagged = cards.map(c => c.citation.label === "Article 28(4)"
    ? { ...c, tags: { ...c.tags, documentTypes: ["DPA"], checkable: true } }
    : c.citation.label === "Article 28(3)(c)" ? { ...c, tags: { ...c.tags, checkable: false } } : c);
  const d = decideScope({ regimeId: REGIME, cards: tagged, documentTypes: ["DPA"],
    brief: brief({ scope: { mode: "auto", include: [], exclude: ["Article 28(3)(h)", "transfers"], focus: ["Article 28(3)(a)"] } }),
    proposed: [{ citation: "Article 28(3)", reason: "core" }] });
  const labels = d.items.map(i => i.citationLabel);
  assert.ok(labels.includes("Article 28(4)"), "added because the KB says a DPA must have it");
  assert.equal(d.items.find(i => i.citationLabel === "Article 28(4)")!.group, "expected");
  assert.ok(!labels.includes("Article 28(3)(c)") && d.dropped.some(x => /Cannot be checked/.test(x.reason)));
  assert.ok(!labels.includes("Article 28(3)(h)") && d.dropped.some(x => x.reason === "Excluded by the user"));
  assert.ok(d.notes.some(n => n.includes('"transfers"')), "a topic that is not a citation is reported, not guessed");
  assert.equal(d.items.find(i => i.citationLabel === "Article 28(3)(a)")!.focus, true);

  const explicit = decideScope({ regimeId: REGIME, cards, documentTypes: ["DPA"],
    brief: brief({ scope: { mode: "explicit", include: ["Article 28(2)"], exclude: [], focus: [] } }),
    proposed: [{ citation: "Article 28(3)", reason: "AI wanted more" }] });
  assert.deepEqual(explicit.items.map(i => i.citationLabel), ["Article 28(2)"], "explicit = only what the user named");
});

test("verdict per rule: all met is met, all not_met is not_met, mixed is partial, unclear never becomes met", () => {
  assert.equal(aggregate(["met", "met"]), "met");
  assert.equal(aggregate(["not_met", "not_met"]), "not_met");
  assert.equal(aggregate(["met", "not_met"]), "partial");
  assert.equal(aggregate(["needs_review", "not_met"]), "needs_review");
  assert.equal(aggregate(["met", "needs_review"]), "partial");
  assert.equal(aggregate(["not_applicable", "met"]), "met");
  assert.equal(aggregate([]), "needs_review");
  const lawOnly = { ...cards[0]!, checklist: [] };
  assert.equal(checklistOf(lawOnly).length, 1, "a law card without a reviewed checklist is judged as one item");
});

// ---- the specialist end to end, driven by a scripted model ----

const DPA = `1. Processing
1.1 Processor processes Personal Data only on documented instructions from the Customer.
1.2 Processor ensures that its personnel are bound by confidentiality.
`;

async function setup(briefExtra: Record<string, unknown> = {}) {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "dpa.pdf", order: 1, text: DPA }));
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  const assessorCalls: string[] = [];
  // Fake Assessor: every item met, quoting a real sentence, except 28(3)(b)'s item which it leaves not_met.
  const assessor: ModelCall = async ({ system, prompt }) => {
    assessorCalls.push(prompt);
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 100, outputTokens: 20, text: JSON.stringify({ elements: ids.map(id => id === "C1"
      ? { elementId: id, status: "not_met", quotes: [], reasoning: "No confidentiality commitment for all authorised persons." }
      : { elementId: id, status: "met", reasoning: "Stated.", quotes: [{ blockId: "b2", text: "only on documented instructions" }] }) }) };
  };
  const scope = decideScope({ regimeId: REGIME, cards, brief: brief(briefExtra), documentTypes: [],
    proposed: [{ citation: "Article 28(3)(a)", reason: "instructions" }, { citation: "Article 28(3)(b)", reason: "confidentiality" }] });
  const batchKeys = [...new Set(scope.items.map(i => i.batchKey))];
  return { store, sessionId, catalog, assessor, assessorCalls, batchKeys };
}

test("specialist: scopes, assesses, records verdicts in the ledger; the end check stops an early finish", async () => {
  const { store, sessionId, catalog, assessor, assessorCalls, batchKeys } = await setup();
  const seen: string[] = [];
  const model = scriptedModel([
    () => toolStep([{ name: "document_outline", args: { docId: "d1" } }]),
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [
      { citation: "Article 28(3)(a)", reason: "instructions" }, { citation: "Article 28(3)(b)", reason: "confidentiality" }] } }]),
    () => textStep("All done."), // tries to stop before assessing anything
    () => toolStep([{ name: "assess_batches", args: { batchKeys } }]),
    () => textStep("Checked Article 28(3)(a) and (b)."),
  ], seen);
  const result = await runComplianceCheck({ store, catalog, assessor, specialistModel: model as never },
    { actorId: "alice", sessionId, brief: brief() });

  assert.ok(seen.some(p => p.includes("You are not finished")), "the end check sent the agent back");
  assert.equal(result.run.status, "complete");
  assert.equal(assessorCalls.length, batchKeys.length + 1, "one Assessor call per batch, plus the second check of the one gap");
  assert.match(assessorCalls.at(-1)!, /First lawyer's findings[\s\S]*\[C1\] status: not_met/);
  assert.doesNotMatch(assessorCalls.at(-1)!.split("First lawyer's findings")[1]!, /\[B1\]/, "met items are not re-checked");
  const byLabel = Object.fromEntries(result.ledger.map(e => [e.citationLabel, e.verdict]));
  assert.equal(byLabel["Article 28(3)(a)"], "met");
  assert.equal(byLabel["Article 28(3)(b)"], "not_met");
  assert.equal(result.ledger.find(e => e.citationLabel === "Article 28(3)(b)")!.verification.independent, "agree");
  assert.equal(result.ledger.find(e => e.citationLabel === "Article 28(3)(a)")!.verification.independent, "skipped");
  const a = result.ledger.find(e => e.citationLabel === "Article 28(3)(a)")!;
  assert.equal(a.elements[0]!.quotes[0]!.text, "only on documented instructions", "verdicts carry checked quotes");
  assert.equal((await store.listLedger(sessionId)).length, result.ledger.length, "the ledger is persisted");
});

test("specialist: batches the agent leaves are assessed by code; a stopped check records what is left, never drops it", async () => {
  const { store, sessionId, catalog, assessor } = await setup();
  const scopeOnly = () => scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "x" }] } }]),
    () => textStep("Stopping."), () => textStep("Stopping."), () => textStep("Stopping."), () => textStep("Stopping."),
  ], []);
  // The agent scoped and stopped: assessing needs no agent turn, so code does it (step 3 of the check).
  const finished = await runComplianceCheck({ store, catalog, assessor, specialistModel: scopeOnly() as never, maxNudges: 1 },
    { actorId: "alice", sessionId, brief: brief() });
  assert.equal(finished.run.status, "complete");
  assert.notEqual(finished.ledger[0]!.verdict, "needs_review");

  // Stopped by the user: what is left is recorded as not checked and the run is closed as incomplete.
  const { store: s2, sessionId: id2, catalog: c2, assessor: a2 } = await setup();
  const stop = new AbortController();
  const aborting = scriptedModel([
    () => { stop.abort(); return toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "x" }] } }]); },
    () => textStep("Stopping."),
  ], []);
  const stopped = await runComplianceCheck({ store: s2, catalog: c2, assessor: a2, specialistModel: aborting as never, abortSignal: stop.signal },
    { actorId: "alice", sessionId: id2, brief: brief() });
  assert.notEqual(stopped.run.status, "assessing", "a stopped run is always closed");
  assert.ok(stopped.ledger.every(e => e.verdict === "needs_review"), "nothing is judged after the stop");
});

test("specialist: an error during the check closes the run as incomplete with the reason (never left 'assessing')", async () => {
  const { store, sessionId, catalog } = await setup();
  const failing: ModelCall = async () => { throw new Error("HTTP 429 tokens_per_day"); };
  const model = scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "x" }] } }]),
    () => textStep("Done."),
  ], []);
  const result = await runComplianceCheck({ store, catalog, assessor: failing, specialistModel: model as never },
    { actorId: "alice", sessionId, brief: brief() });
  const saved = await store.getRun(sessionId, result.run.id);
  assert.notEqual(saved!.status, "assessing");
  assert.equal(saved!.status, "incomplete");
  assert.match(saved!.stopReason ?? "", /error: .*429/);
});

test("specialist: with scope confirmation it stops for the user, then continues on confirm", async () => {
  const { store, sessionId, catalog, assessor, batchKeys } = await setup({ confirmScope: true });
  const first = scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [
      { citation: "Article 28(3)(a)", reason: "instructions" }, { citation: "Article 28(3)(b)", reason: "confidentiality" }] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys } }]), // refused while waiting
    () => textStep("Proposed scope: Article 28(3)(a) and (b). Please confirm."),
  ], []);
  const paused = await runComplianceCheck({ store, catalog, assessor, specialistModel: first as never },
    { actorId: "alice", sessionId, brief: brief({ confirmScope: true }) });
  assert.equal(paused.run.status, "awaiting_scope_confirmation");
  assert.equal(paused.ledger.length, 0, "nothing assessed before the user confirms");

  const second = scriptedModel([() => toolStep([{ name: "assess_batches", args: { batchKeys } }]), () => textStep("Done.")], []);
  const done = await runComplianceCheck({ store, catalog, assessor, specialistModel: second as never },
    { actorId: "alice", sessionId, runId: paused.run.id, confirmScope: true });
  assert.equal(done.run.status, "complete");
  assert.equal(done.ledger.length, 2);
});

test("specialist: another user cannot run a check on someone else's session", async () => {
  const { store, sessionId, catalog, assessor } = await setup();
  await assert.rejects(runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([], []) as never },
    { actorId: "mallory", sessionId, brief: brief() }), /Session not found/);
});

test("specialist: fetches only the document's own links; the verdict cites the dated snapshot; a failed fetch is disclosed", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "dpa.pdf", order: 1,
    text: `${DPA}1.3 Our staff rules are at https://vendor.example.com/staff and sub-processors at https://vendor.example.com/subs.\n` }));
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  const fetched: string[] = [];
  const fetchReference = async (url: string) => {
    fetched.push(url);
    return url.endsWith("/staff")
      ? { ok: true as const, url, finalUrl: url, contentType: "text/html", sha256: "0123456789abcdef".repeat(4), fetchedAt: "2026-11-30T10:00:00.000Z",
          text: "1. Staff\nEveryone given access is bound by a commitment of confidentiality." }
      : { ok: false as const, url, reason: "the server answered HTTP 404" };
  };
  const prompts: string[] = [];
  const assessor: ModelCall = async ({ prompt }) => {
    prompts.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 100, outputTokens: 20, text: JSON.stringify({ elements: ids.map(id => id === "C1"
      ? { elementId: id, status: "met", reasoning: "Linked staff rules.", quotes: [{ blockId: "link-0123456789:b1", text: "bound by a commitment of confidentiality" }] }
      : { elementId: id, status: "needs_review", reasoning: "Depends on the sub-processor list.", quotes: [] }) }) };
  };
  const batchKeys = [...new Set(decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: [],
    proposed: [{ citation: "Article 28(3)(b)", reason: "confidentiality" }] }).items.map(i => i.batchKey))];
  const seen: string[] = [];
  const model = scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(b)", reason: "confidentiality" }] } }]),
    () => toolStep([{ name: "fetch_reference", args: { url: "http://169.254.169.254/latest/meta-data/" } }]),
    () => toolStep([{ name: "fetch_reference", args: { url: "https://vendor.example.com/staff" } },
      { name: "fetch_reference", args: { url: "https://vendor.example.com/subs" } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys } }]),
    () => textStep("Done."),
  ], seen);
  const result = await runComplianceCheck({ store, catalog, assessor, specialistModel: model as never, fetchReference },
    { actorId: "alice", sessionId, brief: brief() });

  assert.deepEqual(fetched.sort(), ["https://vendor.example.com/staff", "https://vendor.example.com/subs"], "a URL not in the document is never fetched");
  assert.ok(seen.some(p => p.includes("Only links that appear in the uploaded documents can be fetched")));
  assert.deepEqual(result.run.linked!.map(l => [l.url, l.status]),
    [["https://vendor.example.com/staff", "fetched"], ["https://vendor.example.com/subs", "failed"]].sort((a, b) => a[0]!.localeCompare(b[0]!)));
  assert.match(prompts[0]!, /Fetched from https:\/\/vendor\.example\.com\/staff on 2026-11-30/);
  assert.match(prompts[0]!, /could not be retrieved[\s\S]*vendor\.example\.com\/subs \(the server answered HTTP 404\)/);
  const entry = result.ledger.find(e => e.citationLabel === "Article 28(3)(b)")!;
  assert.equal(entry.verdict, "met");
  assert.deepEqual(entry.documentIds, ["d1", "link-0123456789"]);
  assert.equal(entry.elements[0]!.quotes[0]!.docId, "link-0123456789");
  assert.ok(entry.externalDependencies.some(d => d.includes("vendor.example.com/staff (fetched 2026-11-30")));
  assert.ok(entry.externalDependencies.some(d => d.includes("vendor.example.com/subs (not available")));
  assert.ok(await store.getDocument(sessionId, "link-0123456789"), "the snapshot is stored with the session");
});

test("scope: the safety net uses every document being checked, not just the first", () => {
  const proposed = [{ citation: "Article 28(3)", reason: "proposed" }];
  const d = decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: ["NDA", "DPA"], proposed });
  assert.ok(d.items.some(i => i.citationLabel === "Article 28(3), second subparagraph" && i.group === "expected"));
});

/** A store with two documents ready to check and the fixture catalog; the fake Assessor finds every item met. */
async function twoDocs() {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  for (const id of ["d1", "d2"]) await store.saveDocument(buildDocument({ id, sessionId, name: `${id}.pdf`, order: 1, text: DPA }));
  const catalog = new InMemoryRuleCatalog([{ id: REGIME, name: "GDPR (test)", shortName: "GDPR", jurisdiction: "EU",
    publicationId: null, ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.length }], { [REGIME]: cards });
  const prompts: string[] = [];
  const assessor: ModelCall = async ({ system, prompt }) => {
    prompts.push(prompt);
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id =>
      ({ elementId: id, status: "met", reasoning: "Stated.", quotes: [{ blockId: "b2", text: "only on documented instructions" }] })) }) };
  };
  const a = decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: [], proposed: [{ citation: "Article 28(3)(a)", reason: "x" }] });
  return { store, sessionId, catalog, assessor, prompts, batchKeys: [...new Set(a.items.map(i => i.batchKey))] };
}
const docOfPrompt = (p: string) => /<document id="([^"]+)"/.exec(p)?.[1];

test("several documents: verdicts per document; a document added later is assessed alone; a re-check names its document", async () => {
  const { store, sessionId, catalog, assessor, prompts, batchKeys } = await twoDocs();
  const scope = [{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "instructions" }] } }];
  const first = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([() => toolStep(scope),
    () => toolStep([{ name: "assess_batches", args: { batchKeys } }]), () => textStep("Done.")], []) as never },
    { actorId: "alice", sessionId, brief: brief() });
  assert.equal(first.run.status, "complete");
  assert.deepEqual(prompts.map(docOfPrompt), ["d1"]);

  prompts.length = 0;
  const added = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => toolStep([{ name: "assess_batches", args: { batchKeys } }]), () => textStep("Done.")], []) as never },
    { actorId: "alice", sessionId, runId: first.run.id, addDocuments: [{ docId: "d2" }] });
  assert.equal(added.run.status, "complete");
  assert.deepEqual(prompts.map(docOfPrompt), ["d2"], "only the new document is assessed");
  assert.deepEqual(added.ledger.map(e => e.documentIds[0]).sort(), ["d1", "d2"]);

  prompts.length = 0;
  const seen: string[] = [];
  const again = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => toolStep([{ name: "reassess_rule", args: { citation: "Article 28(3)(a)", note: "see clause 1.1" } }]),
    () => toolStep([{ name: "reassess_rule", args: { citation: "Article 28(3)(a)", docId: "d2", note: "see clause 1.1" } }]),
    () => textStep("Done.")], seen) as never }, { actorId: "alice", sessionId, runId: first.run.id });
  assert.ok(seen.some(p => p.includes("checked for several documents (d1, d2)")), "an unclear re-check is refused");
  assert.deepEqual(prompts.map(docOfPrompt), ["d2"], "the re-check touches only the named document");
  const current = again.ledger.filter(e => e.citationLabel === "Article 28(3)(a)");
  assert.equal(current.length, 2, "one current verdict per document; the old d2 verdict is superseded");
  assert.ok(current.find(e => e.documentIds[0] === "d2")!.supersedes);
});

test("what-if: the copy with the user's wording is checked in place of the original and marked hypothetical", async () => {
  const { store, sessionId, catalog, prompts } = await twoDocs();
  const assessor: ModelCall = async ({ prompt }) => {
    prompts.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    const promised = prompt.includes("every person it authorises is bound by a commitment of confidentiality");
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id => promised
      ? { elementId: id, status: "met", reasoning: "Stated.", quotes: [{ blockId: "b3", text: "bound by a commitment of confidentiality" }] }
      : { elementId: id, status: "not_met", reasoning: "Missing.", quotes: [] }) }) };
  };
  const whatIf = { docId: "d1", sectionRef: "1.2", replacementText: "1.2 Processor ensures that every person it authorises is bound by a commitment of confidentiality." };
  const b = decideScope({ regimeId: REGIME, cards, brief: brief(), documentTypes: [], proposed: [{ citation: "Article 28(3)(b)", reason: "x" }] });
  const result = await runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(b)", reason: "confidentiality" }] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys: [...new Set(b.items.map(i => i.batchKey))] } }]), () => textStep("Done.")], []) as never },
    { actorId: "alice", sessionId, brief: brief({ hypothetical: whatIf }) });
  const entry = result.ledger.find(e => e.citationLabel === "Article 28(3)(b)")!;
  assert.equal(entry.documentIds[0], `d1-whatif-${result.run.id}`);
  assert.equal(entry.hypothetical, true);
  assert.equal(entry.verdict, "met");
  assert.ok(entry.assumptions.some(a => a.startsWith("What-if: section 1.2")));
  assert.doesNotMatch(prompts[0]!, /personnel are bound by confidentiality/, "the original wording is not what is checked");
});

test("the brief reaches the Assessor: side, facts, strictness, sections; a section that does not exist is never guessed", async () => {
  const { store, sessionId, catalog, assessor, prompts, batchKeys } = await twoDocs();
  const facts = { ourSide: "Vendor GmbH", ourRole: "supplier", statements: ["All staff sign confidentiality letters"] };
  const run = (sectionRefs: string[]) => runComplianceCheck({ store, catalog, assessor, specialistModel: scriptedModel([
    () => toolStep([{ name: "set_scope", args: { regimeId: REGIME, rules: [{ citation: "Article 28(3)(a)", reason: "x" }] } }]),
    () => toolStep([{ name: "assess_batches", args: { batchKeys } }]), () => textStep("Done.")], []) as never },
    { actorId: "alice", sessionId, brief: brief({ facts, standard: { strictness: "strict" }, documents: [{ docId: "d1", sectionRefs }],
      verbatim: "only clause 1.1, strictly, from our side" }) });
  const result = await run(["1.1"]);
  const prompt = prompts[0]!;
  for (const expected of ["We act for: Vendor GmbH (role: supplier)", "- All staff sign confidentiality letters", "Strict reading",
    "only these parts of the document: 1.1", '"only clause 1.1, strictly, from our side"'])
    assert.ok(prompt.includes(expected), expected);
  assert.doesNotMatch(prompt.split("<document")[1]!, /personnel are bound/, "clause 1.2 is not part of the check");
  const entry = result.ledger[0]!;
  assert.equal(entry.perspective, "Vendor GmbH (supplier)");
  assert.ok(entry.assumptions.includes("All staff sign confidentiality letters (stated by the user)"));

  prompts.length = 0;
  const missing = await run(["7"]);
  assert.equal(prompts.length, 0, "no Assessor call for a section that is not there");
  assert.equal(missing.ledger[0]!.verdict, "needs_review");
  assert.match(missing.ledger[0]!.reasoning, /sections the user asked to check \(7\) were not found/);
});

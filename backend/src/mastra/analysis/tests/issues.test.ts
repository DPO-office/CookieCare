import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionContext } from "../context.js";
import { runIssueSpotter } from "../specialists/issues/run-issue-spotter.js";
import { InMemoryAnalysisStore } from "../storage.js";
import { createIssueTools } from "../tools/issue-tools.js";
import type { IssueRunState } from "../tools/issue-tools.js";
import { buildDocument } from "../utils/build-document.js";
import { buildFactsPacket } from "../utils/facts-packet.js";
import { scriptedModel, textStep, toolStep } from "./helpers.js";

/** The issue spotter (plan, after Step 3): risks outside the standard, kept only with quotes code has checked. */

const TEXT = `1. Fees
1.1 The Supplier may change the fees at any time by notice to the Customer.
2. Liability
2.1 The total liability of each party is limited to the fees paid in the prior twelve months.
3. Exclusions
3.1 The limit in clause 2 does not apply to any claim brought by the Supplier.
`;

async function setup(maxIssues = 8) {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  const doc = buildDocument({ id: "msa", sessionId, name: "MSA.pdf", order: 1, text: TEXT });
  await store.saveDocument(doc);
  const state: IssueRunState = { store, sessionId, runId: "run-review1", doc, side: "Customer", maxIssues, issues: [] };
  const record = (input: Record<string, unknown>) =>
    (createIssueTools(state).record_issue as unknown as { execute: (i: unknown, c: unknown) => Promise<any> }).execute(input, {});
  return { store, sessionId, doc, state, record };
}

const feeIssue = { title: "Supplier can change fees at will", kind: "one_sided", severity: "high",
  whyItMatters: "The Supplier can raise prices whenever it wants, so the Customer cannot budget.",
  quotes: [{ text: "The Supplier may change the fees at any time by notice to the Customer" }], suggestedFix: "Fix prices for the term." };

test("record_issue: an issue is kept only with words that are really in the document", async () => {
  const { record, state, store, sessionId } = await setup();
  const refused = await record({ ...feeIssue, quotes: [{ text: "The Supplier may double the fees every month" }] });
  assert.match(refused.error, /None of these words are in the document/);
  assert.equal(state.issues.length, 0);

  const kept = await record(feeIssue);
  assert.equal(kept.recorded, "Issue: Supplier can change fees at will");
  assert.equal(kept.severity, "Red (escalate)");
  const [entry] = await store.listLedger(sessionId);
  assert.equal(entry!.kind, "issue");
  assert.equal(entry!.ruleSource, "issue");
  assert.equal(entry!.runId, "run-review1", "recorded under the review run, so it reaches the answer");
  assert.equal(entry!.position, "unacceptable");
  assert.equal(entry!.perspective, "Customer");
  assert.match(entry!.elements[0]!.quotes[0]!.text, /change the fees at any time/);
});

test("record_issue: clauses that change each other need both clauses quoted; duplicates and the cap are refused", async () => {
  const { record, state } = await setup(2);
  const oneClause = await record({ title: "Cap does not protect the Customer", kind: "clause_interaction", severity: "high",
    whyItMatters: "The cap looks mutual but the exclusion removes it for claims against the Customer.",
    quotes: [{ text: "The limit in clause 2 does not apply to any claim brought by the Supplier" }] });
  assert.match(oneClause.error, /BOTH clauses/);
  const both = await record({ title: "Cap does not protect the Customer", kind: "clause_interaction", severity: "high",
    whyItMatters: "The cap looks mutual but the exclusion removes it for claims against the Customer.",
    quotes: [{ text: "The total liability of each party is limited to the fees paid in the prior twelve months" },
      { text: "The limit in clause 2 does not apply to any claim brought by the Supplier" }] });
  assert.ok(both.recorded);
  assert.match(state.issues[0]!.elements[0]!.description, /clauses that change each other \(2\.1; 3\.1\)/);
  const duplicate = await record({ ...feeIssue, title: "Cap does not protect the Customer" });
  assert.match(duplicate.error, /Already recorded/);
  await record(feeIssue);
  const over = await record({ ...feeIssue, title: "Another", quotes: [{ text: "The Supplier may change the fees at any time" }] });
  assert.match(over.error, /limit/);
});

test("issue spotter end to end: reads, records through the tool, stops cleanly; the answer labels issues as such", async () => {
  const { store, sessionId, doc } = await setup();
  const ctx = { actorId: "alice", sessionId, store, documents: [doc], cards: new Map(), links: { list: [], save: async () => {} },
    fetcher: async () => { throw new Error("no fetching"); } } as unknown as SessionContext;
  const seen: string[] = [];
  const model = scriptedModel([
    () => toolStep([{ name: "document_outline", args: { docId: "msa" } }]),
    () => toolStep([{ name: "record_issue", args: feeIssue }]),
    () => textStep("Recorded 1 issue."),
  ], seen);
  const result = await runIssueSpotter({ model: model as never }, { ctx, doc, runId: "run-review1", side: "Customer",
    standardTitle: "Services agreement", gradedTopics: ["Payment terms", "Liability cap"] });
  assert.equal(result.issues.length, 1);
  assert.equal(result.stopReason, "finished");
  assert.match(seen[0]!, /do NOT record issues about them[\s\S]*Payment terms[\s\S]*Liability cap/, "the graded topics are excluded");
  const ledger = await store.listLedger(sessionId);
  const packet = buildFactsPacket({ userMessage: "review it", history: [], appNotes: [], documents: [doc], analystNotes: "",
    verifiedQuotes: [], ledger, lawTexts: [], links: [] });
  assert.match(packet.text, /Issue: Supplier can change fees at will \| result: Red \(escalate\) \| source: issue found outside the standard/);
});

test("issue spotter: a failing model keeps what was recorded and says why it stopped", async () => {
  const { store, sessionId, doc } = await setup();
  const ctx = { actorId: "alice", sessionId, store, documents: [doc], cards: new Map(), links: { list: [], save: async () => {} },
    fetcher: async () => { throw new Error("no fetching"); } } as unknown as SessionContext;
  let calls = 0;
  const model = scriptedModel([
    () => toolStep([{ name: "record_issue", args: feeIssue }]),
    () => { calls++; throw new Error("model down"); },
  ], []);
  const result = await runIssueSpotter({ model: model as never }, { ctx, doc, runId: "run-review1", side: "Customer",
    standardTitle: "Services agreement", gradedTopics: [] });
  assert.equal(result.issues.length, 1, "the issue recorded before the failure is kept");
  assert.ok(calls >= 1);
  assert.match(result.stopReason, /error|finished|stopped/);
});

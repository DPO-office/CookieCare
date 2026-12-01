import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import type { SessionContext } from "../context.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { InMemoryAnalysisStore } from "../storage.js";
import { createDocumentTools, READ_LIMIT } from "../tools/document-tools.js";
import { createKnowledgeTools } from "../tools/kb-tools.js";
import { createSessionTools } from "../tools/session-tools.js";
import { buildDocument } from "../utils/build-document.js";
import { notCheckedEntry } from "../utils/ledger.js";
import { BriefSchema } from "../schemas/brief.js";

// An NDA, not a privacy document: the shared tools must work on any legal document.
const PAGE_ONE = `1. Definitions
1.1 "Confidential Information" means any information disclosed by one party to the other.
2. Obligations
2.1 The Recipient shall keep Confidential Information secret, notwithstanding any other clause.
2.2 The Recipient may disclose it at its Sole
Discretion to its advisers, subject to clause 3.1.
`;
const PAGE_TWO = `3. Term
3.1 This Agreement ends on 31 December 2030. Notwithstanding clause 2.1, the duties in clause 2 survive for five years.
4. Services
${Array.from({ length: 30 }, (_, i) => `4.${i + 1} The Supplier provides service line ${i + 1}. ${"It is delivered with care and skill. ".repeat(40)}`).join("\n")}
`;

async function session() {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  const nda = buildDocument({ id: "nda", sessionId, name: "nda.pdf", order: 1, text: PAGE_ONE + PAGE_TWO, pageBreaks: [0, PAGE_ONE.length] });
  await store.saveDocument(nda);
  const card: RuleCard = { id: "act-s5", regimeId: "act", regimeName: "Trade Secrets Act (test)", source: "law",
    citation: { label: "Section 5", path: ["section:5"] }, title: "Duty of secrecy", text: "A recipient of a trade secret shall keep it secret.",
    parentText: null, definitions: [{ term: "trade secret", text: "information that is secret and has commercial value" }],
    linked: [{ reason: "exception", citation: "Section 6", text: "Section 5 does not apply to disclosures required by a court." }],
    tags: { addressees: [], documentTypes: [], triggers: null, checkable: null }, relations: [], checklist: [], traps: [], positions: null,
    provenance: { publicationId: null, record: null, playbookQuote: null }, reviewStatus: "provision" };
  const catalog = new InMemoryRuleCatalog([{ id: "act", name: "Trade Secrets Act (test)", shortName: "TSA", jurisdiction: null,
    publicationId: null, ruleCount: 1, taggedRuleCount: 0, checklistRuleCount: 0 }], { act: [card] });
  const ctx: SessionContext = { actorId: "alice", sessionId, catalog, store, documents: [nda], cards: new Map(),
    fetcher: async () => { throw new Error("no network in tests"); }, links: { list: [], save: async () => {} } };
  const tools = { ...createDocumentTools(ctx), ...createKnowledgeTools(ctx), ...createSessionTools(ctx) };
  const run = (name: keyof typeof tools, input: Record<string, unknown>) => (tools[name] as any).execute(input, {}) as Promise<any>;
  return { ctx, store, sessionId, nda, run };
}

test("tools: one shared set, with no compliance state needed", async () => {
  const { run } = await session();
  const list = await run("documents_list", {});
  assert.deepEqual(list.documents.map((d: any) => [d.id, d.pages, d.reading]), [["nda", 2, "read in full"]]);
});

test("read_section: a long section comes in parts with a pointer to continue, never cut silently", async () => {
  const { run } = await session();
  const first = await run("read_section", { docId: "nda", section: "4" });
  assert.equal(first.truncated, true);
  assert.ok(first.text.length <= READ_LIMIT * 1.25, "the limit counts document text; block ids and section labels add a little");
  const second = await run("read_section", { docId: "nda", section: "4", fromBlock: first.nextBlock });
  assert.match(second.text, /service line 30\./);
  assert.ok(!second.truncated);
  assert.match((await run("read_section", { docId: "nda", section: "9" })).error, /not found/);
});

test("read_page: only the blocks on that page", async () => {
  const { run } = await session();
  const page = await run("read_page", { docId: "nda", page: 1 });
  assert.match(page.text, /Confidential Information" means/);
  assert.doesNotMatch(page.text, /ends on 31 December 2030/);
  assert.match((await run("read_page", { docId: "nda", page: 7 })).error, /2 pages/);
});

test("find_phrases: every place, any case, across line breaks; search_document honours quoted phrases", async () => {
  const { run } = await session();
  const found = await run("find_phrases", { docId: "nda", phrases: ["notwithstanding", "sole discretion"] });
  assert.deepEqual(found.counts, { notwithstanding: 2, "sole discretion": 1 });
  assert.ok(found.places.every((p: any) => p.blockId && p.section));
  const search = await run("search_document", { docId: "nda", query: '"five years" duties' });
  assert.equal(search.results.length, 1);
  assert.match(search.results[0].text, /survive for five years/);
});

test("read_definitions and follow_references expose what the reader already found", async () => {
  const { run } = await session();
  const defs = await run("read_definitions", { docId: "nda", terms: ["confidential"] });
  assert.equal(defs.definitions[0].term, "Confidential Information");
  const refs = await run("follow_references", { docId: "nda", section: "2" });
  assert.ok(refs.pointsTo.some((r: any) => r.mention === "clause 3.1" && r.section.startsWith("3.1")));
  assert.ok(refs.pointedFrom.some((r: any) => /clause 2/.test(r.mention) && r.from.startsWith("3.1")));
});

test("verify_quote: all of an answer's quotes in one call; real words come back with their place, invented ones are flagged", async () => {
  const { run } = await session();
  const out = await run("verify_quote", { quotes: [{ docId: "nda", text: "the duties in clause 2 survive for five years" },
    { docId: "nda", text: "the duties survive for ten years" }, { docId: "nope", text: "anything at all here" }] });
  const [ok, bad, unknown] = out.results;
  assert.equal(ok.found, true);
  assert.equal(ok.page, 2);
  assert.match(ok.section, /^3\.1/);
  assert.equal(bad.found, false);
  assert.match(unknown.note, /No document "nope"/);
  assert.match(out.warning, /2 quote\(s\) are not in the documents/);
});

test("create_hypothetical: a stored what-if copy with the new wording", async () => {
  const { run, store, sessionId, ctx } = await session();
  const made = await run("create_hypothetical", { docId: "nda", section: "3.1", replacementText: "3.1 This Agreement ends on 31 December 2040." });
  const copy = await store.getDocument(sessionId, made.docId);
  assert.match(copy!.text, /31 December 2040/);
  assert.equal(copy!.derivedFrom?.docId, "nda");
  assert.ok(ctx.documents.some(d => d.id === made.docId));
  assert.match((await run("create_hypothetical", { docId: "nda", section: "99", replacementText: "x" })).error, /not found/);
});

test("ledger_query: recorded findings, filtered, for follow-ups", async () => {
  const { run, store, sessionId } = await session();
  const brief = BriefSchema.parse({ task: "compliance", documents: [{ docId: "nda" }], verbatim: "check it" });
  const theRun = { id: "run-1", sessionId, brief, status: "complete" as const, facts: [], factConflicts: [], scope: [], notChecked: [],
    summary: null, usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0 }, createdAt: "", updatedAt: "" };
  await store.appendLedger({ ...notCheckedEntry(theRun, ["nda"], "act-s5", "act", "Section 5", "law", "reason"), verdict: "not_met" });
  await store.appendLedger(notCheckedEntry(theRun, ["nda"], "act-s6", "act", "Section 6", "law", "reason"));
  const gaps = await run("ledger_query", { verdict: "not_met" });
  assert.deepEqual(gaps.entries.map((e: any) => e.citation), ["Section 5"]);
  assert.equal((await run("ledger_query", { citation: "section 6" })).total, 1);
});

test("lookup_provision and find_rules: the law text with its definitions and exceptions; catalog search used when present", async () => {
  const { run, ctx } = await session();
  const p = await run("lookup_provision", { regimeId: "act", citation: "Section 5" });
  assert.equal(p.provisions[0].definitions[0].term, "trade secret");
  assert.match(p.provisions[0].readWith[0].text, /required by a court/);
  assert.match((await run("lookup_provision", { regimeId: "act", citation: "Section 99" })).error, /not found/);
  assert.equal((await run("find_rules", { regimeId: "act", query: "secret" })).rules.length, 1);
  let searched = "";
  ctx.catalog.search = async (_a, _r, q) => { searched = q; return []; };
  await run("find_rules", { regimeId: "act", query: "confidentiality duty" });
  assert.equal(searched, "confidentiality duty", "the KB's own search replaces the word-overlap stand-in");
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { builtInStandards, orderByGroup, parseStandard, selectStandard, standardDocument } from "../skills/review-standards/standards.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { buildFactsPacket } from "../utils/facts-packet.js";
import { isReviewStandard, POSITION_LABEL, verdictLabel } from "../utils/markers.js";
import { playbookToCards } from "../utils/playbook.js";
import { chooseStandard } from "../utils/review-standard.js";
import { scriptedModel, verifierAgrees } from "./helpers.js";

/** Step 3 (plan): built-in review standards are Markdown files; each is read as a playbook and graded per position. */

const services = () => builtInStandards().find(s => s.id === "services")!;

test("standards: every file in skills/review-standards loads, and each is drafted, one-sided and not yet lawyer-reviewed", () => {
  const all = builtInStandards();
  assert.deepEqual(all.map(s => s.id).sort(), ["confidentiality", "data-handling", "employment", "services", "subscription", "supply"]);
  for (const s of all) {
    assert.ok(s.positions.length >= 6, `${s.id} has ${s.positions.length} positions`);
    assert.ok(s.writtenFor.side && s.writtenFor.roles.length, `${s.id} says whose side it is written for`);
    assert.equal(s.reviewedByLawyer, false);
  }
});

test("standards: every position of every file passes the quote check when read as a playbook", () => {
  for (const s of builtInStandards()) {
    const doc = standardDocument("s", 1, `standard-${s.id}`, s.title, s.appliesTo, s.positions, s.writtenFor);
    const { cards, rejected, regime } = playbookToCards(doc, doc.playbook!);
    assert.equal(rejected.length, 0, `${s.id}: not found in its own text: ${rejected.map(r => r.topic).join(", ")}`);
    assert.equal(cards.length, s.positions.length);
    assert.ok(isReviewStandard(regime.id), `${regime.id} is recognised as a review standard`);
  }
});

test("standards: a file that breaks the format names the file and the field", () => {
  const good = "---\nid: x\ntitle: X\napplies_to: lease\nwritten_for: the tenant\nwritten_for_roles: tenant\nreviewed_by_lawyer: false\n---\n\n" +
    "## Rent\n- Group: money\n- Preferred: Rent is a fixed amount paid on a stated date.\n- Fallback: none\n- Unacceptable: none\n- Must cover: amount; date\n";
  const s = parseStandard(good, "x.md");
  assert.deepEqual(s.positions[0], { topic: "Rent", group: "money", preferred: "Rent is a fixed amount paid on a stated date.",
    fallback: null, unacceptable: null, checklist: ["amount", "date"] });
  assert.throws(() => parseStandard(good.replace("id: x", "id: Bad Id"), "bad.md"), /bad\.md: id/);
  assert.throws(() => parseStandard(good.replace("written_for_roles: tenant\n", ""), "roles.md"), /roles\.md: writtenFor\.roles/);
  assert.throws(() => parseStandard(good.replace("- Preferred: Rent is a fixed amount paid on a stated date.", "- Preferred: Fixed."), "short.md"), /short\.md: positions\.0\.preferred/);
  assert.throws(() => parseStandard("## Rent\n", "nofront.md"), /nofront\.md: missing the --- frontmatter/);
  assert.equal(parseStandard(good.replace(/\n/g, "\r\n"), "crlf.md").positions.length, 1, "Windows line endings are fine");
});

test("standards: a document type picks the standard whose words fit it best, or none", () => {
  assert.equal(selectStandard("Master Services Agreement")?.id, "services");
  assert.equal(selectStandard("other: master service agreement")?.id, "services", "the live Broadcore MSA profile");
  assert.equal(selectStandard("Non-disclosure agreement")?.id, "confidentiality");
  assert.equal(selectStandard("Data processing agreement")?.id, "data-handling");
  assert.equal(selectStandard("Employment contract")?.id, "employment");
  assert.equal(selectStandard("Lease of premises"), null, "no standard fits: a checklist is generated instead");
  assert.equal(selectStandard(null), null);
});

test("standards: positions of one group stay together, in their first-seen order", () => {
  const ordered = orderByGroup([{ topic: "a", group: "risk" }, { topic: "b", group: "money" }, { topic: "c", group: "risk" }, { topic: "d", group: "money" }]);
  assert.deepEqual(ordered.map(p => p.topic), ["a", "c", "b", "d"]);
});

test("labels: the four outcomes read as green, yellow, red and missing; law results are unchanged", () => {
  assert.deepEqual(POSITION_LABEL, { preferred: "Green (acceptable)", fallback: "Yellow (negotiate)", unacceptable: "Red (escalate)", not_covered: "Missing (not covered)" });
  assert.equal(verdictLabel({ id: "F1", citation: "x", verdict: "not_met", source: "playbook", disputed: false, position: "unacceptable" }), "Red (escalate)");
  assert.equal(verdictLabel({ id: "F1", citation: "x", verdict: "not_met", source: "law", disputed: false }), "Gap");
  assert.ok(isReviewStandard("playbook:standard-services") && isReviewStandard("playbook:standardgen-msa-customer") && !isReviewStandard("playbook:pb"));
});

// ---------- choosing a standard ----------

const msaDoc = (sessionId = "s") => {
  const d = buildDocument({ id: "msa", sessionId, name: "MSA.pdf", order: 1, text: "1. Payment\n1.1 Invoices are paid within 60 days of receipt.\n2. Liability\n2.1 Neither party is liable for indirect loss.\n" });
  d.profile = { documentType: "other: master service agreement", title: null, summary: "Services.", parties: [], governingLaw: null,
    regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false } as never;
  return d;
};
const generator = (counter: { calls: number }, topic = "Payment"): ModelCall => async () => {
  counter.calls++;
  return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ title: "x", appliesTo: [], positions: [
    { topic, group: "money", preferred: "Payment happens promptly within a short stated period.", fallback: null, unacceptable: null, checklist: [] }] }) };
};

test("choose: a built-in standard is used only for the side it is written for; the other side gets its own checklist", async () => {
  const doc = msaDoc();
  const counter = { calls: 0 };
  const call = generator(counter);
  const customer = await chooseStandard({ call, sessionId: "s", doc, order: 2, existing: [doc], side: "Customer", who: "Customer" });
  assert.ok(!("error" in customer) && customer.source === "built-in" && !customer.sideAssumed);
  const unknown = await chooseStandard({ call, sessionId: "s", doc, order: 2, existing: [doc], side: null, who: "" });
  assert.ok(!("error" in unknown) && unknown.source === "built-in" && unknown.sideAssumed, "no side known: built-in used, side assumed and said");
  const vendor = await chooseStandard({ call, sessionId: "s", doc, order: 2, existing: [doc], side: "Broadcore", who: "Broadcore service provider" });
  assert.ok(!("error" in vendor) && vendor.source === "generated", "a vendor is not graded against what a customer wants");
  if (!("error" in vendor)) assert.match(vendor.note ?? "", /written for the customer/);
  assert.equal(counter.calls, 1);
});

test("choose: a generated checklist is written once per document AND side, then reused", async () => {
  const doc = msaDoc();
  doc.profile = { ...doc.profile!, documentType: "lease of premises" };
  const counter = { calls: 0 };
  const call = generator(counter, "Rent");
  const tenant = await chooseStandard({ call, sessionId: "s", doc, order: 2, existing: [doc], side: "Tenant" });
  if ("error" in tenant) throw new Error(tenant.error);
  assert.equal(tenant.source, "generated");
  assert.match(tenant.title, /not reviewed by a lawyer/);
  const { rejected } = playbookToCards(tenant.document, tenant.document.playbook!);
  assert.equal(rejected.length, 0, "generated positions are quoted from their own rendered text");
  const landlord = await chooseStandard({ call, sessionId: "s", doc, order: 3, existing: [doc, tenant.document], side: "Landlord" });
  if ("error" in landlord) throw new Error(landlord.error);
  assert.notEqual(tenant.document.id, landlord.document.id);
  assert.equal(counter.calls, 2);
  await chooseStandard({ call, sessionId: "s", doc, order: 4, existing: [doc, tenant.document, landlord.document], side: "Tenant" });
  assert.equal(counter.calls, 2, "the tenant's checklist is reused");
});

test("choose: an unknown standard id is refused and the choices are named", async () => {
  const doc = msaDoc();
  const result = await chooseStandard({ call: async () => { throw new Error("must not be called"); }, sessionId: "s", doc, order: 2,
    existing: [doc], standardId: "nope", side: null });
  assert.ok("error" in result);
  if ("error" in result) assert.match(result.error, /confidentiality, data-handling/);
});

// ---------- end to end ----------

test("review end to end: a standard-only run is assessed by code even when the agent stops at once, and is labelled as a standard", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  const doc = msaDoc(sessionId);
  await store.saveDocument(doc);
  const chosen = await chooseStandard({ call: async () => { throw new Error("no model call for a built-in standard"); }, sessionId, doc,
    order: 2, existing: [doc], side: "Customer", who: "Customer" });
  if ("error" in chosen) throw new Error(chosen.error);
  await store.saveDocument(chosen.document);
  const block = doc.blocks.find(b => doc.text.slice(b.start, b.end).includes("60 days"))!.id;
  const prompts: string[] = [];
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    prompts.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id => ({ elementId: id, status: "partial",
      reasoning: "Payment within 60 days, longer than preferred.", position: "fallback",
      quotes: [{ blockId: block, text: "Invoices are paid within 60 days of receipt" }] })) }) };
  };
  // The specialist only ever says "Done.": without the runner fix the run stayed "scoping" and nothing was assessed.
  const result = await runComplianceCheck({ store, catalog: new InMemoryRuleCatalog([], {}), assessor, maxNudges: 0,
    specialistModel: scriptedModel([], []) as never },
  { actorId: "alice", sessionId, brief: { documents: [{ docId: "msa" }, { docId: chosen.document.id, role: "playbook" }],
    playbookDocId: chosen.document.id, regimes: [], confirmScope: false, facts: { ourSide: "Customer", statements: [] }, verbatim: "review it" } });
  assert.equal(result.run.status, "complete");
  assert.equal(result.ledger.length, services().positions.length, "every position graded");
  assert.ok(result.ledger.every(e => e.ruleSource === "playbook" && isReviewStandard(e.regimeId) && e.position === "fallback"));
  assert.match(prompts[0]!, /review standard: Services agreement/);
  assert.doesNotMatch(prompts[0]!, /company playbook/, "the checker is not told a standard is the user's own playbook");
  const packet = buildFactsPacket({ userMessage: "review it", history: [], appNotes: [], documents: [doc, chosen.document],
    analystNotes: "", verifiedQuotes: [], ledger: result.ledger, lawTexts: [], links: [] });
  assert.match(packet.text, /result: Yellow \(negotiate\)/);
  assert.match(packet.text, /source: review standard/);
});

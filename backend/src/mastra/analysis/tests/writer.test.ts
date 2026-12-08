import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { runWriter } from "../lead/run-writer.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import { writerPrompt } from "../prompts/writer.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import { PRESENTATION_SKILLS } from "../skills/presentation/index.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { buildFactsPacket } from "../utils/facts-packet.js";
import type { PacketInput } from "../utils/facts-packet.js";
import { emptyFacts, expandMarkers, MarkerStream } from "../utils/markers.js";
import { namesCitation, presentationProblems, validateAnswer } from "../utils/validate-answer.js";

test("a citation is named in any language by its numbered part, but not inside a longer one", () => {
  assert.ok(namesCitation("अनुच्छेद 28(3)(a) का पालन आंशिक है", "Article 28(3)(a)"));
  assert.ok(namesCitation("See Article 28(3)(g).", "Article 28(3)(g) (unverified)"));
  assert.ok(!namesCitation("Only 28(3)(a) is partial.", "Article 28(3)"), "28(3) is not named by 28(3)(a)");
  assert.ok(!namesCitation("Rule 17 applies.", "Rule 7"));
});
import { scriptedModel, textStep, toolStep } from "./helpers.js";

const TEXT = `1. Term
1.1 Either party may terminate this agreement on 90 days' written notice.
2. Liability
2.1 Each party's total liability is capped at the fees paid in the 12 months before the claim.
`;
const doc = buildDocument({ id: "doc_7f3a9c21-aaaa", sessionId: "s1", name: "agreement.pdf", order: 1, text: TEXT, pageBreaks: [0] });
const at = (words: string) => { const start = doc.text.indexOf(words); return { docId: doc.id, start, end: start + words.length, text: words }; };

function entry(over: Partial<LedgerEntry>): LedgerEntry {
  return { id: "e-1a2b3c4d", sessionId: "s1", runId: "run-9f8e7d6c", kind: "requirement_check", documentIds: [doc.id], perspective: null,
    regimeId: "r", ruleId: "r:1", citationLabel: "Rule 1", ruleSource: "law", verdict: "met", position: null, elements: [],
    reasoning: "Stated.", suggestedFix: null, assumptions: [], conflicts: [], externalDependencies: [], hypothetical: false,
    verification: { quotes: "pass", independent: "skipped", note: null, attempts: 1 }, status: "verified", supersedes: null,
    createdAt: new Date().toISOString(), ...over };
}

const packetInput = (over: Partial<PacketInput> = {}): PacketInput => ({ userMessage: "Is the liability capped?", history: [], appNotes: [],
  documents: [doc], analystNotes: "Yes, capped at 12 months of fees.", verifiedQuotes: [], ledger: [], lawTexts: [], links: [], ...over });

test("markers: every form fills in the exact fact; unknown ones are removed and reported", () => {
  const { facts } = buildFactsPacket(packetInput({
    verifiedQuotes: [{ docId: doc.id, text: "capped at the fees paid in the 12 months before the claim", page: 1, section: "2.1" }],
    ledger: [entry({ citationLabel: "Rule 7", verdict: "partial", ruleSource: "unverified_law" }), entry({ id: "e-2", citationLabel: "Rule 8", status: "disputed", verdict: "not_met" })],
    lawTexts: [{ citation: "Rule 7", text: "A party must cap liability." }] }));
  const { text, unknown } = expandMarkers("Cap: {{Q1}}. Words {{Q1|text}} at {{Q1|where}}. {{F1}} / {{F2|verdict}} / {{F2|cite}} / {{F2|source}}. " +
    "Law {{L1|text}} ({{L1|cite}}). Bad {{Q9}} {{F1|colour}} {{Q 3}}", facts);
  assert.match(text, /Cap: “capped at the fees paid in the 12 months before the claim” \(2\.1, p\. 1\)/);
  assert.match(text, /at \(2\.1, p\. 1\)\./);
  // Gaps come first in the packet: Rule 8 (not met) is F1, the unverified partial is F2.
  assert.match(text, /Rule 8: Gap \(second check disagreed; requires review\)/);
  assert.match(text, /Partial \(unverified\) \/ Rule 7 \/ unverified: law not in the knowledge base/);
  assert.match(text, /Law “A party must cap liability\.” \(Rule 7\)/);
  assert.deepEqual(unknown, ["{{Q9}}", "{{F1|colour}}", "{{Q 3}}"]);
  assert.doesNotMatch(text, /\{\{Q9\}\}/);
});

test("markers: places read as references, table cells stay whole, and a missing element is not a 'not met'", () => {
  const facts = emptyFacts();
  facts.quotes.set("Q1", { id: "Q1", docName: "a", where: "2.5, p. 4", text: "delete all data | copies" });
  facts.findings.set("F1", { id: "F1", citation: "Rule 3", verdict: "partial", source: "law", disputed: false });
  facts.laws.set("L1", { id: "L1", citation: "Rule 3", text: "at the choice of the controller" });
  assert.equal(expandMarkers("It must delete {{Q1|where}}; see ({{Q1|where}}).", facts).text, "It must delete (2.5, p. 4); see (2.5, p. 4).");
  // Two places inside one bracket the writer opened are not bracketed again, and the same place twice reads once.
  facts.quotes.set("Q2", { id: "Q2", docName: "a", where: "2.5, p. 4", text: "within 90 days" });
  facts.quotes.set("Q3", { id: "Q3", docName: "a", where: "9.2, p. 7", text: "not a competitor" });
  assert.equal(expandMarkers("“a” and “b” ({{Q1|where}}, {{Q2|where}}).", facts).text, "“a” and “b” (2.5, p. 4).");
  assert.equal(expandMarkers("“a” ({{Q1|where}}; {{Q3|where}}).", facts).text, "“a” (2.5, p. 4; 9.2, p. 7).");
  assert.equal(expandMarkers("“a” {{Q1|where}} and later {{Q3|where}}.", facts).text, "“a” (2.5, p. 4) and later (9.2, p. 7).");
  assert.equal(expandMarkers("“at the choice” {{L1|cite}} and {{L1|cite}} says so", facts).text, "“at the choice” (Rule 3) and Rule 3 says so");
  assert.equal(expandMarkers("| {{F1\\|cite}} | {{F1\\|verdict}} | {{Q1|text}} |", facts).text, "| Rule 3 | Partial | “delete all data \\| copies” |");
  assert.deepEqual(expandMarkers("| {{F1\\|verdict}} |", facts).unknown, []);
  const ledger = [{ citationLabel: "Article 28(3)(a)", verdict: "partial", runId: "r", ruleSource: "law" } as LedgerEntry];
  const problems = validateAnswer("Also absent is the duty Article 28(3)(a) imposes to inform you first.",
    { documents: [], lawTexts: [], userTexts: [], ledger, runsThisTurn: [] });
  assert.deepEqual(problems, []);
});

test("markers: the stream fills facts in as soon as a marker is complete, however the pieces are split", () => {
  const facts = emptyFacts();
  facts.quotes.set("Q1", { id: "Q1", docName: "a", where: "1.1", text: "on 90 days' written notice" });
  const whole = "Ending it needs {{Q1|text}} ({{Q1|where}}); see {{Q1}} and {{Q1|where}}.\n| a | {{Q1\\|text}} |";
  for (const size of [1, 2, 3, 7]) {
    const s = new MarkerStream(facts);
    let out = "";
    for (let i = 0; i < whole.length; i += size) out += s.push(whole.slice(i, i + size));
    out += s.flush();
    assert.equal(out, expandMarkers(whole, facts).text, `pieces of ${size}`);
  }
});

test("facts packet: data, not a report; quotes deduplicated and located; no system ids; limits listed", () => {
  const ledger = [entry({ verdict: "met", citationLabel: "Rule 2", elements: [{ elementId: "a", description: "Cap stated", status: "met",
      quotes: [at("capped at the fees paid in the 12 months before the claim")], note: null }] }),
    entry({ id: "e-2", verdict: "not_met", citationLabel: "Rule 3", reasoning: "Clause 2 (b4) and [b5, b6] say nothing\non this.",
      suggestedFix: "Add a notice period for breaches." })];
  const packet = buildFactsPacket(packetInput({ ledger,
    verifiedQuotes: [{ docId: doc.id, text: "capped at the fees paid in the 12 months before the claim", page: 1, section: "2.1" }],
    links: [{ url: "https://example.com/terms", linkedFrom: doc.id, status: "failed", docId: null, reason: "timeout", fetchedAt: "", sha256: null }] }));
  assert.equal(packet.facts.quotes.size, 1, "the same words verified and recorded are one quote");
  assert.ok(packet.text.indexOf("F1: Rule 3") < packet.text.indexOf("F2: Rule 2"), "most serious first");
  assert.match(packet.text, /Cap stated: present \[Q1\]/);
  assert.match(packet.text, /suggested fix: Add a notice period/);
  assert.match(packet.text, /A linked page could not be read \(https:\/\/example\.com\/terms\): timeout/);
  assert.match(packet.text, /"""\nIs the liability capped\?\n"""/);
  for (const id of [doc.id, "e-1a2b3c4d", "run-9f8e7d6c", "r:1", "b4", "b5"]) assert.ok(!packet.text.includes(id), `no ${id} in the packet`);
  assert.match(packet.text, /why: Clause 2 and say nothing/);
  assert.equal(packet.facts.quotes.get("Q1")!.where, "2.1, p. 1", "the clause number, not the clause's first line");
  const long = buildFactsPacket(packetInput({ verifiedQuotes: [{ docId: doc.id, text: "Either party may terminate this\nagreement", page: 1, section: null }] }));
  assert.equal(long.facts.quotes.get("Q1")!.text, "Either party may terminate this agreement", "layout line breaks are not wording");
});

test("truth check: system ids and unknown references are flagged; legal references and links are not", () => {
  const leaked = presentationProblems("See [b12] in run-9f8e7d6c, pasted-2, doc_7f3a9c21-aaaa and gdpr-test-fixture:28/3/a.", []);
  assert.equal(leaked.length, 1);
  for (const id of ["[b12]", "run-9f8e7d6c", "pasted-2", "doc_7f3a9c21-aaaa", "gdpr-test-fixture:28/3/a"]) assert.ok(leaked[0]!.detail.includes(id), id);
  assert.deepEqual(presentationProblems("Article 28(3)(b), Clause 9.2, section 4-a, p. 3 and https://x-y.example.com:443/a/b are fine. " +
    "A cost-benefit view, e-mail, 2026-11-30.", []), []);
  assert.equal(presentationProblems("ok", ["{{Q9}}"])[0]!.kind, "marker");
  const facts = presentationProblems("(F11 covers the prohibition), see Q2 for the quote and see L3 for the source.", []);
  assert.equal(facts[0]!.kind, "internal_id");
  for (const id of ["F11", "Q2", "L3"]) assert.ok(facts[0]!.detail.includes(id), id);
  assert.deepEqual(presentationProblems("Schedule F11 covers Q1 revenue. See clause L3.", []), []);
});

test("writer: loads a skill, writes freely, facts are filled in, the live text matches the final text", async () => {
  const seen: string[] = [];
  const model = scriptedModel([
    () => toolStep([{ name: "load_skill", args: { id: "direct-answer" } }]),
    () => textStep("**Yes.** Liability is capped at {{Q1|text}} ({{Q1|where}})."),
  ], seen);
  const packet = buildFactsPacket(packetInput({ verifiedQuotes: [{ docId: doc.id, text: "capped at the fees paid in the 12 months before the claim", page: 1, section: "2.1" }] }));
  let live = "";
  const result = await runWriter({ model: model as never, skills: PRESENTATION_SKILLS, onToken: d => { live += d; } }, packet, async () => []);
  assert.equal(result.text, "**Yes.** Liability is capped at “capped at the fees paid in the 12 months before the claim” (2.1, p. 1).");
  assert.deepEqual(result.skills, ["direct-answer"]);
  assert.equal(result.revisions, 0);
  assert.equal(live, result.text);
  assert.ok(seen[0]!.includes("Is the liability capped?") && seen[0]!.includes("direct-answer:"), "the writer sees the request and the skill index");
  assert.ok(seen[1]!.includes("The reader asked one thing"), "the loaded skill reaches the writer");
});

test("writer: what the check finds goes back once; what is still wrong is returned to disclose", async () => {
  const packet = buildFactsPacket(packetInput({ verifiedQuotes: [{ docId: doc.id, text: "on 90 days' written notice", page: 1, section: "1.1" }] }));
  const fixed = await runWriter({ model: scriptedModel([() => textStep("Notice: {{Q2}}."), () => textStep("Notice: {{Q1}}.")], []) as never,
    skills: PRESENTATION_SKILLS }, packet, async () => []);
  assert.equal(fixed.revisions, 1);
  assert.deepEqual(fixed.problems, []);
  assert.equal(fixed.text, "Notice: “on 90 days' written notice” (1.1, p. 1).");

  // A revision that comes back empty never replaces a draft that had content.
  const kept = await runWriter({ model: scriptedModel([() => textStep("Notice: {{Q2}}."), () => textStep("")], []) as never,
    skills: PRESENTATION_SKILLS }, packet, async () => []);
  assert.equal(kept.text, "Notice: .");
  assert.equal(kept.sentBack[0]![0]!.kind, "marker");

  const stuck = await runWriter({ model: scriptedModel([() => textStep("It is compliant."), () => textStep("It is compliant.")], []) as never,
    skills: PRESENTATION_SKILLS }, packet, async t => /compliant/.test(t) ? [{ kind: "unrecorded_conclusion" as const, detail: "no check recorded" }] : []);
  assert.equal(stuck.revisions, 1);
  assert.equal(stuck.problems[0]!.kind, "unrecorded_conclusion");

  const fixedReference = await runWriter({ model: scriptedModel([
    () => textStep("Notice is in writing (F11 covers the obligation)."),
    () => textStep("The agreement requires written notice in clause 1.1."),
  ], []) as never, skills: PRESENTATION_SKILLS }, packet, async () => []);
  assert.equal(fixedReference.sentBack[0]![0]!.kind, "internal_id");
  assert.doesNotMatch(fixedReference.text, /F11/);
});

test("lead → writer: verified quotes reach the writer, the user reads the writer's answer, a failed writer falls back", async () => {
  const profiler: ModelCall = async ({ system }) => {
    assert.equal(system, PROFILER_PROMPT);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ documentType: "agreement", title: null, summary: "An agreement.",
      parties: [], governingLaw: null, regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false }) };
  };
  const setup = async () => {
    const store = new InMemoryAnalysisStore();
    const sessionId = await store.createSession("alice");
    await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "agreement.pdf", order: 1, text: TEXT, pageBreaks: [0] }));
    return { store, sessionId, catalog: new InMemoryRuleCatalog([], {}) };
  };
  const lead = () => scriptedModel([
    () => toolStep([{ name: "verify_quote", args: { quotes: [{ docId: "d1", text: "on 90 days' written notice" }] } }]),
    () => textStep("Either party can end it on 90 days' written notice (clause 1.1). Answer briefly."),
  ], []);

  const a = await setup();
  const writerSeen: string[] = [];
  const result = await runLeadAgent({ store: a.store, catalog: a.catalog, assessor: profiler, leadModel: lead() as never,
    specialistModel: scriptedModel([], []) as never,
    writerModel: scriptedModel([() => textStep("Either party may end it with {{Q1}}.")], writerSeen) as never },
  { actorId: "alice", sessionId: a.sessionId, message: "How can this agreement be ended?" });
  assert.match(result.text, /^Either party may end it with “on 90 days' written notice” \(1\.1[^)]*p\. 1\)\.$/);
  assert.deepEqual(result.check.problems, []);
  assert.equal(result.writer?.failed, false);
  assert.ok(writerSeen[0]!.includes("Q1 (") && writerSeen[0]!.includes("Analyst notes"), "the verified quote and the analyst's notes reach the writer");
  const stored = await a.store.listMessages(a.sessionId, 5);
  assert.equal(stored.at(-1)!.text, result.text);

  const b = await setup();
  const broken = scriptedModel([], []);
  (broken as unknown as { doGenerate: unknown }).doGenerate = async () => { throw new Error("writer down"); };
  (broken as unknown as { doStream: unknown }).doStream = async () => { throw new Error("writer down"); };
  const fallback = await runLeadAgent({ store: b.store, catalog: b.catalog, assessor: profiler, leadModel: lead() as never,
    specialistModel: scriptedModel([], []) as never, writerModel: broken as never },
  { actorId: "alice", sessionId: b.sessionId, message: "How can this agreement be ended?" });
  assert.equal(fallback.writer?.failed, true);
  assert.match(fallback.text, /^Either party can end it on 90 days' written notice/);

  const c = await setup();
  const wrongFormat = await runLeadAgent({ store: c.store, catalog: c.catalog, assessor: profiler, leadModel: lead() as never,
    specialistModel: scriptedModel([], []) as never,
    writerModel: scriptedModel([() => textStep("Either party can end it."), () => textStep("Either party may terminate.")], []) as never },
  { actorId: "alice", sessionId: c.sessionId, message: "Explain the termination right in 5 bullet points." });
  assert.equal(wrongFormat.writer?.revisions, 1);
  assert.match(wrongFormat.text, /did not meet the requested format/);
  assert.doesNotMatch(wrongFormat.text, /could not be confirmed/);
});

test("writer prompt and skills: judgement, not templates", () => {
  const prompt = writerPrompt(PRESENTATION_SKILLS);
  assert.match(prompt, /If the user said how they want it/);
  for (const s of PRESENTATION_SKILLS) {
    assert.ok(prompt.includes(`- ${s.id}:`), `${s.id} listed`);
    assert.match(s.body, /Shape follows content/, `${s.id} explains how content decides the shape`);
    assert.doesNotMatch(s.body, /\b(at most|no more than|maximum of)\s+\d+\s+words?\b|^#{1,3} /m, `${s.id} has no word caps or section skeleton`);
  }
  assert.equal(new Set(PRESENTATION_SKILLS.map(s => s.id)).size, PRESENTATION_SKILLS.length);
});

test("markers: legal status labels and duplicate-verdict suppression stay identical across streams", () => {
  const facts = emptyFacts();
  facts.findings.set("F1", { id: "F1", citation: "Rule 1", verdict: "met", source: "law", disputed: false });
  facts.findings.set("F2", { id: "F2", citation: "Rule 2", verdict: "met", source: "law", disputed: false });
  facts.findings.set("F3", { id: "F3", citation: "Rule 3", verdict: "partial", source: "law", disputed: false });
  facts.findings.set("F4", { id: "F4", citation: "Rule 4", verdict: "not_met", source: "law", disputed: false });
  facts.findings.set("F5", { id: "F5", citation: "Rule 5", verdict: "needs_review", source: "law", disputed: false });
  facts.findings.set("F6", { id: "F6", citation: "Rule 6", verdict: "not_applicable", source: "law", disputed: false });

  assert.equal(
    expandMarkers("{{F1|verdict}} / {{F3|verdict}} / {{F4|verdict}} / {{F5|verdict}} / {{F6|verdict}}", facts).text,
    "Present / Partial / Gap / Requires review / Not applicable",
  );
  assert.equal(expandMarkers("| Present {{F1\\|verdict}} |", facts).text, "| Present |");
  assert.equal(expandMarkers("| **Present** {{F1\\|verdict}} |", facts).text, "| **Present** |");
  assert.equal(expandMarkers("| ✅ Present {{F1\\|verdict}} |", facts).text, "| ✅ Present |");
  assert.equal(expandMarkers("{{F1|verdict}} {{F2|verdict}}", facts).text, "Present");
  assert.equal(expandMarkers("Not Present {{F1|verdict}}", facts).text, "Not Present Present");
  assert.equal(expandMarkers("This is present. {{F1|verdict}}", facts).text, "This is present. Present");

  const streamedSample = [
    "| Rule 1 | Present {{F1\\|verdict}} |",
    "| Rule 2 | {{F1\\|verdict}} {{F2\\|verdict}} |",
    "| Rule 3 | **Partial** {{F3\\|verdict}} |",
  ].join("\n");
  for (const size of [1, 2, 3, 7]) {
    const s = new MarkerStream(facts);
    let out = "";
    for (let i = 0; i < streamedSample.length; i += size) out += s.push(streamedSample.slice(i, i + size));
    out += s.flush();
    assert.equal(out, expandMarkers(streamedSample, facts).text, `stream parity at chunk size ${size}`);
  }
});

test("knowledge-base labels are recognised as people write them (G3: 'Article 28, 10.' vs 'Article 28(10)')", async () => {
  const { canonicalCitation } = await import("../utils/validate-answer.js");
  assert.equal(canonicalCitation("Article 28, 3.(g)"), "Article 28(3)(g)");
  assert.equal(canonicalCitation("Article 28, 10."), "Article 28(10)");
  assert.equal(canonicalCitation("Section 1798.100(d)"), "Section 1798.100(d)");
  assert.ok(namesCitation("The one failure is Article 28(10).", "Article 28, 10."));
  const ledger = [{ citationLabel: "Article 28, 3.(g)", verdict: "partial", runId: "r", ruleSource: "law" } as LedgerEntry];
  const said = validateAnswer("Article 28(3)(g) is met.", { documents: [], lawTexts: [], userTexts: [], ledger, runsThisTurn: ["r"] });
  assert.equal(said[0]?.kind, "verdict", "a contradicted verdict is still caught in the usual spelling");
});

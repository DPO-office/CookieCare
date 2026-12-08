import assert from "node:assert/strict";
import { test } from "node:test";
import { analysisSessionSnapshot, analysisSourcePassage, runAnalysisTurn } from "../app/analysis-turn.js";
import type { AnalysisTurnServices, StoredFile } from "../app/analysis-turn.js";
import { InMemoryRuleCatalog } from "../catalog.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import type { TraceStep } from "../schemas/trace.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { scriptedModel, textStep, toolStep } from "./helpers.js";

const FILES: Record<string, { owner: string; file: StoredFile }> = {
  doc_a: { owner: "alice", file: { title: "agreement.pdf", mimeType: "application/pdf", buffer: Buffer.from("pdf"), text: null } },
  doc_p: { owner: "alice", file: { title: "playbook.docx", mimeType: null, buffer: null, text: "1. Liability\n1.1 Cap at 12 months of fees.\n" } },
  doc_b: { owner: "bob", file: { title: "secret.pdf", mimeType: null, buffer: null, text: "Bob's text." } },
};

const profiler: ModelCall = async ({ system }) => {
  assert.equal(system, PROFILER_PROMPT);
  return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ documentType: "agreement", title: null, summary: "An agreement.",
    parties: [], governingLaw: null, regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false }) };
};

function services(lead: (() => ReturnType<typeof textStep>)[], seen: string[] = []) {
  const store = new InMemoryAnalysisStore();
  const extracted: string[] = [];
  const s: AnalysisTurnServices = {
    store, catalog: new InMemoryRuleCatalog([], {}), assessor: profiler,
    leadModel: scriptedModel(lead, seen) as never, specialistModel: scriptedModel([], []) as never,
    loadFile: async (userId, id) => FILES[id]?.owner === userId ? FILES[id]!.file : null,
    extract: async (_buffer, mime) => { extracted.push(mime); return { text: "1. Term\n1.1 Either party may terminate on 90 days' notice.\n",
      pageBreaks: [0] }; },
  };
  return { s, store, extracted };
}

test("a screen request becomes a lead-agent turn: uploads loaded once, roles passed as notes, result in the screen's shape", async () => {
  const seen: string[] = [];
  const { s, store, extracted } = services([
    () => toolStep([{ name: "documents_list", args: {} }]),
    () => textStep("Clause 1.1 lets either party end it on 90 days' notice."),
    () => textStep("Nothing else to add."),
  ], seen);
  const progress: string[] = [];
  const first = await runAnalysisTurn(s, "alice", { instruction: "What is the notice period?", documentIds: ["doc_a", "doc_p"],
    documentRoles: { doc_a: "target", doc_p: "reference" } }, { progress: (_p, m) => { progress.push(m); } });

  assert.equal(first.status, "completed");
  assert.equal(first.engine, "mastra");
  assert.match(first.renderedOutput, /90 days/);
  assert.deepEqual(first.findings, []);
  assert.deepEqual(extracted, ["application/pdf"], "the stored file is extracted; saved text is used as is");
  const docs = await store.listDocuments(first.sessionId);
  assert.deepEqual(docs.map(d => d.id), ["doc_a", "doc_p"]);
  assert.ok(progress.includes("Looking at the documents…"));
  assert.ok(seen.some(p => p.includes("doc_p (playbook.docx) was marked by the user as a reference document")));

  // A follow-up in the same session does not load or profile the documents again.
  const again = await runAnalysisTurn(s, "alice", { instruction: "Thanks", documentIds: ["doc_a", "doc_p"], sessionId: first.sessionId });
  assert.equal(again.sessionId, first.sessionId);
  assert.equal(extracted.length, 1);
  assert.equal((await store.listDocuments(first.sessionId)).length, 2);

  const snapshot = await analysisSessionSnapshot(store, "alice", first.sessionId);
  assert.deepEqual(snapshot?.conversation.turns.map(t => t.role), ["user", "model", "user", "model"]);
  assert.equal(await analysisSessionSnapshot(store, "bob", first.sessionId), null, "another user cannot restore it");
});

test("another user's file or session is never used", async () => {
  const { s } = services([() => textStep("ok")]);
  await assert.rejects(runAnalysisTurn(s, "alice", { instruction: "Read it", documentIds: ["doc_b"] }), /Document not found: doc_b/);

  const { s: s2, store } = services([() => textStep("one"), () => textStep("two")]);
  const bobs = await store.createSession("bob");
  const result = await runAnalysisTurn(s2, "alice", { instruction: "Hi", documentIds: ["doc_p"], sessionId: bobs });
  assert.notEqual(result.sessionId, bobs, "a session id that is not the user's starts a new conversation");
  assert.equal((await store.listDocuments(bobs)).length, 0);
});

test("live trace steps emit human-readable verified steps, persist on messages, and never leak raw tool names or internal IDs", async () => {
  const { s, store } = services([
    () => toolStep([{ name: "document_outline", args: { docId: "doc_a" } }]),
    () => toolStep([{ name: "verify_quote", args: { quotes: [{ docId: "doc_a", text: "Either party may terminate on 90 days' notice." }] } }]),
    () => textStep("Clause 1.1 states: \"Either party may terminate on 90 days' notice.\""),
  ]);
  const liveSteps: TraceStep[] = [];
  const res = await runAnalysisTurn(
    s,
    "alice",
    { instruction: "What is the termination notice?", documentIds: ["doc_a"] },
    { onStep: step => { liveSteps.push(step); } },
  );

  assert.ok(liveSteps.length >= 4, `expected live steps across load, profile, read, quote verify; got ${liveSteps.length}`);
  assert.ok(res.traceSteps.some(st => st.id === "docs-load" && st.status === "done"));
  assert.ok(res.traceSteps.some(st => st.id === "docs-profile" && st.status === "done"));
  assert.ok(res.traceSteps.some(st => st.id === "lead-read" && st.label.includes("agreement.pdf")));
  assert.ok(res.traceSteps.some(st => st.id === "lead-quotes" && st.status === "done"));
  assert.ok(res.traceSteps.every(st => st.status !== "running"), "final trace steps must not remain in running state");
  assert.match(res.traceSummary, /Verified 1 quote/);
  assert.ok(res.durationMs >= 0);

  const FORBIDDEN = /\b(document_outline|verify_quote|assess_batches|set_scope|run_compliance_check|ledger_query)\b|\brun-[0-9a-f]{8}\b|\[b\d+\]/i;
  for (const st of [...liveSteps, ...res.traceSteps]) {
    assert.doesNotMatch(st.label, FORBIDDEN, `label leaked internal name: ${st.label}`);
    if (st.detail) assert.doesNotMatch(st.detail, FORBIDDEN, `detail leaked internal name: ${st.detail}`);
  }

  const snapshot = await analysisSessionSnapshot(store, "alice", res.sessionId);
  const assistantTurn = snapshot?.conversation.turns.find(t => t.role === "model");
  assert.ok(assistantTurn?.traceSteps?.length, "snapshot restores persisted trace steps");
  assert.equal(assistantTurn?.traceSummary, res.traceSummary);
});

test("a turn without uploaded documents runs cleanly (pure legal question)", async () => {
  const { s } = services([() => textStep("Under the rule set, notice must be given in writing.")]);
  const res = await runAnalysisTurn(s, "alice", { instruction: "Explain written notice requirements." });
  assert.equal(res.status, "completed");
  assert.match(res.renderedOutput, /notice must be given in writing/i);
  assert.ok(!res.traceSteps.some(st => st.id === "docs-load"), "no document-load step when no documents were uploaded");
});

test("a completed review restores settings, intake, coverage and navigable citations", async () => {
  const notice = "Either party may terminate on 90 days' notice.";
  const law = "This agreement is governed by the laws of California.";
  const { s, store } = services([
    () => toolStep([{ name: "read_page", args: { docId: "doc_a", page: 2 } }]),
    () => toolStep([{ name: "verify_quote", args: { quotes: [{ docId: "doc_a", text: notice }] } }]),
    () => textStep("Answer with the verified notice period."),
  ]);
  const opening = "1. Scope\nThe Customer shall make payments to the Supplier as set out in Schedule A.\n";
  const body = [opening, ...Array.from({ length: 260 }, (_, index) => `Additional terms ${index}. ${"Service terms ".repeat(12)}\n\n`)].join("");
  s.extract = async () => ({ text: `${body}2. Governing Law\n${law}\n3. Term\n${notice}\n`, pageBreaks: [0, body.length] });
  s.profiler = async ({ prompt }) => {
    assert.ok(prompt.includes(law), "the profiler sees governing law beyond the original opening limit");
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({
      documentType: "services agreement", title: null, summary: "Services.",
      parties: [], governingLaw: "California", jurisdiction: "California", governingLawQuote: { blockId: "b1", text: law },
      flows: [{ description: "Customer pays Supplier", quote: { blockId: "b1", text: opening.split("\n")[1] } }],
      termAndExit: [{ description: "90 days' notice", quote: { blockId: "b1", text: notice } }],
      regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false,
    }) };
  };
  s.writerModel = scriptedModel([() => textStep("Termination is available with {{Q1}}.")], []) as never;
  const result = await runAnalysisTurn(s, "alice", { instruction: "How can this be terminated?", documentIds: ["doc_a"],
    settings: { ourSide: "Customer", country: "California", strictness: "strict" } });
  assert.equal(result.intake[0]?.governingLaw, "California");
  assert.equal(result.intake[0]?.termAndExit[0]?.quote, notice);
  assert.equal(result.intake[0]?.missing[0]?.name, "Schedule A");
  assert.equal(result.coverage?.side, "Customer");
  assert.equal(result.coverage?.documents[0]?.checkedInFull, false);
  const citation = result.citations?.[0];
  assert.ok(citation);
  assert.equal(citation.page, 2);
  const passage = await analysisSourcePassage(store, "alice", result.sessionId, citation.docId, citation.start, citation.end);
  assert.equal(passage?.quote, notice);
  assert.equal(passage.pdf, true);
  assert.equal(await analysisSourcePassage(store, "bob", result.sessionId, citation.docId, citation.start, citation.end), null);
  const snapshot = await analysisSessionSnapshot(store, "alice", result.sessionId);
  assert.equal(snapshot?.settings.strictness, "strict");
  assert.deepEqual(snapshot?.intake, result.intake);
  assert.deepEqual(snapshot?.conversation.turns.at(-1)?.citations, result.citations);
  assert.deepEqual(snapshot?.conversation.turns.at(-1)?.coverage, result.coverage);
});

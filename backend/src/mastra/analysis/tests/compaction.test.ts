import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { z } from "zod";
import { InMemoryRuleCatalog } from "../catalog.js";
import { analysisSessionSnapshot } from "../app/analysis-turn.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { COMPACTION_SYSTEM_PROMPT, SKILL_CHECKPOINT_PROMPT } from "../prompts/compaction.js";
import { leadAgentPrompt } from "../prompts/lead-agent.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import { runSkill, newSkillRunState } from "../specialists/skill/run-skill.js";
import { SkillService } from "../skills/user/service.js";
import { InMemorySkillStore } from "../skills/user/store.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { buildFactsPacket } from "../utils/facts-packet.js";
import { buildHistoryWindow, extractGiantPaste, stubAssistantMessage } from "../utils/history-window.js";
import { compactSessionIfNeeded, drainPendingCompactions } from "../utils/compaction.js";
import { createStepGuard, maskOldToolOutputs } from "../utils/step-guard.js";
import { effectiveInputTokens, estimateTokens, modelContextWindow, workingContextBudget } from "../utils/tokens.js";
import { scriptedModel, textStep, toolStep } from "./helpers.js";

test("tokens: effectiveInputTokens never double-counts cached tokens and respects 1M / 100k budgets", () => {
  assert.equal(effectiveInputTokens({ inputTokens: 40_000, cachedInputTokens: 25_000 }), 40_000);
  assert.equal(effectiveInputTokens({ inputTokens: 0, cachedInputTokens: 12_000 }), 12_000);
  assert.equal(effectiveInputTokens(null), 0);

  assert.equal(modelContextWindow("glm-5.3"), 1_000_000);
  assert.equal(modelContextWindow("anthropic-claude-sonnet-5.5"), 1_000_000);
  assert.equal(modelContextWindow("anthropic-claude-4.6-sonnet"), 200_000);
  assert.equal(workingContextBudget("glm-5.3"), 100_000);

  const before = process.env.ANALYSIS_CONTEXT_WINDOW;
  process.env.ANALYSIS_CONTEXT_WINDOW = "32000";
  try {
    assert.equal(workingContextBudget("glm-5.3"), 27_200, "clamps working budget to 85% of smaller hard window");
  } finally {
    if (before === undefined) delete process.env.ANALYSIS_CONTEXT_WINDOW;
    else process.env.ANALYSIS_CONTEXT_WINDOW = before;
  }
});

test("prompt caching: static instructions stay identical at prefix offset 0 across turns and new docs", () => {
  const doc1 = buildDocument({ id: "d1", sessionId: "s", name: "a.pdf", order: 1, text: "1. Term\n1.1 30 days." });
  const doc2 = buildDocument({ id: "d2", sessionId: "s", name: "b.pdf", order: 2, text: "1. Fees\n1.1 Monthly." });
  const p1 = leadAgentPrompt([doc1], [], [], { writer: true });
  const p2 = leadAgentPrompt([doc1, doc2], [{
    id: "run-1", sessionId: "s", status: "complete",
    brief: { task: "compliance", documents: [{ docId: "d1", role: "subject", include: true }], regimes: [{ id: "reg-1" }],
      confirmScope: false, verbatim: "check", scope: { mode: "auto", include: [], exclude: [], focus: [] },
      criteria: [], strictness: "standard", facts: { statements: [] } },
    scope: [], linked: [], openWork: [], notChecked: [], summary: null,
    usage: { inputTokens: 0, outputTokens: 0, modelCalls: 0 }, createdAt: "", updatedAt: "",
  } as never], ["Note 1"], { writer: true, sessionMemory: "### User side\n- Customer" });

  const staticEnd1 = p1.indexOf("\nDocuments in this conversation:");
  const staticEnd2 = p2.indexOf("\nDocuments in this conversation:");
  assert.ok(staticEnd1 > 500 && staticEnd1 === staticEnd2);
  assert.equal(p1.slice(0, staticEnd1), p2.slice(0, staticEnd2));
});

test("history-window: protects user messages, stubs bulky older assistant reports, extracts giant pastes", () => {
  const hugeReport = `# Full Report\n${"Clause review finding details and wording. ".repeat(120)}`;
  assert.ok(hugeReport.length > 3_500);

  const msgs = [
    { id: "m1", sessionId: "s", seq: 1, role: "user" as const, text: "We are the Customer. Reply in bullet points.", createdAt: "t1" },
    { id: "m2", sessionId: "s", seq: 2, role: "assistant" as const, text: hugeReport, createdAt: "t2",
      meta: { traceSteps: [], durationMs: 4000, traceSummary: "Checked 12 rules · 4s", runIds: ["run-1"] } },
    { id: "m3", sessionId: "s", seq: 3, role: "user" as const, text: "What about Section 4?", createdAt: "t3" },
    { id: "m4", sessionId: "s", seq: 4, role: "assistant" as const, text: "Section 4 limits damages to 12 months of fees.", createdAt: "t4" },
    { id: "m5", sessionId: "s", seq: 5, role: "user" as const, text: "And indemnity?", createdAt: "t5" },
    { id: "m6", sessionId: "s", seq: 6, role: "assistant" as const, text: "Uncapped for IP infringement.", createdAt: "t6" },
  ];
  const win = buildHistoryWindow({ messages: msgs, memory: null, currentUserMessage: "Can we sign?", maxHistoryTokens: 20_000, verbatimTail: 4 });
  assert.equal(win.stubbedCount, 1);
  assert.equal(win.replay[0]!.content, "We are the Customer. Reply in bullet points.");
  assert.match(win.replay[1]!.content, /Earlier detailed response condensed/);
  assert.match(win.replay[1]!.content, /run-1/);
  assert.match(win.replay[1]!.content, /ledger_query/);
  assert.equal(stubAssistantMessage(msgs[3]!), msgs[3]!.text, "short assistant replies stay untouched");
  assert.equal(win.replay.slice(-4).map(m => m.content).join("|"),
    "What about Section 4?|Section 4 limits damages to 12 months of fees.|And indemnity?|Uncapped for IP infringement.");

  // Emergency overflow guard drops oldest messages but never drops the last 2 messages.
  const tight = buildHistoryWindow({ messages: msgs, memory: null, currentUserMessage: "Now?", maxHistoryTokens: 42, verbatimTail: 4 });
  assert.ok(tight.trimmedCount >= 1);
  assert.equal(tight.replay.length, 2);
  assert.equal(tight.replay[1]!.content, "Uncapped for IP infringement.");

  // Giant paste extraction separates short instruction + document body.
  const body = Array.from({ length: 70 }, (_, i) => `${i + 1}. Clause ${i + 1}: Party shall comply with obligations.`).join("\n");
  const paste = extractGiantPaste(`Please check notice periods in this:\n\n${body}`);
  assert.ok(paste);
  assert.equal(paste.instruction, "Please check notice periods in this:");
  assert.equal(paste.pastedText, body);
  assert.equal(extractGiantPaste("Short question about notice period."), null);
});

test("step-guard observation masking: masks stale read-only tool outputs on both MastraDBMessage & AI SDK shapes with hysteresis", () => {
  const bigRead = { section: "8", text: "X".repeat(1_200) };
  const bigError = { error: "Missing section ".repeat(80) };
  const bigProtected = { saved: true, verbatim: "Y".repeat(1_200) };
  const mastraMsgs = [
    { id: "u1", role: "user", createdAt: new Date(1), content: { format: 2, parts: [{ type: "text", text: "Check" }] } },
    {
      id: "a1", role: "assistant", createdAt: new Date(2),
      content: {
        format: 2,
        parts: [
          { type: "step-start" },
          { type: "tool-invocation", toolInvocation: { state: "result", toolCallId: "c1", toolName: "read_section", args: { s: "1" }, result: bigRead } },
          { type: "step-start" },
          { type: "tool-invocation", toolInvocation: { state: "result", toolCallId: "c2", toolName: "verify_quote", args: {}, result: bigProtected } },
          { type: "step-start" },
          { type: "tool-invocation", toolInvocation: { state: "result", toolCallId: "c3", toolName: "read_page", args: { p: 2 }, result: bigError, isError: true } },
          { type: "step-start" },
          { type: "tool-invocation", toolInvocation: { state: "result", toolCallId: "c4", toolName: "lookup_provision", args: { p: 3 }, result: bigRead } },
          { type: "step-start" },
          { type: "tool-invocation", toolInvocation: { state: "result", toolCallId: "c5", toolName: "search_document", args: { q: "b" }, result: bigRead } },
          { type: "step-start" },
          { type: "tool-invocation", toolInvocation: { state: "result", toolCallId: "c6", toolName: "read_section", args: { s: "9" }, result: bigRead } },
        ],
        toolInvocations: [
          { state: "result", toolCallId: "c1", toolName: "read_section", args: { s: "1" }, result: bigRead },
          { state: "result", toolCallId: "c6", toolName: "read_section", args: { s: "9" }, result: bigRead },
        ],
      },
    },
  ];
  const masked = maskOldToolOutputs(mastraMsgs, { keepRecentToolSteps: 3, minChars: 600 });
  assert.equal(masked.maskedCount, 1, "only c1 is both older than last 3 steps and maskable non-error read");
  const a1 = masked.messages[1] as { content: { parts: any[]; toolInvocations: any[] } };
  assert.equal(a1.content.parts[1].toolInvocation.toolCallId, "c1");
  assert.equal(a1.content.parts[1].toolInvocation.result.masked, true);
  assert.equal(a1.content.toolInvocations[0].result.masked, true);
  assert.deepEqual(a1.content.parts[3].toolInvocation.result, bigProtected, "verify_quote is never masked");
  assert.deepEqual(a1.content.parts[5].toolInvocation.result, bigError, "error results are never masked");
  assert.deepEqual(a1.content.parts[11].toolInvocation.result, bigRead, "recent tool outputs stay verbatim");

  // AI SDK tool message shape.
  const sdkMsgs = [
    { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "read_section", result: bigRead }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "t2", toolName: "read_page", result: bigRead }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "t3", toolName: "lookup_provision", result: bigRead }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "t4", toolName: "search_document", result: bigRead }] },
  ];
  const sdkMasked = maskOldToolOutputs(sdkMsgs, { keepRecentToolSteps: 3, minChars: 600 });
  assert.equal(sdkMasked.maskedCount, 1);
  assert.equal((sdkMasked.messages[0] as any).content[0].result.masked, true);
  assert.deepEqual((sdkMasked.messages[1] as any).content[0].result, bigRead);

  // Hysteresis inside createStepGuard: masks at >=55%, skips re-masking at 60%, masks again at 70%.
  const guard = createStepGuard({
    maxSteps: 10,
    contextBudget: { workingTokens: 1000, maskAtRatio: 0.55, maskStepRatio: 0.15, keepRecentToolSteps: 1 },
  });
  const mkStep = (inTokens: number) => ({ usage: { inputTokens: inTokens }, toolCalls: [] });
  const twoReads = () => [
    { id: "m1", role: "tool", content: [{ type: "tool-result", toolCallId: "x1", toolName: "read_section", result: bigRead }] },
    { id: "m2", role: "tool", content: [{ type: "tool-result", toolCallId: "x2", toolName: "read_page", result: bigRead }] },
  ];
  assert.equal(guard.prepareStep({ stepNumber: 1, steps: [mkStep(400)], systemMessages: [], messages: twoReads() }), undefined);
  const pass1 = guard.prepareStep({ stepNumber: 2, steps: [mkStep(560)], systemMessages: [], messages: twoReads() });
  assert.ok(pass1?.messages, "crossed 55% watermark -> masks x1");
  const passSkip = guard.prepareStep({ stepNumber: 3, steps: [mkStep(620)], systemMessages: [], messages: twoReads() });
  assert.equal(passSkip, undefined, "hysteresis prevents re-masking before +15% delta (keeps prompt cache warm)");
  const pass2 = guard.prepareStep({ stepNumber: 4, steps: [mkStep(720)], systemMessages: [], messages: twoReads() });
  assert.ok(pass2?.messages, "crossed 71% -> second mask pass runs");
  assert.equal(guard.metrics().maskedPasses, 2);
});

test("Mastra Agent.generate integration: prepareStep masks earlier tool results for subsequent steps while preserving message order", async () => {
  const payload = "Clause detail ".repeat(80);
  const readSection = createTool({
    id: "read_section",
    description: "Read a section.",
    inputSchema: z.object({ ref: z.string() }),
    execute: async ({ ref }) => ({ section: ref, text: payload }),
  });
  const seenPrompts: string[] = [];
  const stepMsgs = (calls: { ref: string }[], inTokens: number) => [
    { type: "stream-start", warnings: [] },
    ...calls.map((c, i) => ({ type: "tool-call", toolCallId: `c-${c.ref}-${i}`, toolName: "read_section", input: JSON.stringify(c) })),
    { type: "finish", finishReason: "tool-calls", usage: { inputTokens: inTokens, outputTokens: 10, totalTokens: inTokens + 10 } },
  ];
  const queue = [
    stepMsgs([{ ref: "1" }], 100),
    stepMsgs([{ ref: "2" }], 200),
    stepMsgs([{ ref: "3" }], 600),
    [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Final." },
      { type: "text-end", id: "t" }, { type: "finish", finishReason: "stop", usage: { inputTokens: 250, outputTokens: 5, totalTokens: 255 } }],
  ];
  let idx = 0;
  const mockModel = new MastraLanguageModelV2Mock({
    doStream: (async (opts: { prompt: unknown }) => {
      seenPrompts.push(JSON.stringify(opts.prompt));
      const parts = queue[idx++]!;
      return { stream: new ReadableStream({ start(c) { parts.forEach(p => c.enqueue(p)); c.close(); } }) };
    }) as never,
    doGenerate: (async (opts: { prompt: unknown }) => {
      seenPrompts.push(JSON.stringify(opts.prompt));
      const parts = queue[idx++]!;
      const content = parts.flatMap((p: any): Record<string, unknown>[] => p.type === "tool-call"
        ? [{ type: "tool-call", toolCallId: p.toolCallId, toolName: p.toolName, input: p.input }]
        : p.type === "text-delta" ? [{ type: "text", text: p.delta }] : []);
      const finish: any = parts.find((p: any) => p.type === "finish")!;
      return { content, finishReason: finish.finishReason, usage: finish.usage, warnings: [] };
    }) as never,
  });

  const guard = createStepGuard({ maxSteps: 6, contextBudget: { workingTokens: 1000, maskAtRatio: 0.55, keepRecentToolSteps: 1 } });
  const agent = new Agent({ id: "mask-test", name: "Mask test", instructions: "Test.", model: mockModel as never, tools: { read_section: readSection } });
  const out = await agent.generate([{ role: "user", content: "Inspect sections 1, 2, and 3." }], {
    maxSteps: 6,
    prepareStep: guard.prepareStep as never,
  });

  assert.equal(out.text, "Final.");
  assert.ok(guard.metrics().maskedTools >= 1, "at least the oldest section read was masked inside Mastra loop");
  const lastPrompt = seenPrompts.at(-1)!;
  assert.match(lastPrompt, /cleared to save context window/);
  const stubPos = lastPrompt.indexOf("cleared to save context window");
  const ref3Pos = lastPrompt.lastIndexOf(payload.slice(0, 40));
  assert.ok(stubPos > 0 && ref3Pos > stubPos, "older masked tool result stays chronologically before the recent verbatim tool result");
});

test("multi-turn structured compaction: async merge preserves Turn-1 rules, UI messages stay verbatim, giant paste auto-documents, sync guard runs on spike", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "contract.pdf", order: 1, text: "1. Term\n1.1 30 days' notice." }));

  const compactionPrompts: string[] = [];
  let compactRound = 0;
  const profilerAndCompactor: ModelCall = async ({ system, prompt }) => {
    if (system === PROFILER_PROMPT) {
      return { inputTokens: 10, outputTokens: 10, text: JSON.stringify({
        documentType: "service agreement", title: "Contract", summary: "Test", parties: [], regimeSignals: [],
        activities: [], externalReferences: [], language: "en", isPlaybook: false,
      }) };
    }
    assert.equal(system, COMPACTION_SYSTEM_PROMPT);
    compactRound++;
    compactionPrompts.push(prompt);
    return {
      inputTokens: 100, outputTokens: 50,
      text: JSON.stringify({
        userSideAndPreferences: ["Party side: Customer", "Reply format: concise bullets"],
        userDecisionsAndClarifications: compactRound === 1 ? ["Focus on Term"] : ["Focus on Term", "Approved 60-day fallback"],
        documentsAndArtifacts: ["d1: contract.pdf"],
        completedWorkPointers: [`compaction-${compactRound} completed`],
        openItems: [],
      }),
    };
  };

  // Turn 1..3 with small asyncTriggerMessages so background compaction runs cleanly.
  const seenLead: string[] = [];
  const leadOpts = {
    store, catalog: new InMemoryRuleCatalog([], {}), assessor: profilerAndCompactor, compactor: profilerAndCompactor,
    specialistModel: scriptedModel([], []) as never,
    compaction: { asyncTriggerMessages: 4, asyncTriggerTokens: 50_000, keepTail: 2, awaitBackground: true },
  };
  await runLeadAgent({ ...leadOpts, leadModel: scriptedModel([() => textStep("Noted — Customer side, concise bullets.")], seenLead) as never },
    { actorId: "alice", sessionId, message: "We are the Customer. Always reply in concise bullets." });
  await runLeadAgent({ ...leadOpts, leadModel: scriptedModel([() => textStep("Term allows 30 days' notice.")], seenLead) as never },
    { actorId: "alice", sessionId, message: "Focus on Term first — what does 1.1 say?" });

  const mem1 = await store.getSessionMemory(sessionId);
  assert.ok(mem1 && mem1.compactedThroughSeq === 2, "turns before keepTail=2 were compacted after Turn 2");
  assert.match(mem1.summary, /Party side: Customer/);

  // Turn 3 sees the Session Brief at the end of lead system prompt AND triggers incremental Turn 2 merge.
  await runLeadAgent({ ...leadOpts, leadModel: scriptedModel([() => textStep("60-day fallback noted.")], seenLead) as never },
    { actorId: "alice", sessionId, message: "Approved 60-day fallback too." });
  assert.equal(compactionPrompts.length, 2);
  assert.match(compactionPrompts[1]!, /Party side: Customer/, "incremental compaction feeds existing brief forward");
  assert.match(seenLead.at(-1)!, /Earlier conversation brief/);
  assert.match(seenLead.at(-1)!, /Party side: Customer/);

  // Giant paste in Turn 4: auto-saves AnalysisDocument while keeping raw message verbatim in analysis_messages!
  const pastedClauseBlock = Array.from({ length: 70 }, (_, i) => `${i + 1}. Section ${i + 1}: Party shall preserve records carefully.`).join("\n");
  const fullPasteMessage = `Summarise obligations in this draft:\n\n${pastedClauseBlock}`;
  await runLeadAgent({ ...leadOpts, leadModel: scriptedModel([() => textStep("Summarised pasted draft.")], seenLead) as never },
    { actorId: "alice", sessionId, message: fullPasteMessage });
  const docsNow = await store.listDocuments(sessionId);
  assert.equal(docsNow.length, 2, "giant paste created a reviewable AnalysisDocument");
  assert.equal(docsNow[1]!.text, pastedClauseBlock);
  assert.match(seenLead.at(-1)!, /automatically saved as document/);

  // UI chat history MUST stay 100% verbatim across all 4 turns (8 messages).
  const uiMessages = await store.listMessages(sessionId, 50);
  assert.equal(uiMessages.length, 8);
  assert.equal(uiMessages[0]!.text, "We are the Customer. Always reply in concise bullets.");
  assert.equal(uiMessages[6]!.text, fullPasteMessage);

  // Sync pre-turn fallback triggers when remaining uncompacted history exceeds tight syncTriggerTokens.
  const bigAssessorReply = "Long report line. ".repeat(250);
  await store.appendMessage({ id: "m-big-u", sessionId, role: "user", text: "Run extra analysis.", createdAt: "t-big-u" });
  await store.appendMessage({ id: "m-big-a", sessionId, role: "assistant", text: bigAssessorReply, createdAt: "t-big-a" });
  const resSync = await runLeadAgent({
    store, catalog: new InMemoryRuleCatalog([], {}), assessor: profilerAndCompactor, compactor: profilerAndCompactor,
    leadModel: scriptedModel([() => textStep("Done after sync compact.")], seenLead) as never,
    specialistModel: scriptedModel([], []) as never,
    compaction: { syncTriggerTokens: 150, asyncTriggerMessages: 100, keepTail: 2, awaitBackground: true },
  }, { actorId: "alice", sessionId, message: "Continue with the summary." });
  assert.ok(resSync.traceSteps.some(s => s.id === "lead-compact" && s.status === "done"), "sync compaction emits user-facing trace step");
});

test("skill-runner Layer 4 checkpoint-resume: cleanly checkpoints at 80% working tokens and resumes with notes/phases preserved", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "draft.pdf", order: 1, text: "1. Term\n1.1 30 days' notice." }));
  const skillSvc = new SkillService(new InMemorySkillStore());
  const me = { userId: "alice", isAdmin: false };
  const { version } = await skillSvc.upload(me, [
    { path: "multi-phase/SKILL.md", content: "---\nname: multi-phase\ndescription: Two phase test skill.\n---\n1. Phase A\n2. Phase B\n" },
  ]);
  await skillSvc.approve(me, version.skillId, version.version, version.flags.map(f => f.id));
  const loaded = await skillSvc.forRun(me, version.skillId);

  const ctx = {
    actorId: "alice", sessionId, catalog: new InMemoryRuleCatalog([], {}), store,
    documents: await store.listDocuments(sessionId), cards: new Map(),
    fetcher: async () => ({ ok: false, reason: "offline" }) as never,
    links: { list: [], save: async () => {} }, userMessage: "Run skill", runsTouched: [],
  };

  let checkpointCalls = 0;
  const compactor: ModelCall = async ({ system, prompt }) => {
    assert.equal(system, SKILL_CHECKPOINT_PROMPT);
    checkpointCalls++;
    assert.match(prompt, /Phase A: done/);
    assert.match(prompt, /audit_notes/);
    return {
      inputTokens: 50, outputTokens: 30,
      text: JSON.stringify({
        summary: "Phase A completed; audit_notes saved.",
        completedPhases: ["Phase A (done)"],
        remainingWork: ["Run Phase B"],
        keyNotesAndIds: ["note key: audit_notes", "doc: d1"],
      }),
    };
  };

  // Round 1 emits 850 tokens (exceeds 80% of workingTokens=1000) -> triggers context_checkpoint -> Round 2 resumes with checkpoint prompt.
  const mkCustomUsageStep = (parts: any[], inTok: number) => ({
    parts: [...parts.slice(0, -1), { type: "finish", finishReason: parts.at(-1).finishReason, usage: { inputTokens: inTok, outputTokens: 10, totalTokens: inTok + 10 } }],
  });
  const runnerSeen: string[] = [];
  const queue = [
    mkCustomUsageStep(toolStep([{ name: "save_note", args: { key: "audit_notes", text: "Phase A findings stored." } },
      { name: "phase", args: { name: "Phase A", status: "done" } }]), 100),
    mkCustomUsageStep(toolStep([{ name: "phase", args: { name: "Phase B", status: "started" } }]), 860),
    mkCustomUsageStep(textStep("Round 1 checkpoint handoff."), 860),
    // Round 2 (clean fresh window): reads Phase A summary and finishes Phase B!
    mkCustomUsageStep(toolStep([{ name: "phase", args: { name: "Phase B", status: "done" } }]), 150),
    mkCustomUsageStep(textStep("Finished Phase A and Phase B completely."), 180),
  ];
  let qIdx = 0;
  const mockSkillModel = new MastraLanguageModelV2Mock({
    doStream: (async (opts: { prompt: unknown }) => {
      runnerSeen.push(JSON.stringify(opts.prompt));
      const { parts } = queue[qIdx++]!;
      return { stream: new ReadableStream({ start(c) { parts.forEach((p: any) => c.enqueue(p)); c.close(); } }) };
    }) as never,
    doGenerate: (async (opts: { prompt: unknown }) => {
      runnerSeen.push(JSON.stringify(opts.prompt));
      const { parts } = queue[qIdx++]!;
      const content = parts.flatMap((p: any): Record<string, unknown>[] => p.type === "tool-call"
        ? [{ type: "tool-call", toolCallId: p.toolCallId, toolName: p.toolName, input: p.input }]
        : p.type === "text-delta" ? [{ type: "text", text: p.delta }] : []);
      const finish: any = parts.find((p: any) => p.type === "finish")!;
      return { content, finishReason: finish.finishReason, usage: finish.usage, warnings: [] };
    }) as never,
  });

  const traces: string[] = [];
  const out = await runSkill({
    ctx: ctx as never, model: mockSkillModel as never,
    compliance: { specialistModel: scriptedModel([], []) as never, assessor: compactor },
    loaded, compactor, workingTokens: 1_000,
    onTrace: s => traces.push(`${s.id}:${s.status}`),
  }, loaded.root, "Complete both Phase A and Phase B.", newSkillRunState());

  assert.equal(checkpointCalls, 1);
  assert.equal(out.stopReason, "finished");
  assert.equal(out.text, "Finished Phase A and Phase B completely.");
  assert.ok(traces.some(t => t.includes("-checkpoint-1:done")));
  assert.ok(runnerSeen.some(p => p.includes("Phase A completed; audit_notes saved.")), "Round 2 starts with the condensed checkpoint brief");
});

test("facts-packet budget: keeps actionable findings verbatim while condensing passing rows above maxPacketTokens", () => {
  const doc = buildDocument({ id: "d1", sessionId: "s", name: "agreement.pdf", order: 1, text: "1. Term\n1.1 Text word-for-word." });
  const ledger: LedgerEntry[] = Array.from({ length: 30 }, (_, i) => ({
    id: `e${i}`, sessionId: "s", runId: "r1", kind: "requirement_check", documentIds: ["d1"], perspective: null,
    regimeId: "reg", ruleId: `rule-${i}`, citationLabel: `Rule ${i + 1}`, ruleSource: "law",
    verdict: i === 0 ? "not_met" : i === 1 ? "partial" : "met",
    position: null,
    elements: [{
      elementId: `el-${i}`, description: `Check detail ${i + 1} `.repeat(15),
      status: i === 0 ? "not_met" : "met",
      quotes: i === 0 ? [] : [{ blockId: "b2", docId: "d1", text: "Text word-for-word.", start: 8, end: 27 }],
      note: null,
    }],
    reasoning: `Detailed reasoning paragraph ${i + 1}. `.repeat(20),
    suggestedFix: i === 0 ? "Add missing duty." : null,
    assumptions: [], conflicts: [], externalDependencies: [], hypothetical: false,
    verification: { quotes: "pass", independent: "agree", note: null, attempts: 1 }, status: "verified", supersedes: null,
    createdAt: "",
  }));

  const fullPacket = buildFactsPacket({ userMessage: "Where do we stand?", history: [], appNotes: [], documents: [doc],
    analystNotes: "Summary", verifiedQuotes: [], ledger, lawTexts: [], links: [], maxPacketTokens: 500_000 });
  const condensedPacket = buildFactsPacket({ userMessage: "Where do we stand?", history: [], appNotes: [], documents: [doc],
    analystNotes: "Summary", verifiedQuotes: [], ledger, lawTexts: [], links: [], maxPacketTokens: 2_000 });

  assert.ok(estimateTokens(condensedPacket.text) < estimateTokens(fullPacket.text));
  assert.match(condensedPacket.text, /Add missing duty/, "not_met finding retains full detail & fix");
  assert.match(condensedPacket.text, /Partial/, "partial finding retains full detail");
  assert.match(condensedPacket.text, /\(condensed\)/, "met findings are condensed");
  assert.equal(condensedPacket.facts.findings.size, 30, "all {{Fn}} marker IDs remain registered");
});

test("edge-case 1: Turn 2 after giant paste never replays raw pasted text and snapshot stays clean", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  const profiler: ModelCall = async () => ({
    inputTokens: 10, outputTokens: 10,
    text: JSON.stringify({
      documentType: "service agreement", title: "Pasted", summary: "Pasted doc",
      parties: [], regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false,
    }),
  });
  const bigClause = Array.from({ length: 70 }, (_, i) => `${i + 1}. UniqueClauseToken_${i + 1}: Party shall comply.`).join("\n");
  const fullPaste = `Check liabilities here:\n\n${bigClause}`;
  const seenLead: string[] = [];

  await runLeadAgent({
    store, catalog: new InMemoryRuleCatalog([], {}), assessor: profiler, profiler,
    leadModel: scriptedModel([() => textStep("Saved and reviewed.")], seenLead) as never,
    specialistModel: scriptedModel([], []) as never,
    compaction: { asyncTriggerMessages: 50, keepTail: 4 },
  }, { actorId: "alice", sessionId, message: fullPaste });

  await runLeadAgent({
    store, catalog: new InMemoryRuleCatalog([], {}), assessor: profiler, profiler,
    leadModel: scriptedModel([() => textStep("Follow-up answered.")], seenLead) as never,
    specialistModel: scriptedModel([], []) as never,
    compaction: { asyncTriggerMessages: 50, keepTail: 4 },
  }, { actorId: "alice", sessionId, message: "Any risk in clause 5?" });

  const turn2Prompt = seenLead.at(-1)!;
  assert.ok(!turn2Prompt.includes("UniqueClauseToken_42"), "raw pasted text must NOT replay into Turn 2 even inside verbatimTail");
  assert.match(turn2Prompt, /automatically saved as document/);
  const snapshot = await analysisSessionSnapshot(store, "alice", sessionId);
  assert.equal(snapshot!.conversation.turns[0]!.text, fullPaste, "UI snapshot keeps verbatim pasted text");
  assert.equal((snapshot!.conversation.turns[0] as any).pastedDoc, undefined);
});

test("edge-case 2: StepGuard watermark does not ratchet when maskedCount === 0 and re-arms after shrinking", () => {
  const bigRead = { section: "1", text: "Z".repeat(1_200) };
  const guard = createStepGuard({
    maxSteps: 10,
    contextBudget: { workingTokens: 1000, maskAtRatio: 0.55, maskStepRatio: 0.15, keepRecentToolSteps: 1 },
  });
  const mkStep = (inTokens: number) => ({ usage: { inputTokens: inTokens }, toolCalls: [] });
  const oneRead = [{ id: "m1", role: "tool", content: [{ type: "tool-result", toolCallId: "x1", toolName: "read_section", result: bigRead }] }];
  const twoReads = () => [
    { id: "m1", role: "tool", content: [{ type: "tool-result", toolCallId: "x1", toolName: "read_section", result: bigRead }] },
    { id: "m2", role: "tool", content: [{ type: "tool-result", toolCallId: "x2", toolName: "read_page", result: bigRead }] },
  ];

  // Crosses 550 with only 1 tool call (nothing maskable) -> must NOT ratchet nextMaskAt to 710.
  assert.equal(guard.prepareStep({ stepNumber: 1, steps: [mkStep(560)], systemMessages: [], messages: oneRead }), undefined);
  const maskedAt570 = guard.prepareStep({ stepNumber: 2, steps: [mkStep(570)], systemMessages: [], messages: twoReads() });
  assert.ok(maskedAt570?.messages, "next step at 570 still masks immediately because earlier 0-mask pass didn't ratchet");

  // Context shrinks below baseMaskAt (550) -> re-arms watermark back to 550 instead of staying stuck at 720.
  assert.equal(guard.prepareStep({ stepNumber: 3, steps: [mkStep(300)], systemMessages: [], messages: twoReads() }), undefined);
  const reArmedMask = guard.prepareStep({ stepNumber: 4, steps: [mkStep(580)], systemMessages: [], messages: twoReads() });
  assert.ok(reArmedMask?.messages, "masking re-arms at baseMaskAt=550 after context shrinks");
});

test("edge-case 3: compactor failure safety, concurrency dedupe, bounded batches, and usage telemetry", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  for (let i = 1; i <= 8; i++) {
    await store.appendMessage({
      id: `u${i}`, sessionId, role: "user", text: `User instruction #${i} `.repeat(30), createdAt: `t${i}a`,
    });
    await store.appendMessage({
      id: `a${i}`, sessionId, role: "assistant", text: `Assistant reply #${i} `.repeat(30), createdAt: `t${i}b`,
    });
  }

  // Concurrent calls deduplicate to 1 model call; tight maxBatchTokens bounds each pass to an incremental slice.
  let modelCalls = 0;
  const usages: number[] = [];
  let resolveCall!: () => void;
  const slowCompactor: ModelCall = async () => {
    modelCalls++;
    await new Promise<void>(r => { resolveCall = r; });
    return {
      inputTokens: 320, outputTokens: 90,
      text: JSON.stringify({
        userSideAndPreferences: ["Side: Buyer"],
        userDecisionsAndClarifications: [],
        documentsAndArtifacts: [],
        completedWorkPointers: [],
        openItems: [],
      }),
    };
  };

  const p1 = compactSessionIfNeeded({
    store, call: slowCompactor, sessionId, triggerTokens: 100, keepTail: 2, maxBatchTokens: 450,
    onUsage: u => usages.push(u.inputTokens),
  });
  const p2 = compactSessionIfNeeded({
    store, call: slowCompactor, sessionId, triggerTokens: 100, keepTail: 2, maxBatchTokens: 450,
  });
  await new Promise(r => setTimeout(r, 10));
  resolveCall();
  const [r1, r2] = await Promise.all([p1, p2]);
  await drainPendingCompactions();

  assert.equal(modelCalls, 1, "concurrent compaction requests for same session coalesce");
  assert.equal(r1.compacted, true);
  assert.equal(r2.throughSeq, r1.throughSeq);
  assert.ok(r1.throughSeq < 14, `bounded batch stops before compacting all 14 eligible msgs (got ${r1.throughSeq})`);
  assert.deepEqual(usages, [320]);

  // Compactor errors never throw or break a turn.
  const brokenCompactor: ModelCall = async () => { throw new Error("HTTP 503"); };
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const res = await compactSessionIfNeeded({ store, call: brokenCompactor, sessionId, force: true, keepTail: 2 });
    assert.equal(res.compacted, false);
    assert.equal(res.throughSeq, r1.throughSeq);
  } finally {
    console.warn = origWarn;
  }
});

test("edge-case 4: buildHistoryWindow overflow trimming never leaves an orphan leading assistant message", () => {
  const msgs = [
    { id: "m1", sessionId: "s", seq: 1, role: "user" as const, text: "Turn 1 instruction that gets trimmed.", createdAt: "t1" },
    { id: "m2", sessionId: "s", seq: 2, role: "assistant" as const, text: "Turn 1 reply that gets trimmed with it.", createdAt: "t2" },
    { id: "m3", sessionId: "s", seq: 3, role: "user" as const, text: "Turn 2 question?", createdAt: "t3" },
    { id: "m4", sessionId: "s", seq: 4, role: "assistant" as const, text: "Turn 2 short answer.", createdAt: "t4" },
    { id: "m5", sessionId: "s", seq: 5, role: "user" as const, text: "Turn 3?", createdAt: "t5" },
    { id: "m6", sessionId: "s", seq: 6, role: "assistant" as const, text: "Turn 3 answer.", createdAt: "t6" },
  ];
  const win = buildHistoryWindow({ messages: msgs, memory: null, currentUserMessage: "Turn 4?", maxHistoryTokens: 55, verbatimTail: 4 });
  assert.equal(win.replay[0]!.role, "user", "must drop user+assistant pair rather than starting replay with an orphan assistant message");
});

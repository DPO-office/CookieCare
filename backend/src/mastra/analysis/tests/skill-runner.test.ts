import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { RUNNER_RULES } from "../specialists/skill/runner-prompt.js";
import { SkillService } from "../skills/user/service.js";
import { InMemorySkillStore } from "../skills/user/store.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { scriptedModel, textStep, toolStep, verifierAgrees } from "./helpers.js";

const GATE_RULE = "The supplier must give at least 30 days' written notice before ending the agreement.";
const skillFiles = (name: string, extra = "", body = "# Phases\n1. Orient: read the agreement.\n2. Audit: apply references/gates.md.\n3. Export: run a Python script.") => [
  { path: `${name}/SKILL.md`, content: `---\nname: ${name}\ndescription: Reviews an agreement step by step.${extra}\n---\n${body}\n` },
  { path: `${name}/references/gates.md`, content: `# Gates\nGate 1. ${GATE_RULE}\nGate 2. Anything else is escalated.` },
];

async function loadSkills(...specs: { name: string; extra?: string; body?: string }[]) {
  const service = new SkillService(new InMemorySkillStore());
  const me = { userId: "alice", isAdmin: false };
  let last = "";
  for (const s of specs) {
    const { version } = await service.upload(me, skillFiles(s.name, s.extra, s.body));
    await service.approve(me, version.skillId, version.version, version.flags.filter(f => f.severity === "review").map(f => f.id));
    last = version.skillId;
  }
  return { service, loaded: await service.forRun(me, last) };
}

async function setup() {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "agreement.pdf", order: 1,
    text: "1. Term\n1.1 Either party may end this agreement on 30 days' written notice.\n2. Fees\n2.1 Fees are paid monthly.\n" }));
  const assessorPrompts: string[] = [];
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    if (!prompt.includes("# Requirements")) return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ documentType: "agreement", title: null,
      summary: "An agreement.", parties: [], governingLaw: null, regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false }) };
    assessorPrompts.push(prompt);
    const block = /\[(b\d+)[^\]]*\] 1\.1 Either party/.exec(prompt)?.[1] ?? "b2";
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id => ({ elementId: id, status: "met", asks: "content",
      reasoning: "Clause 1.1 gives 30 days' written notice.", quotes: [{ blockId: block, text: "on 30 days' written notice" }] })) }) };
  };
  return { store, sessionId, assessor, assessorPrompts, catalog: new InMemoryRuleCatalog([], {}) };
}

test("a picked skill runs through run_skill: phases, a reference read on demand, notes, a skill rule checked and recorded, an unsupported step reported", async () => {
  const { store, sessionId, assessor, assessorPrompts, catalog } = await setup();
  const { loaded } = await loadSkills({ name: "smart-review" });
  const leadSeen: string[] = [], leadOffered: string[][] = [], runnerSeen: string[] = [], runnerOffered: string[][] = [];
  const result = await runLeadAgent({ store, catalog, assessor,
    leadModel: scriptedModel([
      () => toolStep([{ name: "run_skill", args: { task: "Review the agreement." } }]),
      () => textStep("The skill reviewed the notice clause: met. Export was not done."),
    ], leadSeen, leadOffered) as never,
    skillModel: scriptedModel([
      () => toolStep([{ name: "phase", args: { name: "Orient", status: "started" } }]),
      () => toolStep([{ name: "skill_read", args: { skillName: "smart-review", path: "references/gates.md" } }]),
      () => toolStep([{ name: "save_note", args: { key: "scratchpad", text: "Gate 1 applies to clause 1.1." } },
        { name: "phase", args: { name: "Orient", status: "done" } }]),
      () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], confirmScope: false, criteria: [
        { title: "Notice period", source: "skill_rule", text: GATE_RULE },
        { title: "Invented rule", source: "skill_rule", text: "Liability must be capped at three times the fees." }] } }]),
      () => toolStep([{ name: "phase", args: { name: "Export", status: "not_done", note: "Running a script is not supported." } }]),
      () => textStep("Hand-over: Gate 1 met (clause 1.1). Export not done: scripts are not supported."),
    ], runnerSeen, runnerOffered) as never,
    specialistModel: scriptedModel([() => toolStep([{ name: "assess_batches", args: { batchKeys: ["criteria#1"] } }]), () => textStep("Done.")], []) as never,
  }, { actorId: "alice", sessionId, message: "Review this agreement with my skill.", skill: loaded });

  assert.ok(leadOffered[0]!.includes("run_skill"));
  assert.ok(leadSeen[0]!.includes('picked the skill \\"smart-review\\"'), "the lead is told the user picked the skill");
  assert.ok(runnerSeen[0]!.includes(RUNNER_RULES.slice(0, 60)) && runnerSeen[0]!.includes("1. Orient: read the agreement."),
    "the runner gets its fixed rules and the skill's instructions");
  assert.ok(!runnerOffered[0]!.includes("skill") && runnerOffered[0]!.includes("skill_search") && runnerOffered[0]!.includes("skill_read"), "search and read, not activation");
  assert.ok(runnerSeen[2]!.includes("Gate 2. Anything else is escalated."), "skill_read returned the reference file");

  assert.equal(result.runIds.length, 1);
  const ledger = await store.listLedger(sessionId);
  assert.equal(ledger.length, 1, "only the rule that is really in the skill was checked");
  assert.equal(ledger[0]!.verdict, "met");
  assert.match(assessorPrompts[0]!, /rule from the skill "smart-review"/i);
  const run = await store.getRun(sessionId, result.runIds[0]!);
  assert.deepEqual(run!.scope.find(s => s.regimeId === "criteria")!.unmatched.map(u => u.citation), ["Invented rule"]);

  assert.deepEqual(result.skill?.phases.map(p => `${p.name}:${p.status}`), ["Orient:started", "Orient:done", "Export:not_done"]);
  assert.deepEqual(result.skill?.ran, [{ name: "smart-review", version: 1, depth: 1 }]);
  assert.equal(result.skill?.stopReason, "finished");
  assert.ok(result.traceSteps.some(s => s.stage === "skill" && s.label === "Export" && s.status === "warn"));
  assert.ok(!result.text.includes("scratchpad") && !result.text.includes("references/"), "notes and skill file names stay internal");
  const messages = await store.listMessages(sessionId, 10);
  assert.equal((messages.at(-1)!.meta as { skill?: { version: number } }).skill?.version, 1, "the answer records which skill version produced it");
});

test("chaining: a skill runs the skills it declared (pinned versions, one budget), and nothing else", async () => {
  const { store, sessionId, assessor, catalog } = await setup();
  const { loaded } = await loadSkills({ name: "risk-scoring", body: "# Score\nGive each clause a score." },
    { name: "smart-review", extra: "\nuses: [risk-scoring]" });
  const runnerSeen: string[] = [];
  const result = await runLeadAgent({ store, catalog, assessor,
    leadModel: scriptedModel([() => toolStep([{ name: "run_skill", args: { task: "Review it." } }]), () => textStep("Done.")], []) as never,
    skillModel: scriptedModel([
      () => toolStep([{ name: "use_skill", args: { name: "risk-scoring", task: "Score clause 1.1." } }]),
      () => toolStep([{ name: "phase", args: { name: "Score clauses", status: "done" } }]),
      () => textStep("Clause 1.1: low risk."),
      () => toolStep([{ name: "use_skill", args: { name: "someone-elses-skill", task: "x" } }]),
      () => textStep("Hand-over: scored with risk-scoring."),
    ], runnerSeen) as never,
    specialistModel: scriptedModel([], []) as never,
  }, { actorId: "alice", sessionId, message: "Review it with my skill.", skill: loaded });

  assert.deepEqual(result.skill?.ran, [{ name: "smart-review", version: 1, depth: 1 }, { name: "risk-scoring", version: 1, depth: 2 }]);
  assert.ok(runnerSeen[1]!.includes("You were called by another skill"), "the used skill runs in its own context");
  assert.ok(runnerSeen[3]!.includes("Clause 1.1: low risk."), "its hand-over comes back to the calling skill");
  assert.ok(runnerSeen[4]!.includes("is not one of the skills this skill uses"), "an undeclared skill cannot be called");
  assert.deepEqual(result.skill?.phases.map(p => p.skill), ["risk-scoring"]);
});

test("the budget is one for the whole run: when it is used up the runner is stopped and the reader is told", async () => {
  const { store, sessionId, assessor, catalog } = await setup();
  const { loaded } = await loadSkills({ name: "smart-review" });
  const before = process.env.ANALYSIS_SKILL_MAX_STEPS;
  process.env.ANALYSIS_SKILL_MAX_STEPS = "2";
  try {
    const result = await runLeadAgent({ store, catalog, assessor,
      leadModel: scriptedModel([() => toolStep([{ name: "run_skill", args: { task: "Review it." } }]), () => textStep("Partly done.")], []) as never,
      skillModel: scriptedModel(Array.from({ length: 6 }, (_, i) => () => toolStep([{ name: "phase", args: { name: `Step ${i}`, status: "started" } }])), []) as never,
      specialistModel: scriptedModel([], []) as never,
    }, { actorId: "alice", sessionId, message: "Review it with my skill.", skill: loaded });
    assert.ok(result.skill!.phases.length <= 2, `at most 2 runner steps, got ${result.skill!.phases.length}`);
    assert.notEqual(result.skill!.stopReason, "finished");
  } finally {
    if (before === undefined) delete process.env.ANALYSIS_SKILL_MAX_STEPS; else process.env.ANALYSIS_SKILL_MAX_STEPS = before;
  }
});

test("app: the picked skill is loaded for the turn; a skill that cannot be used is reported, not silently skipped", async () => {
  const { runAnalysisTurn } = await import("../app/analysis-turn.js");
  const { loaded } = await loadSkills({ name: "smart-review" });
  const { assessor, catalog } = await setup();
  const make = (seen: string[], offered: string[][], loadSkill: (u: string, id: string) => Promise<typeof loaded>) => ({
    store: new InMemoryAnalysisStore(), catalog, assessor,
    leadModel: scriptedModel([() => textStep("ok")], seen, offered) as never, specialistModel: scriptedModel([], []) as never,
    loadFile: async () => null, extract: async () => ({ text: "" }), loadSkill,
  });
  const seen: string[] = [], offered: string[][] = [];
  await runAnalysisTurn(make(seen, offered, async (_u, id) => { assert.equal(id, loaded.root.skillId); return loaded; }),
    "alice", { instruction: "Review it.", skillId: loaded.root.skillId });
  assert.ok(offered[0]!.includes("run_skill"));

  const seen2: string[] = [], offered2: string[][] = [];
  await runAnalysisTurn(make(seen2, offered2, async () => { throw new Error("This skill has no approved version yet"); }),
    "alice", { instruction: "Review it.", skillId: "skill-x" });
  assert.ok(!offered2[0]!.includes("run_skill"));
  assert.ok(seen2[0]!.includes("cannot be used: This skill has no approved version yet"));
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { PLAYBOOK_READER_PROMPT } from "../prompts/playbook-reader.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import { SkillService } from "../skills/user/service.js";
import { InMemorySkillStore } from "../skills/user/store.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { scriptedModel, textStep, toolStep, verifierAgrees } from "./helpers.js";

const RULE = "Termination notice: at least 60 days is preferred; 30 days is an acceptable fallback; less than 30 days must be changed.";
const files = [
  { path: "smart-review/SKILL.md", content: "---\nname: smart-review\ndescription: Reviews an agreement against its rules.\nmetadata:\n" +
    "  outcomes:\n    preferred: ACCEPTED_PREFERRED\n    fallback: ACCEPTED_FALLBACK\n    unacceptable: REDLINED\n---\n" +
    "# Phases\n1. Audit every clause against the rules in references/rules.md.\n2. Report: an executive summary first, then a cover note.\n" },
  { path: "smart-review/references/rules.md", content: `# Rules\n${RULE}\n` },
];
const blockOf = (prompt: string, words: string) => new RegExp(`\\[(b\\d+)[^\\]]*\\][^\\n]*${words}`).exec(prompt)?.[1] ?? "b1";

/** The playbook reader returns the real rule and one the skill never wrote. */
const reader: ModelCall = async ({ system, prompt }) => {
  assert.equal(system, PLAYBOOK_READER_PROMPT);
  return { inputTokens: 10, outputTokens: 10, text: JSON.stringify({ title: "Rules", appliesTo: [], positions: [
    { topic: "Termination notice", preferred: "60 days", fallback: "30 days", unacceptable: "less than 30 days",
      quotes: [{ blockId: blockOf(prompt, "Termination notice"), text: "at least 60 days is preferred" }], checklist: [], relatedLaw: [] },
    { topic: "Invented cap", preferred: "Liability capped at fees", fallback: null, unacceptable: null,
      quotes: [{ blockId: "b1", text: "Liability is capped at the fees paid" }], checklist: [], relatedLaw: [] },
  ] }) };
};

async function approvedSkill() {
  const service = new SkillService(new InMemorySkillStore());
  const me = { userId: "alice", isAdmin: false };
  const { version } = await service.upload(me, files);
  const read = await service.extractRules(me, version.skillId, 1, reader);
  await service.approve(me, version.skillId, 1);
  return { service, me, version, rulebook: read.version.rulebook! };
}

test("a skill's rules are read once into a rulebook: each rule must quote the skill, drafts only, and a copy keeps them", async () => {
  const { service, me, version, rulebook } = await approvedSkill();
  assert.equal(rulebook.positions, 1);
  assert.deepEqual(rulebook.extraction.positions.map(p => p.topic), ["Termination notice"]);
  assert.deepEqual(rulebook.rejected.map(r => r.topic), ["Invented cap"], "a rule the skill never wrote is dropped");
  await assert.rejects(service.extractRules(me, version.skillId, 1, reader), /only be read for a draft/);
  const copy = await service.copy({ userId: "bob", isAdmin: false }, version.skillId).catch(() => null);
  assert.equal(copy, null, "bob cannot see alice's personal skill");
  const admin = { userId: "root", isAdmin: true };
  const { version: def } = await service.upload(admin, files, "default");
  await service.extractRules(admin, def.skillId, 1, reader);
  await service.approve(admin, def.skillId, 1);
  const copied = await service.copy({ userId: "bob", isAdmin: false }, def.skillId);
  assert.equal(copied.rulebook?.positions, 1, "same text, same rules: the copy keeps the rulebook");
});

test("a run uses the skill's rulebook as the playbook; the audit trail uses the skill's own outcome words; sources and the skill reach the answer", async () => {
  const { service, me, version } = await approvedSkill();
  const loaded = await service.forRun(me, version.skillId);
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({ id: "d1", sessionId, name: "agreement.pdf", order: 1,
    text: "1. Term\n1.1 Either party may end this agreement on 30 days' notice.\n" }));
  const assessorPrompts: string[] = [];
  const assessor: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) return verifierAgrees(prompt);
    if (!prompt.includes("# Requirements")) return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ documentType: "agreement", title: null,
      summary: "An agreement.", parties: [], governingLaw: null, regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false }) };
    assessorPrompts.push(prompt);
    const ids = [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: ids.map(id => ({ elementId: id, status: "partial", asks: "content",
      position: "fallback", reasoning: "30 days: the fallback, not the preferred 60.", quotes: [{ blockId: blockOf(prompt, "Either party"), text: "on 30 days' notice" }] })) }) };
  };
  const runnerSeen: string[] = [], writerSeen: string[] = [];
  const rulebookId = `skillrules-${version.skillId.replace(/^skill-/, "").slice(0, 8)}-v1`;
  const result = await runLeadAgent({ store, catalog: new InMemoryRuleCatalog([], {}), assessor,
    leadModel: scriptedModel([() => toolStep([{ name: "run_skill", args: { task: "Review it." } }]), () => textStep("Notice clause: fallback.")], []) as never,
    skillModel: scriptedModel([
      () => toolStep([{ name: "run_compliance_check", args: { documents: [{ docId: "d1" }], playbookDocId: rulebookId, confirmScope: false } }]),
      () => textStep("Hand-over: clause 1.1 is at the fallback position. Deliverables: executive summary, then a cover note."),
    ], runnerSeen) as never,
    specialistModel: scriptedModel([() => toolStep([{ name: "assess_batches", args: { batchKeys: [`playbook:${rulebookId}#1`] } }]), () => textStep("Done.")], []) as never,
    writerModel: scriptedModel([() => textStep("Executive summary: the notice clause sits at the fallback position (30 days).")], writerSeen) as never,
  }, { actorId: "alice", sessionId, message: "Review this agreement with my skill.", skill: loaded });

  assert.ok(runnerSeen[0]!.includes(rulebookId) && runnerSeen[0]!.includes("ACCEPTED_FALLBACK"), "the runner is told about the rulebook and the skill's words");
  assert.match(assessorPrompts[0]!, /Termination notice/);
  const ledger = await store.listLedger(sessionId);
  assert.equal(ledger[0]!.position, "fallback");

  const trail = result.auditTrail!;
  assert.deepEqual(trail.skill, { name: "smart-review", version: 1 });
  assert.equal(trail.entries.length, 1);
  assert.equal(trail.entries[0]!.outcome, "ACCEPTED_FALLBACK");
  assert.equal(trail.entries[0]!.severity, "medium");
  assert.deepEqual(trail.entries[0]!.quotes, [{ document: "agreement.pdf", text: "on 30 days' notice" }]);

  assert.match(result.text, /\*\*Sources used\*\*\n- agreement\.pdf \(the document reviewed\)\n- Rules of the skill "smart-review"/);
  assert.ok(writerSeen[0]!.includes("The user picked the skill \\\"smart-review\\\""), "the writer gets the skill as the user's chosen format");
  assert.ok(writerSeen[0]!.includes("an executive summary first, then a cover note"));
  assert.ok(!result.text.includes("references/"), "no skill file names reach the reader");
  const meta = (await store.listMessages(sessionId, 5)).at(-1)!.meta!;
  assert.equal(meta.auditTrail?.entries.length, 1, "the audit trail is kept with the answer");
  assert.equal(meta.auditTrail?.summary.totalFindings, 1);
  assert.equal(meta.auditTrail?.summary.totalChanges, 0);
  assert.equal(meta.auditTrail?.entries[0]!.escalationRequired, false);
});

test("multi-file custom skills let the writer load reporting references, pass full redlines with exact counts, and reconcile unlinked changes in auditTrail", async () => {
  const service = new SkillService(new InMemorySkillStore());
  const me = { userId: "alice", isAdmin: false };
  const { version } = await service.upload(me, [
    {
      path: "full-review/SKILL.md",
      content: "---\nname: full-review\ndescription: Reviews and redlines an agreement.\n---\n# Output\nFollow references/reporting-schema.md and references/checklists.md.\n",
    },
    { path: "full-review/references/reporting-schema.md", content: "# Schema\nInclude required JSON fields.\n" },
    { path: "full-review/references/checklists.md", content: "# Checklists\nInclude action checklist.\n" },
  ]);
  await service.approve(me, version.skillId, 1);
  const loaded = await service.forRun(me, version.skillId);
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument(buildDocument({
    id: "d1",
    sessionId,
    name: "contract.pdf",
    order: 1,
    text: "1. Term\n1.1 Either party may end this agreement on 30 days' notice.\n",
  }));
  const longInsert = "on 60 days' prior written notice delivered to the other party's legal department, " +
    "provided that any accrued payment obligations and confidentiality commitments continue in effect " +
    "following termination, and neither party waives any remedies available at law or in equity for " +
    "material breach occurring prior to the effective date of termination (verified tail wording)";
  assert.ok(longInsert.length > 320, "exceeds the old 300-char truncation cap");

  const assessor: ModelCall = async () => ({
    inputTokens: 1,
    outputTokens: 1,
    text: JSON.stringify({
      documentType: "agreement",
      title: null,
      summary: "An agreement.",
      parties: [],
      governingLaw: null,
      regimeSignals: [],
      activities: [],
      externalReferences: [],
      language: "en",
      isPlaybook: false,
    }),
  });
  const writerSeen: string[] = [];
  const result = await runLeadAgent({
    store,
    catalog: new InMemoryRuleCatalog([], {}),
    assessor,
    leadModel: scriptedModel([
      () => toolStep([{ name: "run_skill", args: { task: "Review and mark up." } }]),
      () => textStep("Drafted 1 change to clause 1.1."),
    ], []) as never,
    skillModel: scriptedModel([
      () => toolStep([{ name: "propose_redline", args: { docId: "d1", clauseRef: "1.1", deleteText: "on 30 days' notice", insertText: longInsert, reason: "Extend termination notice window" } }]),
      () => textStep("Done: 1 change proposed."),
    ], []) as never,
    specialistModel: scriptedModel([], []) as never,
    writerModel: scriptedModel([
      () => toolStep([{ name: "load_skill", args: { id: "picked-skill-full-review" } }]),
      () => toolStep([{ name: "load_skill", args: { id: "full-review/reporting-schema.md" } }]),
      () => toolStep([{ name: "load_skill", args: { id: "full-review/checklists.md" } }]),
      () => textStep("Final report following schema and checklists (1 proposed change)."),
    ], writerSeen) as never,
  }, { actorId: "alice", sessionId, message: "Review this agreement.", skill: loaded });

  assert.deepEqual(result.writer?.skills, [
    "picked-skill-full-review",
    "full-review/reporting-schema.md",
    "full-review/checklists.md",
  ], "writer loads main skill plus multiple reporting references without hitting the 2-load cap");
  assert.ok(writerSeen[0]!.includes("EXACT COUNT: 1 proposed change"), "writer receives exact redline count");
  assert.ok(writerSeen[0]!.includes("verified tail wording"), "long insertText is not truncated at 300 chars");
  assert.equal(result.auditTrail?.summary.totalChanges, 1);
  assert.equal(result.auditTrail?.unlinkedChanges.length, 1, "drafting-only changes are reconciled in auditTrail");
  assert.equal(result.auditTrail?.unlinkedChanges[0]!.clause, "1.1");
});

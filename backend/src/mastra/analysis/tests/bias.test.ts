import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { ASSESSOR_PROMPT, VERIFIER_PROMPT } from "../prompts/assessor.js";
import { complianceAgentPrompt } from "../prompts/compliance-agent.js";
import { LOCATOR_PROMPT } from "../prompts/locator.js";
import { AssessorOutputSchema, LocatorOutputSchema, VerifierOutputSchema } from "../schemas/assessment.js";
import { BriefSchema } from "../schemas/brief.js";
import { DocumentProfileSchema } from "../schemas/document.js";
import { allTools } from "./helpers.js";
import { leadAgentPrompt } from "../prompts/lead-agent.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import { PLAYBOOK_READER_PROMPT } from "../prompts/playbook-reader.js";
import { PlaybookExtractionSchema } from "../schemas/playbook.js";
import { buildDocument } from "../utils/build-document.js";
import { writerPrompt } from "../prompts/writer.js";
import { PRESENTATION_SKILLS } from "../skills/presentation/index.js";
import { RUNNER_RULES } from "../specialists/skill/runner-prompt.js";
import { COMPACTION_SYSTEM_PROMPT, SKILL_CHECKPOINT_PROMPT } from "../prompts/compaction.js";
import { STANDARD_GENERATOR_PROMPT } from "../prompts/standard-generator.js";
import { issueSpotterPrompt } from "../prompts/issue-spotter.js";
import { createIssueTools } from "../tools/issue-tools.js";
import { SessionMemoryStructuredSchema, SkillCheckpointSchema } from "../utils/compaction.js";

/**
 * R1: everything a model reads from code — prompts, tool descriptions, schema descriptions — is domain-neutral. The
 * system checks any legal document against any law; words from one law or one document type steer every request
 * towards that case (found in the 2026-11-30 review: "senior data-protection lawyer", "data-protection laws").
 * Laws and document types belong in the KB and the user's request, never in code.
 */
const DOMAIN_WORDS = /\b(GDPR|CCPA|CPRA|DPDPA|HIPAA|SCCs?|DPAs?|NDAs?|MSAs?|BAAs?)\b|data[- ]protection|personal data|data subjects?|sub-?processors?|\bprocessors?\b|\bcontrollers?\b/i;

function texts(): [string, string][] {
  const brief = BriefSchema.parse({ task: "compliance", documents: [{ docId: "d1" }], verbatim: "check it" });
  const out: [string, string][] = [["ASSESSOR_PROMPT", ASSESSOR_PROMPT], ["VERIFIER_PROMPT", VERIFIER_PROMPT], ["LOCATOR_PROMPT", LOCATOR_PROMPT],
    ["compliance agent prompt", complianceAgentPrompt(brief, [{ id: "d1", name: "file.pdf", role: "subject", type: null, whatIf: false }])],
    ["lead agent prompt", leadAgentPrompt([buildDocument({ id: "d1", sessionId: "s", name: "file.pdf", order: 1, text: "1. Terms\n1.1 Text." })])],
    ["PROFILER_PROMPT", PROFILER_PROMPT], ["PLAYBOOK_READER_PROMPT", PLAYBOOK_READER_PROMPT], ["RUNNER_RULES", RUNNER_RULES],
    ["writer prompt", writerPrompt(PRESENTATION_SKILLS)],
    ["lead agent prompt (with writer)", leadAgentPrompt([], [], [], { writer: true })],
    ["COMPACTION_SYSTEM_PROMPT", COMPACTION_SYSTEM_PROMPT],
    ["SKILL_CHECKPOINT_PROMPT", SKILL_CHECKPOINT_PROMPT],
    ["STANDARD_GENERATOR_PROMPT", STANDARD_GENERATOR_PROMPT],
    ["issue spotter prompt", issueSpotterPrompt({ documentName: "file.pdf", side: null, standardTitle: "x", gradedTopics: [], maxIssues: 8 })],
    ...Object.entries(createIssueTools({} as never)).flatMap(([id, t]) => [[`tool ${id}`, t.description ?? ""],
      [`tool ${id} input`, JSON.stringify(z.toJSONSchema(t.inputSchema as z.ZodType))]] as [string, string][]),
    ...PRESENTATION_SKILLS.map(s => [`skill ${s.id}`, `${s.whenToUse} ${s.whenNotToUse ?? ""} ${s.body}`] as [string, string])];
  for (const [name, schema] of Object.entries({ BriefSchema, DocumentProfileSchema, AssessorOutputSchema, VerifierOutputSchema,
    LocatorOutputSchema, PlaybookExtractionSchema, SessionMemoryStructuredSchema, SkillCheckpointSchema }))
    out.push([name, JSON.stringify(z.toJSONSchema(schema as z.ZodType))]);
  for (const [id, tool] of Object.entries(allTools())) {
    out.push([`tool ${id}`, tool.description ?? ""]);
    out.push([`tool ${id} input`, JSON.stringify(z.toJSONSchema(tool.inputSchema as z.ZodType))]);
  }
  return out;
}

test("R1: prompts, tool descriptions and schemas name no particular law or document type", () => {
  const found = texts().map(([name, text]) => [name, DOMAIN_WORDS.exec(text)?.[0]] as const).filter(([, word]) => word);
  assert.deepEqual(found, [], `domain words in: ${found.map(([n, w]) => `${n} ("${w}")`).join(", ")}`);
});

test("R1: the guard itself catches the wording that was there before", () => {
  assert.match("You are a senior data-protection lawyer", DOMAIN_WORDS);
  assert.match("Explicit signs of which data-protection laws the document is written for", DOMAIN_WORDS);
  assert.match("e.g. the customer instead of the processor", DOMAIN_WORDS);
  assert.doesNotMatch("A promise by a party the requirement does not bind", DOMAIN_WORDS);
});

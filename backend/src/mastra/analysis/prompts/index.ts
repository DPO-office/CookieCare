/**
 * Central prompt registry for the Mastra legal analysis engine.
 * Every agent and specialist prompt lives under `prompts/` with 1-to-1 naming.
 */

export { ASSESSOR_PROMPT, VERIFIER_PROMPT } from "./assessor.js";
export { COMPACTION_SYSTEM_PROMPT, SKILL_CHECKPOINT_PROMPT } from "./compaction.js";
export { complianceAgentPrompt } from "./compliance-agent.js";
export { issueSpotterPrompt } from "./issue-spotter.js";
export { leadAgentPrompt } from "./lead-agent.js";
export { LOCATOR_PROMPT } from "./locator.js";
export { PLAYBOOK_READER_PROMPT } from "./playbook-reader.js";
export { PROFILER_PROMPT } from "./profiler.js";
export { RUNNER_RULES, skillRunnerPrompt, type RunnerExtras } from "./skill-runner.js";
export { STANDARD_GENERATOR_PROMPT } from "./standard-generator.js";
export { writerPrompt } from "./writer.js";

import { ASSESSOR_PROMPT, VERIFIER_PROMPT } from "./assessor.js";
import { COMPACTION_SYSTEM_PROMPT, SKILL_CHECKPOINT_PROMPT } from "./compaction.js";
import { LOCATOR_PROMPT } from "./locator.js";
import { PLAYBOOK_READER_PROMPT } from "./playbook-reader.js";
import { PROFILER_PROMPT } from "./profiler.js";
import { STANDARD_GENERATOR_PROMPT } from "./standard-generator.js";

/** Runtime-overridable static system prompts (for A/B evaluations or tenant customization). */
export interface AnalysisPromptBundle {
  assessor: string;
  verifier: string;
  locator: string;
  profiler: string;
  playbookReader: string;
  standardGenerator: string;
  compaction: string;
  skillCheckpoint: string;
}

export function getAnalysisPromptDefaults(): AnalysisPromptBundle {
  return {
    assessor: ASSESSOR_PROMPT,
    verifier: VERIFIER_PROMPT,
    locator: LOCATOR_PROMPT,
    profiler: PROFILER_PROMPT,
    playbookReader: PLAYBOOK_READER_PROMPT,
    standardGenerator: STANDARD_GENERATOR_PROMPT,
    compaction: COMPACTION_SYSTEM_PROMPT,
    skillCheckpoint: SKILL_CHECKPOINT_PROMPT,
  };
}

export function resolveAnalysisPromptBundle(overrides?: Partial<AnalysisPromptBundle>): AnalysisPromptBundle {
  const defaults = getAnalysisPromptDefaults();
  if (!overrides) return defaults;
  return {
    assessor: overrides.assessor?.trim() || defaults.assessor,
    verifier: overrides.verifier?.trim() || defaults.verifier,
    locator: overrides.locator?.trim() || defaults.locator,
    profiler: overrides.profiler?.trim() || defaults.profiler,
    playbookReader: overrides.playbookReader?.trim() || defaults.playbookReader,
    standardGenerator: overrides.standardGenerator?.trim() || defaults.standardGenerator,
    compaction: overrides.compaction?.trim() || defaults.compaction,
    skillCheckpoint: overrides.skillCheckpoint?.trim() || defaults.skillCheckpoint,
  };
}

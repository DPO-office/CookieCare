/**
 * User-uploaded skills: a SKILL.md package (instructions + reference files) that says HOW a piece of legal work is done.
 * A skill steers method, order, tone and deliverable format; it never changes the harness rules (quote checks,
 * recorded verdicts, tenant boundaries, budgets). See ~/.claude/plans/skill-engine.md.
 */

/** Personal: one user's own skill. Default: shipped for everyone, managed by admins. */
export type SkillScope = "personal" | "default";
/** Only an approved version can run. A retired version stays readable for the answers that used it. */
export type SkillVersionStatus = "draft" | "approved" | "retired";

export interface SkillFile {
  /** Path inside the package: "SKILL.md", "references/decision-logic.md". */
  path: string;
  content: string;
  /** "instructions" (SKILL.md), "reference" (read on demand), "unsupported" (stored, never run or read: scripts, assets). */
  role: "instructions" | "reference" | "unsupported";
}

/** Something in the skill that needs a person's attention before it may run. */
export interface SkillFlag {
  id: string;
  file: string;
  line: number;
  /** The words that raised it. */
  excerpt: string;
  /** "blocked": can never be approved (tries to switch off our checks, reveal prompts, reach other users' data).
   *  "review": approval needs the user to accept it. "unsupported": a step we have no tool for (shown, not blocking). */
  severity: "blocked" | "review" | "unsupported";
  reason: string;
  accepted?: boolean;
}

/** Another skill this one uses, pinned to an exact version at approval. */
export interface SkillUse { name: string; skillId?: string; version?: number }

export interface SkillVersion {
  skillId: string;
  version: number;
  name: string;
  description: string;
  scope: SkillScope;
  /** Null for default skills. */
  ownerUserId: string | null;
  status: SkillVersionStatus;
  files: SkillFile[];
  /** The SKILL.md body (frontmatter removed): what the skill runner is given as its instructions. */
  instructions: string;
  metadata: Record<string, unknown>;
  uses: SkillUse[];
  flags: SkillFlag[];
  /** Total characters of instructions + references in this package. */
  size: number;
  sha256: string;
  createdAt: string;
  createdBy: string;
  approvedAt?: string;
  approvedBy?: string;
  /** Set at approval: the whole chain this version runs with (itself first). */
  chain?: { skillId: string; version: number; name: string; size: number }[];
  /** Set when this version was copied from a default skill. */
  copiedFrom?: { skillId: string; version: number };
  /** The skill's own decision rules, read once and checked against its text (rulebook.ts); reviewed before approval. */
  rulebook?: import("./rulebook.js").SkillRulebook;
}

export interface SkillSummary {
  skillId: string;
  name: string;
  description: string;
  scope: SkillScope;
  ownerUserId: string | null;
  latestVersion: number;
  /** The newest approved version, if any: the one a run uses. */
  activeVersion: number | null;
  latestStatus: SkillVersionStatus;
  updatedAt: string;
}

/** Limits on one package and on a whole chain (a chain counts as one skill, so splitting a big skill gains nothing). */
export const SKILL_PACKAGE_LIMITS = {
  /** Instructions + references, in characters, for one package AND for a whole chain. */
  maxChars: 1_000_000,
  maxSkillMdChars: 200_000,
  maxReferenceChars: 500_000,
  maxFiles: 100,
  maxChainDepth: 3,
  maxChainSkills: 5,
} as const;

import type { AnalysisDocument } from "../../schemas/document.js";
import type { PlaybookExtraction } from "../../schemas/playbook.js";
import type { ModelCall } from "../../utils/assess.js";
import { buildDocument } from "../../utils/build-document.js";
import { playbookToCards, readPlaybook } from "../../utils/playbook.js";
import type { SkillVersion } from "./types.js";

/**
 * A skill's own decision rules as a rulebook: the rules it writes down (what is preferred, what is an acceptable
 * fallback, what must change) read ONCE per version by the existing playbook reader, every rule quoting the skill's
 * own words (checked by code). At run time the rulebook is a playbook document of the session, so the checker gives
 * each clause a position, and the skill's gates are those positions. Used when the user brings no playbook of their own.
 */
export interface SkillRulebook {
  /** The exact text the rules were read from (instructions + reference files), so the run rebuilds the same document. */
  text: string;
  extraction: PlaybookExtraction;
  /** Rules dropped because none of their quotes are in the skill. */
  rejected: { topic: string; reason: string }[];
  positions: number;
  extractedAt: string;
}

/** The skill's position names for what the checker records (from frontmatter `metadata.outcomes`, else plain words). */
export type OutcomeLabels = Record<"preferred" | "fallback" | "unacceptable" | "not_covered", string>;
export const DEFAULT_OUTCOMES: OutcomeLabels = {
  preferred: "Accepted (preferred position)", fallback: "Accepted (fallback position)",
  unacceptable: "Change required", not_covered: "Not covered by the rules",
};

export function outcomeLabels(version: Pick<SkillVersion, "metadata">): OutcomeLabels {
  const given = ((version.metadata?.metadata as Record<string, unknown> | undefined)?.outcomes ?? {}) as Record<string, unknown>;
  const pick = (k: keyof OutcomeLabels) => typeof given[k] === "string" && String(given[k]).trim() ? String(given[k]).trim().slice(0, 60) : DEFAULT_OUTCOMES[k];
  return { preferred: pick("preferred"), fallback: pick("fallback"), unacceptable: pick("unacceptable"), not_covered: pick("not_covered") };
}

/** The skill's readable text as one document: SKILL.md's instructions, then each reference file under its own heading. */
export function rulebookText(version: Pick<SkillVersion, "instructions" | "files">): string {
  const refs = version.files.filter(f => f.role === "reference");
  return [version.instructions.trim(), ...refs.map(f => `# ${f.path.replace(/^references\//, "")}\n${f.content.trim()}`)].join("\n\n") + "\n";
}

const docId = (v: Pick<SkillVersion, "skillId" | "version">) => `skillrules-${v.skillId.replace(/^skill-/, "").slice(0, 8)}-v${v.version}`;

/** The rulebook as a session document, with its rules already read (the run never pays to read them again). */
export function rulebookDocument(version: SkillVersion, sessionId: string, order: number): AnalysisDocument | null {
  if (!version.rulebook) return null;
  const doc = buildDocument({ id: docId(version), sessionId, name: `Rules of the skill "${version.name}"`, order, text: version.rulebook.text });
  doc.playbook = version.rulebook.extraction;
  doc.profile = { documentType: "skill rulebook", title: `Rules of the skill "${version.name}"`, summary: "The decision rules of a skill the user picked.",
    parties: [], governingLaw: null, regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: true } as AnalysisDocument["profile"];
  return doc;
}

/** Reads the skill's rules (one model call) and checks every rule's quotes against the skill's own text. */
export async function extractSkillRules(call: ModelCall, version: SkillVersion): Promise<{ rulebook: SkillRulebook; usage: { inputTokens: number; outputTokens: number } }> {
  const text = rulebookText(version);
  const doc = buildDocument({ id: docId(version), sessionId: "skill", name: `Rules of the skill "${version.name}"`, order: 1, text });
  const { extraction, usage } = await readPlaybook(call, doc);
  const { cards, rejected } = playbookToCards(doc, extraction);
  const kept = new Set(cards.map(c => c.title));
  return { rulebook: { text, extraction: { ...extraction, positions: extraction.positions.filter(p => kept.has(p.topic)) }, rejected,
    positions: cards.length, extractedAt: new Date().toISOString() }, usage };
}

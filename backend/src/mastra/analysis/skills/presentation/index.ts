import { join } from "node:path";
import { parseSkillPackage } from "../user/parse.js";
import { readSkillFolder, skillFolders, skillsRoot } from "../skill-files.js";

/**
 * Presentation skills: how to weigh, order and shape one kind of content for its reader. Reasoning, never a layout
 * to fill in: a skill that turns into a template has failed (the same request type must still produce different
 * shapes for different content). Each is a folder here with a SKILL.md (frontmatter: name, description = when to use,
 * metadata.when_not_to_use, metadata.order) and optional references/*.md (worked examples, longer guidance), read
 * by the same package parser as users' skills. Several draw on the Apache-2.0 legal skills in
 * anthropics/knowledge-work-plugins (see NOTICE.md).
 */
export interface PresentationSkill {
  id: string;
  /** One line: the requests this skill fits. */
  whenToUse: string;
  whenNotToUse?: string;
  body: string;
  /** Uploaded by the user or their firm; followed before the writer's own judgement. */
  custom?: boolean;
}

/** One presentation skill folder: the SKILL.md body, then each reference file under its own heading. */
export function loadPresentationSkill(folder: string): PresentationSkill & { order: number } {
  const pkg = parseSkillPackage(readSkillFolder(folder));
  const meta = (pkg.metadata.metadata ?? {}) as Record<string, unknown>;
  const refs = pkg.files.filter(f => f.role === "reference").map(f => `\n\n## ${f.path.replace(/^references\//, "").replace(/\.md$/, "")}\n${f.content.trim()}`);
  return { id: pkg.name, whenToUse: pkg.description, ...(typeof meta.when_not_to_use === "string" ? { whenNotToUse: meta.when_not_to_use } : {}),
    body: pkg.instructions.trim() + refs.join(""), order: Number(meta.order ?? 99) };
}

export function loadPresentationSkills(dir = join(skillsRoot(), "presentation")): PresentationSkill[] {
  return skillFolders(dir).map(loadPresentationSkill).sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map(({ order: _order, ...skill }) => skill);
}

export const PRESENTATION_SKILLS: PresentationSkill[] = loadPresentationSkills();

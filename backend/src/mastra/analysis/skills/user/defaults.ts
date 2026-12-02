import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSkillPackage } from "./parse.js";
import { sha } from "./service.js";
import type { SkillService } from "./service.js";
import type { SkillStore } from "./store.js";

/** Default skills ship in this folder, one sub-folder per skill (each with its SKILL.md). */
export const DEFAULT_SKILLS_DIR = fileURLToPath(new URL("../defaults/", import.meta.url));

const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

/**
 * Makes every shipped default skill available, approved, at its current content. A folder whose content is unchanged
 * is skipped; a changed one becomes a new approved version (earlier answers keep pointing at the version they used).
 * A shipped skill with a blocked flag is a bug in our own content and fails loudly.
 */
export async function seedDefaultSkills(service: SkillService, store: SkillStore, dir = DEFAULT_SKILLS_DIR): Promise<string[]> {
  let folders: string[];
  try { folders = readdirSync(dir).map(f => join(dir, f)).filter(p => statSync(p).isDirectory()); } catch { return []; }
  const system = { userId: "system", isAdmin: true };
  const seeded: string[] = [];
  for (const folder of folders) {
    const files = walk(folder).map(p => ({ path: relative(folder, p), content: readFileSync(p) }));
    if (!files.some(f => /(^|[\\/])SKILL\.md$/i.test(f.path))) continue;
    const parsed = parseSkillPackage(files);
    const existing = await store.findSkill("default", null, parsed.name);
    const approved = existing ? (await store.listVersions(existing.skillId)).filter(v => v.status === "approved") : [];
    if (approved.some(v => v.sha256 === sha(parsed))) continue;
    const { version } = await service.upload(system, files, "default");
    await service.approve(system, version.skillId, version.version, version.flags.filter(f => f.severity === "review").map(f => f.id));
    seeded.push(parsed.name);
  }
  return seeded;
}

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where the skills folder is. The server runs as one bundled file (esbuild server.ts → server.js), where
 * import.meta.url points at the bundle, not at this folder; tests and scripts run the sources directly. So: an explicit
 * ANALYSIS_SKILLS_DIR, then the folder next to this file, then the source folder under the working directory.
 */
export function skillsRoot(): string {
  const candidates = [
    process.env.ANALYSIS_SKILLS_DIR,
    fileURLToPath(new URL("./", import.meta.url)),
    // Bundled server: the build copies this folder to dist/analysis-skills.
    fileURLToPath(new URL("./analysis-skills/", import.meta.url)),
    join(process.cwd(), "src/mastra/analysis/skills"),
    join(process.cwd(), "backend/src/mastra/analysis/skills"),
  ].filter((d): d is string => !!d);
  const found = candidates.find(d => existsSync(join(d, "presentation")));
  if (!found) throw new Error(`Skills folder not found (looked in: ${candidates.join(", ")}). Set ANALYSIS_SKILLS_DIR.`);
  return found;
}

/** Every file of one skill folder, with its path inside the folder ("SKILL.md", "references/examples.md"). */
export function readSkillFolder(folder: string): { path: string; content: Buffer }[] {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap(f => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
  return walk(folder).map(p => ({ path: relative(folder, p).replace(/\\/g, "/"), content: readFileSync(p) }));
}

/** The skill folders directly inside a folder (each has its own SKILL.md). */
export function skillFolders(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map(f => join(dir, f)).filter(p => statSync(p).isDirectory() && existsSync(join(p, "SKILL.md")));
}

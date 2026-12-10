import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppInfo } from "../../tools/app-tools.js";

// From source this file sits in the connectors folder; in the bundled server the build copies it to
// dist/analysis-skills/connectors.
const here = path.dirname(fileURLToPath(import.meta.url));
const CONNECTORS_SKILLS_DIR = [here, path.join(here, "analysis-skills", "connectors")]
  .find((dir) => fs.existsSync(path.join(dir, "google-drive"))) ?? here;
const skillCache = new Map<string, string | null>();

function readConnectorSkill(slug: string): string | null {
  if (skillCache.has(slug)) return skillCache.get(slug)!;
  const candidate = path.join(CONNECTORS_SKILLS_DIR, slug, "SKILL.md");
  let text: string | null = null;
  try {
    if (fs.existsSync(candidate)) {
      text = fs.readFileSync(candidate, "utf8").trim() || null;
    }
  } catch {
    text = null;
  }
  skillCache.set(slug, text);
  return text;
}

const toSlug = (name: string) =>
  name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Loads per-connector workflow skills on demand — only for connectors that are actually active
 * in this turn, so prompts stay lean when no connectors are used.
 */
export function connectorSkillNotes(input: { driveConnected: boolean; apps: AppInfo[] }): string[] {
  const notes: string[] = [];
  if (input.driveConnected) {
    const driveSkill = readConnectorSkill("google-drive");
    if (driveSkill) notes.push(driveSkill);
  }
  if (input.apps.length > 0) {
    const mcpSkill = readConnectorSkill("mcp-app");
    if (mcpSkill) notes.push(mcpSkill);
    const seen = new Set<string>(["google-drive", "mcp-app"]);
    for (const app of input.apps) {
      const slug = toSlug(app.name);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const custom = readConnectorSkill(slug);
      if (custom) notes.push(custom);
    }
  }
  return notes;
}

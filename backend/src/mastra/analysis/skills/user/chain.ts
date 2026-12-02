import type { SkillVersion } from "./types.js";
import { SKILL_PACKAGE_LIMITS } from "./types.js";

export type ChainEntry = NonNullable<SkillVersion["chain"]>[number];

/**
 * The whole chain a skill version runs with: itself, then every skill it uses, depth first, each pinned to an exact
 * approved version. The chain counts as one skill for the limits, so splitting one big skill into several small ones
 * gains nothing. Loops, unknown or unapproved skills, and skills the user cannot see are errors.
 *
 * `findUsed(name)` returns the version a NEW pin should use (the user's own skill of that name before a default one,
 * newest approved). A used skill that is itself approved already has its own uses pinned, and those pins are kept.
 */
export async function resolveChain(root: SkillVersion, findUsed: (name: string) => Promise<SkillVersion | null>,
  getPinned: (skillId: string, version: number) => Promise<SkillVersion | null>): Promise<{ chain: ChainEntry[]; pins: SkillVersion["uses"]; problems: string[] }> {
  const problems: string[] = [];
  const chain: ChainEntry[] = [];
  const pins: SkillVersion["uses"] = [];
  const seen = new Set<string>();

  async function visit(version: SkillVersion, depth: number, path: string[], isRoot: boolean): Promise<void> {
    const key = version.skillId;
    if (path.includes(key)) { problems.push(`Loop: ${[...path, key].map(k => chainName(k)).join(" → ")}`); return; }
    if (depth > SKILL_PACKAGE_LIMITS.maxChainDepth) { problems.push(`The chain is deeper than ${SKILL_PACKAGE_LIMITS.maxChainDepth} levels at "${version.name}"`); return; }
    if (!seen.has(key)) {
      seen.add(key);
      chain.push({ skillId: version.skillId, version: version.version, name: version.name, size: version.size });
    }
    for (const use of version.uses) {
      let used: SkillVersion | null;
      if (isRoot) {
        used = await findUsed(use.name);
        if (!used) { problems.push(`"${use.name}" is not an approved skill you can use`); continue; }
        pins.push({ name: use.name, skillId: used.skillId, version: used.version });
      } else {
        used = use.skillId && use.version ? await getPinned(use.skillId, use.version) : null;
        if (!used) { problems.push(`"${version.name}" uses "${use.name}", which is no longer available`); continue; }
      }
      await visit(used, depth + 1, [...path, key], false);
    }
  }
  const names = new Map<string, string>();
  const chainName = (id: string) => names.get(id) ?? id;
  const remember = (v: SkillVersion) => { names.set(v.skillId, v.name); return v; };
  remember(root);
  const [find, pinned] = [findUsed, getPinned];
  findUsed = async (n: string) => { const v = await find(n); return v ? remember(v) : null; };
  getPinned = async (id: string, ver: number) => { const v = await pinned(id, ver); return v ? remember(v) : null; };

  await visit(root, 1, [], true);
  if (chain.length > SKILL_PACKAGE_LIMITS.maxChainSkills)
    problems.push(`The chain has ${chain.length} skills; at most ${SKILL_PACKAGE_LIMITS.maxChainSkills}`);
  const total = chain.reduce((n, c) => n + c.size, 0);
  if (total > SKILL_PACKAGE_LIMITS.maxChars)
    problems.push(`The chain is too large (${total} characters in all; at most ${SKILL_PACKAGE_LIMITS.maxChars}, the same as one skill)`);
  return { chain, pins, problems };
}

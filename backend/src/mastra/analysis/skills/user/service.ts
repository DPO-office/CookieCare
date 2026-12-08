import { createHash, randomUUID } from "node:crypto";
import type { ModelCall } from "../../utils/assess.js";
import { resolveChain } from "./chain.js";
import { extractSkillRules, rulebookText } from "./rulebook.js";
import { parseSkillPackage } from "./parse.js";
import type { UploadedSkillFile } from "./parse.js";
import { scanSkill } from "./safety.js";
import type { SkillStore } from "./store.js";
import type { SkillScope, SkillSummary, SkillVersion } from "./types.js";

export interface SkillActor { userId: string; isAdmin: boolean }

/** A request the actor may not make, or a version that cannot move to the asked state. */
export class SkillAccessError extends Error { readonly status = 404; }
export class SkillStateError extends Error {
  readonly status = 409;
  constructor(message: string, readonly problems: string[] = []) { super(message); }
}

export const sha = (version: Pick<SkillVersion, "files">) => createHash("sha256")
  .update(version.files.map(f => `${f.path}\u0000${f.content}`).sort().join("\u0001")).digest("hex");

/**
 * Personal skills: any user, for themselves only; they approve their own. Default skills: everyone can see and use
 * them; only admins upload, approve or delete them. Any visible skill can be copied into the user's own space.
 * A new upload of the same name by the same owner is a new version; versions never change once approved.
 */
export class SkillService {
  constructor(private readonly store: SkillStore, private readonly now = () => new Date().toISOString()) {}

  async list(actor: SkillActor): Promise<SkillSummary[]> {
    return this.store.listVisible(actor.userId);
  }

  private async visible(actor: SkillActor, skillId: string) {
    const skill = await this.store.getSkill(skillId);
    if (!skill || skill.deleted || !(skill.scope === "default" || skill.ownerUserId === actor.userId)) throw new SkillAccessError("Skill not found");
    return skill;
  }

  private async manageable(actor: SkillActor, skillId: string) {
    const skill = await this.visible(actor, skillId);
    if (skill.scope === "default" ? !actor.isAdmin : skill.ownerUserId !== actor.userId) throw new SkillAccessError("Skill not found");
    return skill;
  }

  async get(actor: SkillActor, skillId: string, version?: number) {
    const skill = await this.visible(actor, skillId);
    const versions = await this.store.listVersions(skillId);
    const wanted = version ?? Math.max(...versions.map(v => v.version));
    const found = versions.find(v => v.version === wanted);
    if (!found) throw new SkillAccessError("Version not found");
    return { skill, version: found, versions: versions.map(v => ({ version: v.version, status: v.status, createdAt: v.createdAt, approvedAt: v.approvedAt ?? null })),
      canManage: skill.scope === "default" ? actor.isAdmin : skill.ownerUserId === actor.userId };
  }

  /** Upload a package as a new draft version (a new skill if the owner has none with this name). */
  async upload(actor: SkillActor, files: UploadedSkillFile[], scope: SkillScope = "personal") {
    if (scope === "default" && !actor.isAdmin) throw new SkillAccessError("Only admins can add default skills");
    const parsed = parseSkillPackage(files);
    const ownerUserId = scope === "default" ? null : actor.userId;
    let skill = await this.store.findSkill(scope, ownerUserId, parsed.name);
    if (!skill) {
      skill = { skillId: `skill-${randomUUID()}`, name: parsed.name, scope, ownerUserId, deleted: false };
      await this.store.createSkill(skill);
    }
    const previous = await this.store.listVersions(skill.skillId);
    const version: SkillVersion = {
      skillId: skill.skillId, version: previous.length ? Math.max(...previous.map(v => v.version)) + 1 : 1,
      name: parsed.name, description: parsed.description, scope, ownerUserId, status: "draft",
      files: parsed.files, instructions: parsed.instructions, metadata: parsed.metadata, uses: parsed.uses,
      flags: scanSkill(parsed.files), size: parsed.size, sha256: "", createdAt: this.now(), createdBy: actor.userId,
    };
    version.sha256 = sha(version);
    await this.store.saveVersion(version);
    return { version, warnings: parsed.warnings };
  }

  /**
   * Approve a draft. Blocked flags can never be accepted; every review flag must be accepted by id. The skills it uses
   * are pinned to exact versions and the whole chain is checked against the limits.
   */
  async approve(actor: SkillActor, skillId: string, versionNo: number, acceptedFlagIds: string[] = []) {
    await this.manageable(actor, skillId);
    const version = await this.store.getVersion(skillId, versionNo);
    if (!version) throw new SkillAccessError("Version not found");
    if (version.status !== "draft") throw new SkillStateError(`Version ${versionNo} is ${version.status}, not a draft`);
    const blocked = version.flags.filter(f => f.severity === "blocked");
    if (blocked.length) throw new SkillStateError("This version contains instructions that can never be approved. Change them and upload again.",
      blocked.map(f => `${f.file}:${f.line} ${f.reason}`));
    const accepted = new Set(acceptedFlagIds);
    const open = version.flags.filter(f => f.severity === "review" && !accepted.has(f.id));
    if (open.length) throw new SkillStateError("Some points need your confirmation before approval.", open.map(f => `${f.file}:${f.line} ${f.reason}`));

    const { chain, pins, problems } = await resolveChain(version, name => this.findUsable(actor, name, skillId),
      (id, ver) => this.store.getVersion(id, ver).then(v => v?.status === "approved" ? v : null));
    if (problems.length) throw new SkillStateError("The skills this one uses cannot be resolved.", problems);

    const approved: SkillVersion = { ...version, status: "approved", uses: pins, chain,
      flags: version.flags.map(f => f.severity === "review" ? { ...f, accepted: true } : f),
      approvedAt: this.now(), approvedBy: actor.userId };
    await this.store.saveVersion(approved);
    return approved;
  }

  /** A skill this user may use by name: their own approved skill first, else an approved default skill. */
  private async findUsable(actor: SkillActor, name: string, excludeSkillId?: string): Promise<SkillVersion | null> {
    for (const [scope, owner] of [["personal", actor.userId], ["default", null]] as const) {
      const skill = await this.store.findSkill(scope, owner, name);
      if (!skill || skill.skillId === excludeSkillId) continue;
      const active = (await this.store.listVersions(skill.skillId)).filter(v => v.status === "approved").sort((a, b) => b.version - a.version)[0];
      if (active) return active;
    }
    return null;
  }

  /** Copy a visible skill (usually a default one) into the user's own space as a new draft they can change. */
  async copy(actor: SkillActor, skillId: string, versionNo?: number) {
    const { version: source } = await this.get(actor, skillId, versionNo);
    const { version } = await this.upload({ ...actor, isAdmin: false }, source.files.map(f => ({ path: f.path, content: f.content })), "personal");
    // Same text, same rules: the copy keeps the rulebook already read (and checked) for the source.
    const copied: SkillVersion = { ...version, copiedFrom: { skillId: source.skillId, version: source.version },
      ...(source.rulebook && source.rulebook.text === rulebookText(version) ? { rulebook: source.rulebook } : {}) };
    await this.store.saveVersion(copied);
    return copied;
  }

  /**
   * Reads the skill's decision rules into a rulebook (one model call). Drafts only: the rules are part of what the
   * reviewer approves, and an approved version never changes.
   */
  async extractRules(actor: SkillActor, skillId: string, versionNo: number, call: ModelCall) {
    await this.manageable(actor, skillId);
    const version = await this.store.getVersion(skillId, versionNo);
    if (!version) throw new SkillAccessError("Version not found");
    if (version.status !== "draft") throw new SkillStateError("Rules can only be read for a draft version; upload a new version to change them");
    const { rulebook, usage } = await extractSkillRules(call, version);
    const updated: SkillVersion = { ...version, rulebook };
    await this.store.saveVersion(updated);
    return { version: updated, usage };
  }

  async remove(actor: SkillActor, skillId: string) {
    await this.manageable(actor, skillId);
    await this.store.deleteSkill(skillId);
  }

  /** What a run uses: the newest approved version and its pinned chain (for the skill runner, S1). */
  async forRun(actor: SkillActor, skillId: string) {
    await this.visible(actor, skillId);
    const versions = await this.store.listVersions(skillId);
    const active = versions.filter(v => v.status === "approved").sort((a, b) => b.version - a.version)[0];
    if (!active) throw new SkillStateError("This skill has no approved version yet");
    const chain = await Promise.all((active.chain ?? []).slice(1).map(c => this.store.getVersion(c.skillId, c.version)));
    if (chain.some(v => !v)) throw new SkillStateError("A skill this one uses is no longer available");
    return { root: active, used: chain as SkillVersion[] };
  }
}

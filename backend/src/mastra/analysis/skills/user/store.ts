import type { Queryable } from "../../storage.js";
import type { SkillScope, SkillSummary, SkillVersion } from "./types.js";

export interface SkillRecord { skillId: string; name: string; scope: SkillScope; ownerUserId: string | null; deleted: boolean }

/** Skills and their versions. Visibility is enforced by the service; the store only reads and writes. */
export interface SkillStore {
  createSkill(record: Omit<SkillRecord, "deleted">): Promise<void>;
  getSkill(skillId: string): Promise<SkillRecord | null>;
  /** The live (not deleted) skill with this name for this owner (null owner = default skills). */
  findSkill(scope: SkillScope, ownerUserId: string | null, name: string): Promise<SkillRecord | null>;
  deleteSkill(skillId: string): Promise<void>;
  saveVersion(version: SkillVersion): Promise<void>;
  getVersion(skillId: string, version: number): Promise<SkillVersion | null>;
  listVersions(skillId: string): Promise<SkillVersion[]>;
  /** The user's own skills and every default skill, live only, newest first. */
  listVisible(userId: string): Promise<SkillSummary[]>;
}

function summarise(record: SkillRecord, versions: SkillVersion[]): SkillSummary {
  const sorted = [...versions].sort((a, b) => b.version - a.version);
  const latest = sorted[0]!;
  const active = sorted.find(v => v.status === "approved");
  return { skillId: record.skillId, name: record.name, description: (active ?? latest).description, scope: record.scope,
    ownerUserId: record.ownerUserId, latestVersion: latest.version, activeVersion: active?.version ?? null,
    latestStatus: latest.status, updatedAt: latest.approvedAt ?? latest.createdAt };
}

export class InMemorySkillStore implements SkillStore {
  private skills = new Map<string, SkillRecord>();
  private versions = new Map<string, SkillVersion>();
  async createSkill(record: Omit<SkillRecord, "deleted">) { this.skills.set(record.skillId, { ...record, deleted: false }); }
  async getSkill(skillId: string) { const s = this.skills.get(skillId); return s ? { ...s } : null; }
  async findSkill(scope: SkillScope, ownerUserId: string | null, name: string) {
    return [...this.skills.values()].find(s => !s.deleted && s.scope === scope && s.ownerUserId === ownerUserId && s.name === name) ?? null;
  }
  async deleteSkill(skillId: string) { const s = this.skills.get(skillId); if (s) s.deleted = true; }
  async saveVersion(version: SkillVersion) { this.versions.set(`${version.skillId}@${version.version}`, structuredClone(version)); }
  async getVersion(skillId: string, version: number) { const v = this.versions.get(`${skillId}@${version}`); return v ? structuredClone(v) : null; }
  async listVersions(skillId: string) { return [...this.versions.values()].filter(v => v.skillId === skillId).map(v => structuredClone(v)); }
  async listVisible(userId: string) {
    const out: SkillSummary[] = [];
    for (const s of this.skills.values()) {
      if (s.deleted || !(s.scope === "default" || s.ownerUserId === userId)) continue;
      const versions = await this.listVersions(s.skillId);
      if (versions.length) out.push(summarise(s, versions));
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

export const SKILL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS analysis_skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('personal', 'default')),
  owner_user_id TEXT,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS analysis_skills_live_name ON analysis_skills (scope, coalesce(owner_user_id, ''), name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS analysis_skills_owner_idx ON analysis_skills (owner_user_id);
CREATE TABLE IF NOT EXISTS analysis_skill_versions (
  skill_id TEXT NOT NULL REFERENCES analysis_skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'retired')),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (skill_id, version)
);
`;

const record = (row: any): SkillRecord => ({ skillId: row.id, name: row.name, scope: row.scope, ownerUserId: row.owner_user_id ?? null, deleted: !!row.deleted_at });

export class PostgresSkillStore implements SkillStore {
  constructor(private readonly db: Queryable) {}
  async migrate() {
    for (const statement of SKILL_SCHEMA_SQL.split(";").map(s => s.trim()).filter(Boolean)) await this.db.query(statement);
  }
  async createSkill(r: Omit<SkillRecord, "deleted">) {
    await this.db.query("INSERT INTO analysis_skills (id, name, scope, owner_user_id) VALUES ($1, $2, $3, $4)", [r.skillId, r.name, r.scope, r.ownerUserId]);
  }
  async getSkill(skillId: string) {
    const { rows } = await this.db.query("SELECT * FROM analysis_skills WHERE id = $1", [skillId]);
    return rows[0] ? record(rows[0]) : null;
  }
  async findSkill(scope: SkillScope, ownerUserId: string | null, name: string) {
    const { rows } = await this.db.query(`SELECT * FROM analysis_skills WHERE deleted_at IS NULL AND scope = $1
      AND coalesce(owner_user_id, '') = coalesce($2, '') AND name = $3`, [scope, ownerUserId, name]);
    return rows[0] ? record(rows[0]) : null;
  }
  async deleteSkill(skillId: string) { await this.db.query("UPDATE analysis_skills SET deleted_at = now() WHERE id = $1", [skillId]); }
  async saveVersion(v: SkillVersion) {
    await this.db.query(`INSERT INTO analysis_skill_versions (skill_id, version, status, payload) VALUES ($1, $2, $3, $4)
      ON CONFLICT (skill_id, version) DO UPDATE SET status = EXCLUDED.status, payload = EXCLUDED.payload`,
      [v.skillId, v.version, v.status, JSON.stringify(v)]);
  }
  async getVersion(skillId: string, version: number) {
    const { rows } = await this.db.query("SELECT payload FROM analysis_skill_versions WHERE skill_id = $1 AND version = $2", [skillId, version]);
    return rows[0] ? rows[0].payload as SkillVersion : null;
  }
  async listVersions(skillId: string) {
    const { rows } = await this.db.query("SELECT payload FROM analysis_skill_versions WHERE skill_id = $1 ORDER BY version", [skillId]);
    return rows.map(r => r.payload as SkillVersion);
  }
  async listVisible(userId: string) {
    const { rows } = await this.db.query(`SELECT s.*, v.payload FROM analysis_skills s JOIN analysis_skill_versions v ON v.skill_id = s.id
      WHERE s.deleted_at IS NULL AND (s.scope = 'default' OR s.owner_user_id = $1)`, [userId]);
    const bySkill = new Map<string, { r: SkillRecord; versions: SkillVersion[] }>();
    for (const row of rows) {
      const entry = bySkill.get(row.id) ?? { r: record(row), versions: [] };
      // The listing needs no file contents.
      entry.versions.push({ ...(row.payload as SkillVersion), files: [] });
      bySkill.set(row.id, entry);
    }
    return [...bySkill.values()].map(e => summarise(e.r, e.versions)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
}

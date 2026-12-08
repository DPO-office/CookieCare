/**
 * Skills feature — API layer. Components and hooks must not call fetch() directly.
 * A skill is a SKILL.md package (instructions + reference files) that says how a piece of legal work is done.
 */
import { apiUrl } from "../../config";

export type SkillScope = "personal" | "default";
export type SkillVersionStatus = "draft" | "approved" | "retired";

export interface SkillSummary {
  skillId: string;
  name: string;
  description: string;
  scope: SkillScope;
  ownerUserId: string | null;
  latestVersion: number;
  activeVersion: number | null;
  latestStatus: SkillVersionStatus;
  updatedAt: string;
}

export interface SkillFlag {
  id: string;
  file: string;
  line: number;
  excerpt: string;
  severity: "blocked" | "review" | "unsupported";
  reason: string;
  accepted?: boolean;
}

export interface SkillFile { path: string; content: string; role: "instructions" | "reference" | "unsupported" }

export interface SkillVersion {
  skillId: string;
  version: number;
  name: string;
  description: string;
  scope: SkillScope;
  status: SkillVersionStatus;
  files: SkillFile[];
  uses: { name: string; skillId?: string; version?: number }[];
  flags: SkillFlag[];
  size: number;
  createdAt: string;
  approvedAt?: string;
  chain?: { skillId: string; version: number; name: string; size: number }[];
  copiedFrom?: { skillId: string; version: number };
  rulebook?: SkillRulebook;
}

export interface SkillRulebook {
  positions: number;
  extractedAt: string;
  rejected: { topic: string; reason: string }[];
  extraction: { title: string | null; positions: { topic: string; preferred: string; fallback: string | null; unacceptable: string | null; checklist: string[] }[] };
}

export interface SkillDetail {
  version: SkillVersion;
  versions: { version: number; status: SkillVersionStatus; createdAt: string; approvedAt: string | null }[];
  canManage: boolean;
}

/** An error from the skills API with the server's list of problems (validation, flags, chain). */
export class SkillApiError extends Error {
  constructor(message: string, readonly problems: string[] = []) { super(message); }
}

async function call<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(apiUrl(`/api/skills${path}`), {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...(init.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new SkillApiError(body.error || `Request failed (${res.status})`, body.problems ?? []);
  return body as T;
}

export const listSkills = (token: string) => call<{ skills: SkillSummary[] }>(token, "").then(r => r.skills);

export const getSkill = (token: string, skillId: string, version?: number) =>
  call<SkillDetail>(token, `/${encodeURIComponent(skillId)}${version ? `?version=${version}` : ""}`);

/** Upload one skill: a folder (files keep their folder paths) or a single SKILL.md. */
export function uploadSkill(token: string, files: File[], scope: SkillScope = "personal") {
  const form = new FormData();
  const paths: string[] = [];
  for (const file of files) {
    form.append("files", file);
    paths.push((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name);
  }
  form.append("paths", JSON.stringify(paths));
  form.append("scope", scope);
  return call<{ version: SkillVersion; warnings: string[] }>(token, "", { method: "POST", body: form });
}

export const approveSkill = (token: string, skillId: string, version: number, acceptedFlagIds: string[]) =>
  call<{ version: SkillVersion }>(token, `/${encodeURIComponent(skillId)}/versions/${version}/approve`,
    { method: "POST", body: JSON.stringify({ acceptedFlagIds }) }).then(r => r.version);

export const copySkill = (token: string, skillId: string) =>
  call<{ version: SkillVersion }>(token, `/${encodeURIComponent(skillId)}/copy`, { method: "POST" }).then(r => r.version);

export const deleteSkill = (token: string, skillId: string) =>
  call<{ success: boolean }>(token, `/${encodeURIComponent(skillId)}`, { method: "DELETE" });

/** Reads the skill's decision rules into a rulebook (one paid model call on the server; drafts only). */
export const extractSkillRules = (token: string, skillId: string, version: number) =>
  call<{ version: SkillVersion }>(token, `/${encodeURIComponent(skillId)}/versions/${version}/extract-rules`, { method: "POST" }).then(r => r.version);

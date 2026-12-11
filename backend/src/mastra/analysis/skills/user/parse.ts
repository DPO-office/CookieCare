import { validateSkillContent } from "@mastra/core/skills";
import JSZip from "jszip";
import type { SkillFile, SkillUse } from "./types.js";
import { SKILL_PACKAGE_LIMITS } from "./types.js";

export interface UploadedSkillFile { path: string; content: string | Buffer }

const MAX_ZIP_UNCOMPRESSED_BYTES = 15 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 250;

export interface ParsedSkillPackage {
  name: string;
  description: string;
  instructions: string;
  metadata: Record<string, unknown>;
  uses: SkillUse[];
  files: SkillFile[];
  size: number;
  warnings: string[];
}

export class SkillPackageError extends Error {
  constructor(readonly problems: string[]) { super(problems.join("; ")); }
}

/** Files every OS or archiver adds; never part of a skill. */
const JUNK = /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini|__MACOSX(\/.*)?|\._[^/]*)$/i;
const TEXT_EXT = /\.(md|markdown|txt)$/i;

function normalise(path: string): string | null {
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/").trim();
  if (!p || p.startsWith("/") || /^[a-z]:\//i.test(p) || p.split("/").some(part => part === "..")) return null;
  return p;
}

function decode(content: string | Buffer): { text: string; binary: boolean } {
  const text = typeof content === "string" ? content : content.toString("utf8");
  return { text: text.replace(/^﻿/, "").replace(/\r\n?/g, "\n"), binary: text.includes("\u0000") };
}

/** `uses` from the standard place (metadata.uses) or a top-level `uses:` line in the frontmatter. */
function readUses(skillMd: string, metadata: Record<string, unknown>): string[] {
  const fromMeta = (metadata.metadata as Record<string, unknown> | undefined)?.uses;
  if (Array.isArray(fromMeta)) return fromMeta.map(String);
  if (typeof fromMeta === "string") return fromMeta.split(",");
  const front = /^---\n([\s\S]*?)\n---/.exec(skillMd)?.[1] ?? "";
  const inline = /^uses:\s*\[([^\]]*)\]\s*$/m.exec(front);
  if (inline) return inline[1]!.split(",");
  const block = /^uses:\s*\n((?:[ \t]+-[^\n]*\n?)+)/m.exec(front);
  return block ? block[1]!.split("\n").map(l => l.replace(/^\s*-\s*/, "")) : [];
}

/**
 * Turns uploaded files (a folder upload, or a single SKILL.md) into one skill package. One package is one skill,
 * however many files it has. Validation of SKILL.md uses Mastra's own Agent Skills rules.
 */
export function parseSkillPackage(uploaded: UploadedSkillFile[]): ParsedSkillPackage {
  const problems: string[] = [];
  const warnings: string[] = [];
  const entries: { path: string; text: string; binary: boolean }[] = [];
  for (const file of uploaded) {
    const path = normalise(file.path);
    if (!path) { problems.push(`"${file.path}" is not an allowed file path`); continue; }
    if (JUNK.test(path)) continue;
    entries.push({ path, ...decode(file.content) });
  }
  const skillMds = entries.filter(e => /(^|\/)SKILL\.md$/i.test(e.path));
  if (!skillMds.length) throw new SkillPackageError([...problems, "The package has no SKILL.md"]);
  // The shallowest SKILL.md is the package root; a second SKILL.md deeper down is another skill, not this one.
  const root = skillMds.sort((a, b) => a.path.split("/").length - b.path.split("/").length)[0]!;
  if (skillMds.some(s => s !== root && s.path.split("/").length === root.path.split("/").length))
    problems.push("More than one SKILL.md at the top of the upload: upload one skill at a time");
  const prefix = root.path.slice(0, root.path.length - "SKILL.md".length);
  const files: SkillFile[] = [];
  for (const e of entries) {
    if (!e.path.startsWith(prefix)) { warnings.push(`"${e.path}" is outside the skill folder and was ignored`); continue; }
    const path = e.path.slice(prefix.length);
    if (e === root) { files.push({ path: "SKILL.md", content: e.text, role: "instructions" }); continue; }
    if (/(^|\/)SKILL\.md$/i.test(path)) { warnings.push(`"${path}" is a separate skill; upload it on its own and list it under uses`); continue; }
    const readable = !e.binary && TEXT_EXT.test(path) && !/^(scripts|assets)\//i.test(path);
    files.push({ path, content: readable ? e.text : e.binary ? "" : e.text.slice(0, 20_000), role: readable ? "reference" : "unsupported" });
  }
  if (files.length > SKILL_PACKAGE_LIMITS.maxFiles) problems.push(`Too many files (${files.length}; at most ${SKILL_PACKAGE_LIMITS.maxFiles})`);

  const skillMd = files.find(f => f.role === "instructions")!.content;
  const checked = validateSkillContent({ content: skillMd, directoryName: String(/^name:\s*["']?([^"'\n]+)/m.exec(skillMd)?.[1] ?? "").trim() });
  problems.push(...checked.errors.map(e => `SKILL.md: ${e}`));
  warnings.push(...checked.warnings.map(w => `SKILL.md: ${w}`));
  const metadata = (checked.metadata ?? {}) as Record<string, unknown>;
  const instructions = checked.instructions ?? "";

  if (skillMd.length > SKILL_PACKAGE_LIMITS.maxSkillMdChars) problems.push(`SKILL.md is too long (${skillMd.length} characters; at most ${SKILL_PACKAGE_LIMITS.maxSkillMdChars})`);
  for (const f of files.filter(f => f.role === "reference" && f.content.length > SKILL_PACKAGE_LIMITS.maxReferenceChars))
    problems.push(`${f.path} is too long (${f.content.length} characters; at most ${SKILL_PACKAGE_LIMITS.maxReferenceChars})`);
  const size = files.filter(f => f.role !== "unsupported").reduce((n, f) => n + f.content.length, 0);
  if (size > SKILL_PACKAGE_LIMITS.maxChars) problems.push(`The skill is too large (${size} characters; at most ${SKILL_PACKAGE_LIMITS.maxChars})`);
  for (const f of files.filter(f => f.role === "unsupported")) warnings.push(`${f.path} is stored but will never be run or read (scripts and other files are not supported)`);
  if (problems.length) throw new SkillPackageError(problems);

  const name = String(metadata.name);
  const uses = [...new Set(readUses(skillMd, metadata).map(u => u.trim().replace(/^["']|["']$/g, "")).filter(Boolean))];
  if (uses.includes(name)) throw new SkillPackageError([`The skill lists itself under uses`]);
  return { name, description: String(metadata.description ?? ""), instructions, metadata, uses: uses.map(n => ({ name: n })), files, size, warnings };
}

function isZipUpload(file: UploadedSkillFile): boolean {
  if (/\.zip$/i.test(file.path.trim())) return true;
  if (Buffer.isBuffer(file.content) && file.content.length >= 4) {
    return file.content[0] === 0x50 && file.content[1] === 0x4b &&
      (file.content[2] === 0x03 || file.content[2] === 0x05) &&
      (file.content[3] === 0x04 || file.content[3] === 0x06);
  }
  return false;
}

/**
 * Unpacks a single `.zip` skill archive into individual files before validation.
 * Folder uploads and plain `.md` files pass through unchanged.
 */
export async function expandUploadedSkillFiles(uploaded: UploadedSkillFile[]): Promise<UploadedSkillFile[]> {
  if (uploaded.length !== 1 || !isZipUpload(uploaded[0]!)) return uploaded;
  const raw = uploaded[0]!.content;
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buf);
  } catch {
    throw new SkillPackageError(["The uploaded .zip file could not be opened as a valid ZIP archive"]);
  }
  const files: UploadedSkillFile[] = [];
  let totalBytes = 0;
  let seen = 0;
  for (const [entryPath, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const clean = normalise(entryPath);
    if (!clean) throw new SkillPackageError([`"${entryPath}" is not an allowed file path`]);
    if (JUNK.test(clean)) continue;
    seen++;
    if (seen > MAX_ZIP_ENTRIES) {
      throw new SkillPackageError([`The .zip archive has too many files (at most ${SKILL_PACKAGE_LIMITS.maxFiles})`]);
    }
    const content = await entry.async("nodebuffer");
    totalBytes += content.byteLength;
    if (totalBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new SkillPackageError(["The .zip archive is too large when unpacked (maximum 2 MB)"]);
    }
    files.push({ path: clean, content });
  }
  if (!files.length) throw new SkillPackageError(["The .zip archive is empty"]);
  return files;
}

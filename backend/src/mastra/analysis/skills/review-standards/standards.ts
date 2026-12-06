import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { buildDocument } from "../../utils/build-document.js";
import type { AnalysisDocument } from "../../schemas/document.js";
import type { PlaybookExtraction } from "../../schemas/playbook.js";
import { skillsRoot } from "../skill-files.js";

/**
 * Built-in review standards: for a common kind of document, the positions (preferred, fallback, unacceptable) a
 * careful reviewer on one side expects. The checker grades each one green / yellow / red / missing.
 *
 * Each standard is a Markdown file in this folder (see README.md), so a lawyer can read and correct it without code.
 * Code reads and checks every file once; a file that breaks the format stops the load with its name and the problem.
 * A standard is rendered to text and read by the same path as a company playbook, so every position still has to be
 * found in its own text.
 *
 * STATUS: drafted from Anthropic's open legal plugin (Apache-2.0) and common practice. NOT REVIEWED BY A LAWYER.
 */

export interface StandardPosition {
  topic: string;
  /** Positions that bear on each other share a group; the checker sees a group in one batch where it fits. */
  group: string;
  preferred: string;
  fallback: string | null;
  unacceptable: string | null;
  checklist: string[];
}

export interface StandardDefinition {
  id: string;
  title: string;
  /** Words that describe the document types this standard fits (matched against the document's type). */
  appliesTo: string[];
  /**
   * Whose side the positions are written from. A standard is one-sided (what a customer wants is what a vendor resists),
   * so a review for the other side must not use it: a checklist is written for that side instead.
   */
  writtenFor: { side: string; roles: string[] };
  reviewedByLawyer: boolean;
  credit: string | null;
  positions: StandardPosition[];
}

const PositionSchema = z.strictObject({
  topic: z.string().min(1).max(80),
  group: z.string().min(1).max(40),
  preferred: z.string().min(20, "Preferred must be a full sentence (it is quoted from the standard)"),
  fallback: z.string().nullable(),
  unacceptable: z.string().nullable(),
  checklist: z.array(z.string()),
});
const DefinitionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/, "id: lower-case letters, digits and dashes only"),
  title: z.string().min(1),
  appliesTo: z.array(z.string()).min(1, "applies_to: give at least one document type"),
  writtenFor: z.strictObject({ side: z.string().min(1), roles: z.array(z.string()).min(1, "written_for_roles: give at least one role") }),
  reviewedByLawyer: z.boolean(),
  credit: z.string().nullable(),
  positions: z.array(PositionSchema).min(1),
});

const list = (v: string | undefined) => (v ?? "").split(";").map(x => x.trim()).filter(Boolean);
const orNone = (v: string | undefined) => !v || /^none$/i.test(v.trim()) ? null : v.trim();

/**
 * Reads one standard file. Format (README.md): a frontmatter of `key: value` lines (lists separated by ";"), then one
 * `## Topic` section per position with `- Group:`, `- Preferred:`, `- Fallback:`, `- Unacceptable:`, `- Must cover:`.
 */
export function parseStandard(markdown: string, fileName = "standard"): StandardDefinition {
  const text = markdown.replace(/\r\n/g, "\n");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!front) throw new Error(`${fileName}: missing the --- frontmatter --- block at the top`);
  const meta: Record<string, string> = {};
  for (const line of front[1]!.split("\n")) {
    const m = /^([a-z_]+):\s*(.*)$/.exec(line.trim());
    if (m) meta[m[1]!] = m[2]!.trim();
  }
  const positions = text.slice(front[0].length).split(/^## /m).slice(1).map(block => {
    const [heading, ...rest] = block.split("\n");
    const field = (name: string) => rest.map(l => new RegExp(`^-\\s*${name}:\\s*(.*)$`, "i").exec(l.trim())?.[1]).find(v => v !== undefined);
    return { topic: heading!.trim(), group: field("Group")?.trim() ?? "", preferred: field("Preferred")?.trim() ?? "",
      fallback: orNone(field("Fallback")), unacceptable: orNone(field("Unacceptable")), checklist: list(field("Must cover")) };
  });
  const parsed = DefinitionSchema.safeParse({
    id: meta.id ?? "", title: meta.title ?? "", appliesTo: list(meta.applies_to),
    writtenFor: { side: meta.written_for ?? "", roles: list(meta.written_for_roles) },
    reviewedByLawyer: /^(true|yes)$/i.test(meta.reviewed_by_lawyer ?? ""), credit: meta.credit || null, positions,
  });
  if (!parsed.success)
    throw new Error(`${fileName}: ${parsed.error.issues.map(i => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

let cache: StandardDefinition[] | null = null;

/** Every built-in standard (read once from this folder). Throws, naming the file, when one breaks the format. */
export function builtInStandards(): StandardDefinition[] {
  if (cache) return cache;
  const dir = join(skillsRoot(), "review-standards");
  if (!existsSync(dir)) return (cache = []);
  const files = readdirSync(dir).filter(f => f.endsWith(".md") && f.toLowerCase() !== "readme.md").sort();
  const standards = files.map(f => parseStandard(readFileSync(join(dir, f), "utf8"), f));
  const ids = new Set<string>();
  for (const s of standards) {
    if (ids.has(s.id)) throw new Error(`Two review standards share the id "${s.id}"`);
    ids.add(s.id);
  }
  return (cache = standards);
}

/** Positions of one group stay next to each other (the checker reads neighbours in one batch). */
export function orderByGroup<T extends { group: string }>(positions: T[]): T[] {
  const first = new Map<string, number>();
  positions.forEach((p, i) => { if (!first.has(p.group)) first.set(p.group, i); });
  return positions.map((p, i) => ({ p, i })).sort((a, b) =>
    (first.get(a.p.group)! - first.get(b.p.group)!) || (a.i - b.i)).map(x => x.p);
}

/** Renders a standard as the text its positions are read from. Each position's preferred line is its own quote. */
export function renderStandard(s: { title: string; positions: StandardPosition[]; writtenFor?: { side: string } | null }): string {
  const lines = [`${s.title}: standard positions${s.writtenFor ? `, written from the side of ${s.writtenFor.side}` : ""} ` +
    "(drafted from general practice, not reviewed by a lawyer)", ""];
  for (const p of orderByGroup(s.positions)) {
    lines.push(`## ${p.topic}`, `Preferred: ${p.preferred}`);
    if (p.fallback) lines.push(`Fallback: ${p.fallback}`);
    if (p.unacceptable) lines.push(`Unacceptable: ${p.unacceptable}`);
    if (p.checklist.length) lines.push(`Must cover: ${p.checklist.join("; ")}`);
    lines.push("");
  }
  return lines.join("\n");
}

/** The standard as a playbook extraction: each preferred line is quoted from the rendered text (checked by code later). */
export function standardExtraction(s: { title: string; appliesTo: string[]; positions: StandardPosition[] }): PlaybookExtraction {
  return {
    title: s.title, appliesTo: s.appliesTo,
    positions: orderByGroup(s.positions).map(p => ({
      topic: p.topic, preferred: p.preferred, fallback: p.fallback, unacceptable: p.unacceptable,
      quotes: [{ blockId: "", text: p.preferred }], checklist: p.checklist, relatedLaw: [],
    })),
  };
}

/** A standard as a session document, read like a playbook (no model call: its positions are already structured). */
export function standardDocument(sessionId: string, order: number, id: string, title: string, appliesTo: string[],
  positions: StandardPosition[], writtenFor: { side: string } | null = null): AnalysisDocument {
  const doc = buildDocument({ id, sessionId, name: `Standard: ${title}`, order, text: renderStandard({ title, positions, writtenFor }) });
  doc.playbook = standardExtraction({ title, appliesTo, positions });
  doc.profile = { documentType: "standard", title, summary: "A standard the document is reviewed against.", parties: [],
    governingLaw: null, regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: true } as AnalysisDocument["profile"];
  return doc;
}

/** Shape a generated checklist must take (a model writes it; code renders and quotes it, as for a built-in standard). */
export const GeneratedStandardSchema = z.strictObject({
  title: z.string().min(1).max(120),
  appliesTo: z.array(z.string()).default([]),
  positions: z.array(z.strictObject({
    topic: z.string().min(1).max(80),
    group: z.string().min(1).max(40),
    preferred: z.string().min(1).max(600),
    fallback: z.string().max(600).nullable(),
    unacceptable: z.string().max(600).nullable(),
    checklist: z.array(z.string().max(160)).default([]),
  })).min(1).max(25),
});

/**
 * Whether the user's side is the side a standard is written for. Unknown (no side or role known) is its own answer: the
 * review then says which side it assumed. `who` is everything known about the user's side, in any words.
 */
export function standardFitsSide(s: Pick<StandardDefinition, "writtenFor">, who: string): boolean | "unknown" {
  const text = who.toLowerCase().trim();
  if (!text) return "unknown";
  return s.writtenFor.roles.some(r => text.includes(r.toLowerCase()));
}

/** Picks the built-in standard whose words match the document's type best, or none. */
export function selectStandard(documentType: string | null | undefined, standards: StandardDefinition[] = builtInStandards()): StandardDefinition | null {
  const type = (documentType ?? "").toLowerCase();
  if (!type) return null;
  let best: { s: StandardDefinition; score: number } | null = null;
  for (const s of standards) {
    const score = Math.max(0, ...s.appliesTo.map(a => type.includes(a.toLowerCase()) ? a.length : 0));
    if (score > 0 && (!best || score > best.score)) best = { s, score };
  }
  return best?.s ?? null;
}

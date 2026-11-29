import { z } from "zod";
import type { SourceMap } from "./source-map.js";
import { isSubstantiveZone } from "./layout-zones.js";

/** Closed vocabulary for both structure calls; kb_provisions.kind accepts every value. */
export const PROVISION_KINDS = ["preamble", "recital", "part", "title", "chapter", "division", "section",
  "article", "rule", "subsection", "paragraph", "point", "subparagraph", "definition", "proviso",
  "explanation", "illustration", "schedule", "annex", "table", "table_row", "footnote", "unknown"] as const;
export const ProvisionKindSchema = z.enum(PROVISION_KINDS);
export type ProvisionKind = z.infer<typeof ProvisionKindSchema>;

export const AddressSchema = z.array(z.string().trim().min(1)).min(1);

/**
 * What the instrument says about itself, as hypotheses for later steps. Every entry is printed text the outline
 * checks against the source; later steps use it as context and test it, never as fact.
 */
export const ProfileSchema = z.strictObject({
  instrumentName: z.string().nullable(),
  selfNames: z.array(z.string()),
  levels: z.array(z.strictObject({ name: z.string(), example: z.string() })),
});
export type DocumentProfile = z.infer<typeof ProfileSchema>;
export const emptyProfile = (): DocumentProfile => ({ instrumentName: null, selfNames: [], levels: [] });

export const OutlineSchema = z.strictObject({
  scheme: z.string(),
  profile: ProfileSchema,
  units: z.array(z.strictObject({ address: AddressSchema, kind: ProvisionKindSchema,
    title: z.string().nullable(), start: z.string() })),
  tables: z.array(z.strictObject({ table: z.string(), owner: AddressSchema })),
  furniture: z.array(z.string()),
});
export type Outline = z.infer<typeof OutlineSchema>;

export const OUTLINE_SYSTEM_PROMPT = `You read the complete block list of one legal instrument and return its outline.
Each line is "[<sourceId> p<page> m=<printed marker>] <first words of the block>". Lines are in reading order,
but a PDF can place a table before or after its heading, so reading order alone does not show where a table belongs.
A marker is printed numbering that the PDF kept outside the block text; treat it as part of the block.
Blocks tagged "table#N" are cells of table N. Blocks tagged with a zone (margin_note, running_header, ...) are not body text.

Return:
- scheme: one or two sentences describing how this instrument numbers and groups itself, in its own terms
  (for example "Chapters in Roman numerals contain sections numbered 1., 2., ...; one Schedule holds a penalty table").
- profile: what the instrument calls things, copied as printed. Leave a field empty rather than guess.
  instrumentName: its own short title as printed, or null. selfNames: the words it uses for itself as a whole, such as
  "this Act", "this Regulation" or "this title". levels: the names it gives the levels inside a numbered unit,
  outermost first, each with one printed label, e.g. [{"name":"sub-section","example":"(1)"},{"name":"clause","example":"(a)"}].
- units: every preamble or recital, part, title, chapter, division, section, article, rule, schedule and annex,
  in reading order. Do not list sub-sections, clauses, points, provisos, explanations, illustrations or table rows.
  address is the full printed path, e.g. ["Chapter II","Section 4"], ["Chapter III","Section 1","Article 12"] or
  ["Section 1798.105"]. Write each component as printed, with its full number even where the block shows only part of it.
  A heading that only groups other units (such as a section heading that groups articles) is a unit with children.
  A unit's descriptive heading (such as "OBLIGATIONS OF DATA FIDUCIARY" under "CHAPTER II") is that unit's title,
  never a unit of its own.
  start is the sourceId of the block where the unit's own number or heading appears.
- tables: every table N in the list, with the address of the unit whose text it belongs to (for example a penalty
  table belongs to the Schedule that introduces it, even when its cells come before the Schedule heading).
- furniture: sourceIds of page furniture: gazette mastheads, running headers and footers, page numbers,
  and repeated translations of the title. Never list body text as furniture.
Use the instrument's own words. Do not invent units, numbers or sourceIds.`;

export const sourceIdOf = (index: number) => `src:${index}`;

/** Accepts "src:84" and the bare "84" models sometimes return; both name the same block. */
export function sourceIndexOf(map: SourceMap, id: string): number | null {
  const match = /^(?:src:)?(\d+)$/u.exec(id.trim());
  const index = match ? Number(match[1]) : Number.NaN;
  return Number.isInteger(index) && index < map.spans.length ? index : null;
}

export const blockText = (map: SourceMap, index: number) => map.text.slice(map.spans[index]!.start, map.spans[index]!.end);

/** Docling table item -> its cell blocks, keyed "table#N" in reading order of first cell. */
export function tablesOf(map: SourceMap): Map<string, number[]> {
  const byItem = new Map<string, number[]>();
  map.spans.forEach((span, index) => {
    if (span.kind === "table_cell") byItem.set(span.itemRef, [...(byItem.get(span.itemRef) ?? []), index]);
  });
  return new Map([...byItem.values()].map((cells, n) => [`table#${n}`, cells]));
}

function blockTag(map: SourceMap, index: number, tableOf: Map<number, string>): string {
  const span = map.spans[index]!;
  return [sourceIdOf(index), span.page ? `p${span.page}` : null, span.marker ? `m=${JSON.stringify(span.marker)}` : null,
    span.layoutZone && span.layoutZone !== "main" ? span.layoutZone : null, tableOf.get(index) ?? null]
    .filter(Boolean).join(" ");
}

const cellTables = (map: SourceMap) => new Map([...tablesOf(map)].flatMap(([table, cells]) =>
  cells.map(cell => [cell, table] as const)));

/** The outline request: every block's identity plus its opening words. */
export function outlineView(map: SourceMap): string {
  const tables = cellTables(map);
  return map.spans.map((_, index) =>
    `[${blockTag(map, index, tables)}] ${blockText(map, index).replace(/\s+/gu, " ").trim().slice(0, 120)}`).join("\n");
}

/** Whole blocks with the same tags, for requests that need full wording. */
export function blockLines(map: SourceMap, indexes: number[]): string {
  const tables = cellTables(map);
  return indexes.map(index => `[${blockTag(map, index, tables)}] ${blockText(map, index)}`).join("\n");
}

export const addressKey = (address: string[]) => JSON.stringify(address.map(part =>
  part.toLowerCase().replace(/\s+/gu, " ").replace(/\(\s+/gu, "(").replace(/\s+\)/gu, ")").trim()));

/** Printed number of one address component: "Section 1798.105" -> "1798.105", "(za)" -> "za". */
export function numberOf(component: string): string | null {
  const trimmed = component.trim();
  const words = trimmed.split(/\s+/u);
  const last = words.at(-1)!.replace(/^\(|\)$/gu, "").replace(/\.$/u, "").toLowerCase();
  if (/\d/u.test(last)) return last;
  return /^[a-z]{1,4}$/u.test(last) && (words.length > 1 || trimmed.startsWith("(")) ? last : null;
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^0-9a-z.]+/u).map(token => token.replace(/^\.+|\.+$/gu, "")).filter(Boolean));
}

/** Whether a block shows a number: exactly, only its last dotted segment, or not at all. */
export function numberShown(map: SourceMap, index: number, number: string): "exact" | "suffix" | "missing" {
  const shown = tokens(`${map.spans[index]!.marker ?? ""} ${blockText(map, index).slice(0, 200)}`);
  if (shown.has(number)) return "exact";
  const suffix = number.split(".").at(-1)!;
  return suffix !== number && shown.has(suffix) ? "suffix" : "missing";
}

const ROMAN: Array<[string, number]> = [["m", 1000], ["cm", 900], ["d", 500], ["cd", 400], ["c", 100], ["xc", 90],
  ["l", 50], ["xl", 40], ["x", 10], ["ix", 9], ["v", 5], ["iv", 4], ["i", 1]];

function romanValue(value: string): number | null {
  if (!/^[ivxlcdm]+$/u.test(value)) return null;
  let rest = value, total = 0;
  for (const [symbol, amount] of ROMAN) while (rest.startsWith(symbol)) { total += amount; rest = rest.slice(symbol.length); }
  return rest ? null : total;
}

type Key = number[];
const READINGS: Array<(value: string) => Key | null> = [
  value => /^\d+(?:\.\d+)*[a-z]*$/u.test(value)
    ? value.split(".").flatMap(part => { const [, digits, suffix] = /^(\d+)([a-z]*)$/u.exec(part)!;
      return [Number(digits), ...[...suffix].map(char => char.charCodeAt(0))]; }) : null,
  value => { const roman = romanValue(value); return roman === null ? null : [roman]; },
  value => /^[a-z]+$/u.test(value) ? [value.length, ...[...value].map(char => char.charCodeAt(0))] : null,
];

const before = (a: Key, b: Key) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return a.length < b.length;
};

/**
 * Siblings of one kind must count upward under one reading (numbers, Roman numerals or letters),
 * chosen for the whole group. Gaps are allowed: codes skip repealed or reserved numbers.
 */
export function siblingOrderIssues(items: Array<{ address: string[]; kind: string }>): string[] {
  const groups = new Map<string, Array<{ address: string[]; number: string }>>();
  for (const item of items) {
    const number = numberOf(item.address.at(-1)!);
    if (!number) continue;
    const group = `${addressKey(item.address.slice(0, -1))}|${item.kind}`;
    groups.set(group, [...(groups.get(group) ?? []), { address: item.address, number }]);
  }
  const issues: string[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const readable = READINGS.map(read => members.map(member => read(member.number)))
      .filter((keys): keys is Key[] => keys.every(Boolean));
    if (!readable.length) continue;
    if (readable.some(keys => keys.every((key, i) => i === 0 || before(keys[i - 1]!, key)))) continue;
    issues.push(`numbering_out_of_sequence: ${members.map(member => JSON.stringify(member.address)).join(", ")}`);
  }
  return issues;
}

const hasText = (map: SourceMap, index: number) => blockText(map, index).trim().length > 0;
/** Legal wording that some unit must own. */
export const isBody = (map: SourceMap, index: number) => isSubstantiveZone(map.spans[index]!.layoutZone) && hasText(map, index);
/** Body text plus margin notes, which a unit may attach; running headers, footers and line numbers are excluded. */
const belongsToUnit = (map: SourceMap, index: number) => hasText(map, index) &&
  ["main", "margin_note", undefined].includes(map.spans[index]!.layoutZone);

/** Headings that group the units printed after them, and the kinds that stand at the top even after one. */
const CONTAINER_KINDS = new Set(["chapter", "part", "title", "division"]);
const FREE_STANDING = new Set([...CONTAINER_KINDS, "schedule", "annex", "preamble", "recital", "footnote", "unknown"]);

/** A section printed after "TITLE 1.81.5" belongs inside it; an address that leaves the title out misplaces it. */
function outsideContainerIssues(map: SourceMap, outline: Outline): string[] {
  const placed = outline.units.map(unit => ({ unit, index: sourceIndexOf(map, unit.start) ?? -1 }))
    .filter(entry => entry.index >= 0).sort((a, b) => a.index - b.index);
  const issues: string[] = [];
  for (const [position, { unit }] of placed.entries()) {
    if (FREE_STANDING.has(unit.kind)) continue;
    const heading = placed.slice(0, position).map(entry => entry.unit).filter(u => CONTAINER_KINDS.has(u.kind)).at(-1);
    if (heading && addressKey(unit.address.slice(0, heading.address.length)) !== addressKey(heading.address))
      issues.push(`outside_container: ${JSON.stringify(unit.address)} is printed after ${JSON.stringify(heading.address)} ` +
        "but its address does not include it");
  }
  return issues;
}

const squeeze = (value: string) => value.toLowerCase().replace(/\s+/gu, " ").trim();
/** Profile entries are printed text: each must occur in the source, and each level example must be a label. */
export function profileIssues(map: SourceMap, profile: DocumentProfile): string[] {
  const text = squeeze(map.text);
  const printed = (value: string) => text.includes(squeeze(value));
  return [
    ...[profile.instrumentName, ...profile.selfNames].filter((value): value is string => !!value && !printed(value))
      .map(value => `profile_not_in_source: ${JSON.stringify(value)} is not printed in the instrument`),
    ...profile.levels.filter(level => !printed(level.name) || !/^\(?\s*[A-Za-z0-9]{1,6}\s*\)?\.?$/u.test(level.example.trim()))
      .map(level => `profile_level: ${JSON.stringify(level)} must name a level the text uses, with a printed label such as "(a)"`),
  ];
}

/** Checks that hold for any instrument. They report problems; they never repair the outline. */
export function outlineIssues(map: SourceMap, outline: Outline): string[] {
  const issues: string[] = [];
  const furniture = new Set<number>();
  for (const id of outline.furniture) {
    const index = sourceIndexOf(map, id);
    if (index === null) issues.push(`unknown_source: furniture ${id}`); else furniture.add(index);
  }
  const keys = new Set<string>();
  let previous = -1;
  for (const unit of outline.units) {
    const label = JSON.stringify(unit.address);
    const index = sourceIndexOf(map, unit.start);
    if (index === null) { issues.push(`unknown_source: ${label} starts at ${unit.start}`); continue; }
    if (index <= previous) issues.push(`out_of_order: ${label} starts at ${unit.start}, not after the previous unit`);
    previous = Math.max(previous, index);
    const key = addressKey(unit.address);
    if (keys.has(key)) issues.push(`duplicate_address: ${label}`);
    keys.add(key);
    if (furniture.has(index)) issues.push(`starts_in_furniture: ${label} at ${unit.start}`);
    if (map.spans[index]!.kind === "table_cell") issues.push(`starts_in_table: ${label} at ${unit.start} is a table cell`);
    const number = numberOf(unit.address.at(-1)!);
    if (number && numberShown(map, index, number) === "missing")
      issues.push(`number_not_shown: ${label} at ${unit.start} does not show "${number}"`);
  }
  const kinds = new Map(outline.units.map(unit => [addressKey(unit.address), unit.kind]));
  for (const unit of outline.units) {
    if (unit.address.length < 2) continue;
    const parent = addressKey(unit.address.slice(0, -1));
    if (!keys.has(parent))
      issues.push(`missing_parent: ${JSON.stringify(unit.address)} has no unit ${JSON.stringify(unit.address.slice(0, -1))}`);
    else if (kinds.get(parent) === unit.kind && !numberOf(unit.address.at(-1)!))
      issues.push(`title_listed_as_unit: ${JSON.stringify(unit.address)} is the title of ${JSON.stringify(unit.address.slice(0, -1))}; ` +
        "give it as that unit's title");
  }
  const tables = tablesOf(map);
  const owners = new Map<string, number>();
  for (const entry of outline.tables) {
    if (!tables.has(entry.table)) { issues.push(`unknown_table: ${entry.table}`); continue; }
    owners.set(entry.table, (owners.get(entry.table) ?? 0) + 1);
    if (!keys.has(addressKey(entry.owner))) issues.push(`unknown_table_owner: ${entry.table} names ${JSON.stringify(entry.owner)}, which is not a unit`);
  }
  for (const [table, cells] of tables) {
    const count = owners.get(table) ?? 0;
    if (count !== 1) issues.push(`${count ? "duplicate_table_owner" : "table_without_owner"}: ${table} ` +
      `(${sourceIdOf(cells[0]!)} to ${sourceIdOf(cells.at(-1)!)}) needs exactly one owner unit`);
  }
  issues.push(...siblingOrderIssues(outline.units));
  issues.push(...outsideContainerIssues(map, outline), ...profileIssues(map, outline.profile));
  const first = Math.min(...outline.units.map(unit => sourceIndexOf(map, unit.start) ?? Infinity));
  const unowned = Array.from({ length: Number.isFinite(first) ? first : map.spans.length }, (_, i) => i)
    .filter(index => !furniture.has(index) && isBody(map, index));
  if (unowned.length) issues.push(`unowned_front_matter: ${unowned.map(sourceIdOf).join(", ")} precede the first unit; ` +
    "list them as a preamble unit or as furniture");
  return issues;
}

export interface PlannedUnit {
  address: string[];
  kind: ProvisionKind;
  title: string | null;
  /** The unit's start block first, then its body and margin-note blocks in reading order. */
  blocks: number[];
  /** Leaf units are sent whole to the detail call; containers own only their heading blocks. */
  leaf: boolean;
  inferredNumber: boolean;
}

/**
 * Ownership follows from reading order: a unit owns everything up to the next unit. Tables are the exception:
 * PDFs place them away from their heading, so each table goes whole to the unit the outline names as its owner.
 */
export function planOutline(map: SourceMap, outline: Outline): PlannedUnit[] {
  const furniture = new Set(outline.furniture.map(id => sourceIndexOf(map, id)).filter((i): i is number => i !== null));
  const seen = new Set<string>();
  const units = outline.units.map(unit => ({ unit, index: sourceIndexOf(map, unit.start) }))
    .filter((entry): entry is { unit: Outline["units"][number]; index: number } => {
      const key = addressKey(entry.unit.address);
      if (entry.index === null || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => a.index - b.index);
  const keys = units.map(({ unit }) => addressKey(unit.address));
  const tables = tablesOf(map);
  const tableOwner = new Map<number, string>();
  for (const entry of outline.tables) for (const cell of tables.get(entry.table) ?? [])
    if (keys.includes(addressKey(entry.owner))) tableOwner.set(cell, addressKey(entry.owner));
  return units.map(({ unit, index }, position) => {
    const end = units[position + 1]?.index ?? map.spans.length;
    const prefix = keys[position]!.slice(0, -1);
    const number = numberOf(unit.address.at(-1)!);
    const inRange = Array.from({ length: end - index }, (_, i) => index + i)
      .filter(i => (tableOwner.get(i) ?? keys[position]) === keys[position]);
    const owned = [...tableOwner].filter(([, owner]) => owner === keys[position]).map(([cell]) => cell);
    const blocks = [...new Set([...inRange, ...owned])].filter(i => !furniture.has(i) && belongsToUnit(map, i))
      .sort((a, b) => Number(b === index) - Number(a === index) || a - b);
    return { address: unit.address, kind: unit.kind, title: unit.title, blocks,
      leaf: !keys.some((key, other) => other !== position && key.startsWith(`${prefix},`)),
      inferredNumber: Boolean(number && numberShown(map, index, number) === "suffix") };
  });
}

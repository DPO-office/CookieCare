import { z } from "zod";
import { requestStructure, type StepResult, addUsage, emptyUsage } from "./structure-request.js";
import { structureGroups } from "./structure-groups.js";
import { hashRevision } from "../schemas/common.js";
import type { SourceMap } from "./source-map.js";
import { ownedSegmentIssues } from "./owned-structure.js";
import { detectReferences } from "./reference-detection.js";
import { matchAddress } from "./citation-grammar.js";
import { AddressSchema, OUTLINE_SYSTEM_PROMPT, OutlineSchema, ProvisionKindSchema, addressKey, blockLines, blockText,
  emptyProfile, isBody, numberOf, outlineIssues, outlineView, planOutline, siblingOrderIssues, sourceIdOf, sourceIndexOf,
  type DocumentProfile, type Outline, type PlannedUnit } from "./outline.js";
import { assertProviderInput, sourceLocations, type CandidateReference, type CandidateSegment, type CandidateStructure,
  type OwnedSourcePart, type SourceAttachment, type TextRange, type StructureProvider, type StructureProviderConfig,
  type StructureProviderInput, type StructureProviderResult, type StructureProviderUsage } from "./structure-provider.js";

export interface LlmStructureCompletion {
  output: unknown;
  rawResponse: unknown;
  finishReason?: string | null;
  usage: StructureProviderUsage | null;
}
export interface LlmStructureClient {
  generate(input: { model: string; systemInstruction: string; prompt: string;
    responseSchema: unknown; signal?: AbortSignal }): Promise<LlmStructureCompletion>;
}
export class StructureOutputTruncatedError extends Error {
  constructor(message = "Structure model output was truncated") { super(message); this.name = "StructureOutputTruncatedError"; }
}
export class StructureMalformedOutputError extends Error {
  constructor(message: string) { super(message); this.name = "StructureMalformedOutputError"; }
}

const OUTLINE_REPAIR_ROUNDS = 2;
const DETAIL_REPAIR_ROUNDS = 1;

const Part = z.strictObject({ sourceId: z.string(), startQuote: z.string().nullable(), endQuote: z.string().nullable() });
export const DetailSchema = z.strictObject({
  segments: z.array(z.strictObject({ address: AddressSchema, kind: ProvisionKindSchema, bodyParts: z.array(Part),
    attachments: z.array(z.strictObject({ kind: z.string().trim().min(1), parts: z.array(Part).min(1) })),
    term: z.string().trim().min(1).nullable().default(null) })),
  references: z.array(z.strictObject({ sourceId: z.string(), quote: z.string().min(1),
    targets: z.array(AddressSchema), external: z.string().nullable() })),
  definitionScopes: z.array(z.strictObject({ sourceId: z.string(), quote: z.string().min(1),
    introduces: AddressSchema, governs: z.array(AddressSchema) })).default([]),
});
type Detail = z.infer<typeof DetailSchema>;

const MENTION_REPAIR_ROUNDS = 1;
const MentionSchema = z.strictObject({ mentions: z.array(z.strictObject({ id: z.string(),
  refersTo: z.enum(["provision", "other_instrument", "nothing"]), targets: z.array(AddressSchema),
  external: z.string().nullable(), reason: z.string() })) });
type MentionAnswers = z.infer<typeof MentionSchema>;

export const MENTION_SYSTEM_PROMPT = `A pattern scanner found these mentions in one legal unit; the unit's structure answer did
not list them as references. Decide what each one refers to, reading the words around it.
- "provision": a provision of this instrument. targets gives the full address of each one, written as the instrument's
  addresses are written; expand lists and ranges, and resolve relative mentions such as "sub-section (1)" against the unit.
- "other_instrument": a provision or part of another law. Set external to that law's name and leave targets empty.
- "nothing": not a reference, e.g. part of a heading, a quantity, a publication or body, or this instrument named as a
  whole (its own title, or "this Act" where no provision is named). Leave targets empty.
Give a short reason for each. Answer every mention id exactly once.`;
type DetailPart = z.infer<typeof Part>;

export const DETAIL_SYSTEM_PROMPT = `You split one legal unit into its structure. Its blocks are given whole, in reading order,
each as "[<sourceId> p<page> m=<printed marker>] <text>". A marker is printed numbering kept outside the block text.

Return segments: the unit itself, with its address exactly as given, and every item inside it: sub-sections, paragraphs,
clauses, points, sub-paragraphs, definitions, provisos, explanations, illustrations, tables and table rows.
- address is the full printed path and starts with the unit's address, e.g. [...unit, "(1)", "(a)"]. Use printed labels.
  For unnumbered items append a descriptive label such as "Proviso", "Explanation" or "Illustration (2)".
- A table is not a segment of its own unless it has a printed title. Each table row is a table_row segment directly
  under the item that contains the table, addressed by its printed serial number as "Row <number>"
  (e.g. [...unit, "Row 3"]); the row owns every cell of that row. A header row is owned by the item itself.
- The unit's first listed block opens it (its number or heading), even where the PDF placed it later. It is body text
  of the unit or of the item it begins, never an attachment.
- bodyParts lists only the words a segment owns directly, in the order the blocks are listed; a child's words belong
  to the child. Printed numbering such as "24." or "( 1 )" is text of the segment it numbers: never skip it.
  A part names one sourceId. startQuote and endQuote are short exact phrases copied from that block, marking where
  the part begins and ends; use null to mean the start or end of the block. Wording after a list that qualifies the
  list belongs to the item that introduced the list.
- Every block must be owned by a segment or attached to one. Margin notes, footnotes and side headings are attachments
  of the segment they describe, never body text.
- references: every mention of another provision. quote is the mention copied exactly. targets lists the full address
  of each provision it refers to in this instrument, written as the instrument's addresses are written; expand lists
  and ranges, so "Articles 15 to 17" gives three targets, and resolve relative mentions such as "sub-section (2)" or
  "this section" to full addresses. For another instrument set external to its name and leave targets empty;
  this instrument's own parts ("the Schedule", "Chapter V") are never external, but a part of another instrument
  ("the Eighth Schedule to the Constitution") is. Every reference has targets or external. A mention that names no
  provision, such as a publication ("the Official Gazette"), a body or a person, is not a reference, and neither is
  this instrument named as a whole (its own title, or "this Act" where no provision is named).
- term: for a definition segment, the term it defines exactly as printed, without quotation marks. null otherwise.
- A note on the unit's history printed after its text, such as "(Amended by ...)" or "(Added by ...)", is an attachment of
  the unit with kind "history_note", never unowned text.
- definitionScopes: each phrase in this unit that says where its definitions apply, such as "For purposes of this title:",
  "In this Act, unless the context otherwise requires," or "for the purposes of section 9" inside one definition.
  quote copies the words that state the scope. introduces is the address of the segment whose definitions it introduces:
  the unit, an item, or one definition. governs lists the full address of each unit the definitions apply in, written
  as the instrument's addresses are written; leave it empty when they apply to the whole instrument. Leave
  definitionScopes empty when the unit defines nothing or does not say where its definitions apply.
Copy quotes exactly. Do not invent text, sourceIds or provisions.`;

function findQuote(text: string, quote: string, from = 0): { index: number; length: number } | null {
  for (const candidate of [quote, quote.trim()]) {
    const index = candidate ? text.indexOf(candidate, from) : -1;
    if (index >= 0) return { index, length: candidate.length };
  }
  const words = quote.trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return null;
  const match = new RegExp(words.map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("\\s+"), "u")
    .exec(text.slice(from));
  return match ? { index: from + match.index, length: match[0].length } : null;
}

/**
 * Repeated wording resolves in reading order: the first occurrence not already claimed in the block wins.
 * When every occurrence is claimed the first is returned, and the overlap check reports it.
 */
function findUnclaimed(text: string, quote: string, claimed: TextRange[], from = 0) {
  let first: { index: number; length: number } | null = null;
  for (let hit = findQuote(text, quote, from); hit; hit = findQuote(text, quote, hit.index + 1)) {
    const { index, length } = hit;
    first ??= hit;
    if (!claimed.some(range => range.start < index + length && index < range.end)) return hit;
  }
  return first;
}

/** Block-relative ranges already located in each block. */
type Claims = Map<number, TextRange[]>;
const claim = (claims: Claims, index: number, range: TextRange) => claims.set(index, [...(claims.get(index) ?? []), range]);

function locatePart(map: SourceMap, part: DetailPart, blocks: Set<number>, claims: Claims): OwnedSourcePart | string {
  const index = sourceIndexOf(map, part.sourceId);
  if (index === null || !blocks.has(index)) return `foreign_source: ${part.sourceId} is not a block of this unit`;
  const text = blockText(map, index), offset = map.spans[index]!.start;
  let start = 0, end = text.length;
  if (part.startQuote) {
    const found = findUnclaimed(text, part.startQuote, claims.get(index) ?? []);
    if (!found) return `quote_not_found: ${part.sourceId} does not contain ${JSON.stringify(part.startQuote)}`;
    start = found.index;
  }
  if (part.endQuote) {
    const found = findQuote(text, part.endQuote, start);
    if (!found) return `quote_not_found: ${part.sourceId} does not contain ${JSON.stringify(part.endQuote)} after the start`;
    end = found.index + found.length;
  }
  if (end <= start) return `empty_part: ${part.sourceId}`;
  claim(claims, index, { start, end });
  return { sourceId: part.sourceId, start: offset + start, end: offset + end };
}

const wordsOf = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/**
 * Whether the text is exactly printed labels of this address, ending at the segment or its parent: "24." before
 * Section 24's words, "29. ( 1 )" or "8." before "(1)", "Explanation. -" before an explanation.
 */
function isPrintedLabel(text: string, address: string[]): boolean {
  const tokens = wordsOf(text);
  const levels = address.map(level => { const number = numberOf(level); return number ? [number] : wordsOf(level); });
  return [levels.length, levels.length - 1].some(end => {
    const run = levels.slice(0, Math.max(0, end)).flat();
    return tokens.length > 0 && tokens.length <= run.length &&
      tokens.every((token, i) => token === run[run.length - tokens.length + i]);
  });
}

/**
 * A segment's printed number is its text. When the model starts a part just after it, and the words between the
 * previous owned text and the part are exactly that number, the source proves the owner: extend the part over it.
 */
function claimPrintedLabels(map: SourceMap, segments: Array<{ address: string[]; body: OwnedSourcePart[] }>,
  owned: OwnedSourcePart[]) {
  for (const segment of segments) segment.body = segment.body.map(part => {
    const span = map.spans[sourceIndexOf(map, part.sourceId)!]!;
    const before = owned.filter(r => r.sourceId === part.sourceId && r.end <= part.start).map(r => r.end);
    const from = Math.max(span.start, ...before), gap = map.text.slice(from, part.start);
    if (!gap.trim() || !isPrintedLabel(gap, segment.address)) return part;
    return { ...part, start: from + gap.length - gap.trimStart().length };
  });
}

interface LocatedReference { start: number; end: number; targets: string[][]; external: string | null }
/** A mention the independent detector found, used only to ask the model about references it may have missed. */
export interface DetectedMention { block: number; start: number; end: number; text: string }
interface LocatedScope { start: number; end: number; introduces: string[]; governs: string[][] }
interface ReadDetail { segments: Array<Omit<CandidateSegment, "id">>; references: LocatedReference[];
  scopes: LocatedScope[]; issues: string[] }

const segmentOf = (map: SourceMap, address: string[], type: string, bodyRanges: OwnedSourcePart[],
  attachments: SourceAttachment[], term?: string | null): Omit<CandidateSegment, "id"> => {
  const ranges = [...bodyRanges, ...attachments.flatMap(attachment => attachment.ranges)];
  const span = ranges.length ? { start: Math.min(...ranges.map(r => r.start)), end: Math.max(...ranges.map(r => r.end)) }
    : { start: 0, end: 0 };
  return { address, type, bodyRanges, attachments, span, sourceSpans: bodyRanges.flatMap(r => sourceLocations(map, r)),
    ...(term ? { definedTerm: term } : {}) };
};

/** Locate a detail answer in the source and report everything that does not hold for any instrument. */
function readDetail(map: SourceMap, unit: PlannedUnit, detail: Detail, opening = unit.blocks[0]): ReadDetail {
  const blocks = new Set(unit.blocks);
  const issues: string[] = [];
  const unitKey = addressKey(unit.address);
  const prefix = unitKey.slice(0, -1);
  const claims: Claims = new Map();
  const locate = (parts: DetailPart[]) => parts.map(part => locatePart(map, part, blocks, claims)).filter(result => {
    if (typeof result === "string") { issues.push(result); return false; }
    return true;
  }) as OwnedSourcePart[];
  const located = detail.segments.filter(segment => {
    const key = addressKey(segment.address);
    if (key === unitKey || key.startsWith(`${prefix},`)) return true;
    issues.push(`outside_unit: ${JSON.stringify(segment.address)} does not start with ${JSON.stringify(unit.address)}`);
    return false;
  }).map(segment => ({ address: segment.address, kind: segment.kind, term: segment.kind === "definition" ? segment.term : null,
    body: locate(segment.bodyParts),
    attachments: segment.attachments.map(attachment => ({ kind: attachment.kind, ranges: locate(attachment.parts) }))
      .filter(attachment => attachment.ranges.length) }));
  claimPrintedLabels(map, located, located.flatMap(s => [...s.body, ...s.attachments.flatMap(a => a.ranges)]));
  const segments = located.map(s => segmentOf(map, s.address, s.kind, s.body, s.attachments, s.term));
  // A definition's term is a claim about its printed words: it must be there, or its uses cannot be linked.
  for (const s of located) if (s.kind === "definition") {
    const words = s.body.map(part => map.text.slice(part.start, part.end)).join(" ");
    if (!s.term) issues.push(`missing_term: ${JSON.stringify(s.address)} is a definition; give the term it defines`);
    else if (!findQuote(words.toLowerCase(), s.term.toLowerCase()))
      issues.push(`term_not_found: ${JSON.stringify(s.address)} does not print the term ${JSON.stringify(s.term)}`);
  }
  if (!segments.some(segment => addressKey(segment.address) === unitKey))
    issues.push(`missing_unit_segment: return the unit ${JSON.stringify(unit.address)} itself as a segment`);
  issues.push(...ownedSegmentIssues(map, segments), ...siblingOrderIssues(segments.map(s => ({ address: s.address, kind: s.type }))));
  const owned = segments.flatMap(s => [...s.bodyRanges, ...s.attachments.flatMap(a => a.ranges)]);
  for (const index of unit.blocks) {
    const span = map.spans[index]!;
    if (!isBody(map, index)) continue;
    const ranges = owned.filter(r => r.sourceId === sourceIdOf(index)).sort((a, b) => a.start - b.start);
    if (!ranges.length) { issues.push(`unowned_block: ${sourceIdOf(index)} is not owned by any segment`); continue; }
    let cursor = span.start;
    for (const range of ranges) {
      if (range.start < cursor) issues.push(`overlapping_parts: ${sourceIdOf(index)} at ${range.start}`);
      if (map.text.slice(cursor, range.start).trim()) issues.push(`unowned_text: ${sourceIdOf(index)} at ${cursor}`);
      cursor = Math.max(cursor, range.end);
    }
    if (map.text.slice(cursor, span.end).trim()) issues.push(`unowned_text: ${sourceIdOf(index)} at ${cursor}`);
  }
  if (opening !== undefined && blocks.has(opening) && isBody(map, opening) &&
      !segments.some(s => s.bodyRanges.some(r => r.sourceId === sourceIdOf(opening))))
    issues.push(`opening_not_body: ${sourceIdOf(opening)} opens ${JSON.stringify(unit.address)}; own it as body text, not an attachment`);
  const mentioned: Claims = new Map();
  const references = detail.references.flatMap(reference => {
    const index = sourceIndexOf(map, reference.sourceId);
    const found = index !== null && blocks.has(index)
      ? findUnclaimed(blockText(map, index), reference.quote, mentioned.get(index) ?? []) : null;
    if (!found) { issues.push(`reference_not_found: ${reference.sourceId} does not contain ${JSON.stringify(reference.quote)}`); return []; }
    if (!reference.targets.length && !reference.external) {
      issues.push(`empty_reference: ${JSON.stringify(reference.quote)} has no targets and no external instrument; give ` +
        `them, or leave it out if it names no provision`);
      return [];
    }
    claim(mentioned, index!, { start: found.index, end: found.index + found.length });
    const start = map.spans[index!]!.start + found.index;
    return [{ start, end: start + found.length, targets: reference.targets, external: reference.external }];
  });
  const scopes = detail.definitionScopes.flatMap(scope => {
    const index = sourceIndexOf(map, scope.sourceId);
    const found = index !== null && blocks.has(index) ? findQuote(blockText(map, index), scope.quote) : null;
    if (!found) { issues.push(`scope_not_found: ${scope.sourceId} does not contain ${JSON.stringify(scope.quote)}`); return []; }
    const key = addressKey(scope.introduces);
    if (key !== unitKey && !key.startsWith(`${prefix},`)) {
      issues.push(`scope_outside_unit: the definitions ${JSON.stringify(scope.quote)} introduces must be in ` +
        `${JSON.stringify(unit.address)}, not ${JSON.stringify(scope.introduces)}`);
      return [];
    }
    const start = map.spans[index!]!.start + found.index;
    return [{ start, end: start + found.length, introduces: scope.introduces, governs: scope.governs }];
  });
  return { segments, references, scopes, issues };
}

/** Detector mentions inside the unit's body that no model reference covers; the unit's own heading is not one. */
function missedMentions(map: SourceMap, unit: PlannedUnit, references: LocatedReference[], mentions: DetectedMention[]) {
  const blocks = new Set(unit.blocks), opening = unit.blocks[0];
  const heading = (m: DetectedMention) => m.block === opening && !map.text.slice(map.spans[m.block]!.start, m.start).trim();
  return mentions.filter(mention => blocks.has(mention.block) && isBody(map, mention.block) && !heading(mention) &&
    !references.some(r => r.start < mention.end && r.end > mention.start));
}

/** Numbered mentions from the regex detector; external instrument names are left to the model. */
function detectedMentions(map: SourceMap): DetectedMention[] {
  return detectReferences(map, "").references
    .filter(r => r.kind !== "external" && /\d|\(|schedule|annex/iu.test(r.exactMention))
    .map(r => ({ block: map.spans.findIndex(s => s.start <= r.start && r.start < s.end), start: r.start, end: r.end,
      text: r.exactMention })).filter(m => m.block >= 0 && m.end <= map.spans[m.block]!.end);
}

/** A container owns its heading blocks directly; margin notes stay attachments. */
function containerSegment(map: SourceMap, unit: PlannedUnit): Omit<CandidateSegment, "id"> {
  const whole = (index: number): OwnedSourcePart => ({ sourceId: sourceIdOf(index),
    start: map.spans[index]!.start, end: map.spans[index]!.end });
  const notes = unit.blocks.filter(index => !isBody(map, index)).map(whole);
  return segmentOf(map, unit.address, unit.kind, unit.blocks.filter(index => isBody(map, index)).map(whole),
    notes.length ? [{ kind: "margin_note", ranges: notes }] : []);
}

function groupContext(map: SourceMap, unit: PlannedUnit, blocks: number[]): string {
  const items = new Set(blocks.map(i => map.spans[i]!.itemRef));
  const headers = unit.blocks.filter(i => items.has(map.spans[i]!.itemRef) && map.spans[i]!.isHeader);
  const first = unit.blocks.indexOf(blocks[0]!);
  const context = [unit.title ?? "", blockText(map, unit.blocks[0]!).slice(0, 320),
    ...headers.map(i => blockText(map, i)), ...unit.blocks.slice(Math.max(0, first - 2), first).map(i => blockText(map, i).slice(-320))];
  return "Heading, column headers and preceding wording (context only): " + context.join(" | ").slice(0, 3000);
}

/** The profile as prompt context for the section calls: hypotheses to read with, not facts. */
function profileLines(profile: DocumentProfile): string[] {
  return [
    ...(profile.levels.length ? [`Levels inside a unit, as the instrument names them (outermost first): ${profile.levels
      .map(level => `${level.name} ${level.example}`).join(" > ")}`] : []),
    ...(profile.selfNames.length ? [`The instrument refers to itself as: ${profile.selfNames.map(name => JSON.stringify(name)).join(", ")}`] : []),
  ];
}

/** Regional outlines each see part of the instrument; the first answer for a field stands, names accumulate. */
function mergeProfile(into: DocumentProfile, part: DocumentProfile) {
  into.instrumentName ??= part.instrumentName;
  into.selfNames = [...new Set([...into.selfNames, ...part.selfNames])];
  if (!into.levels.length) into.levels = part.levels;
}

async function mapPool<T, R>(items: T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await run(items[index]!, index); }
  }));
  return results;
}

export const sectionStep = (index: number) => `section_${String(index + 1).padStart(3, "0")}`;

/** Read each unit whole where possible, and checkpoint independently bounded requests. */
export class OutlineStructureProvider implements StructureProvider {
  constructor(readonly configuration: StructureProviderConfig, private readonly client: LlmStructureClient,
    private readonly concurrency = Math.max(1, Number(process.env.KB_STRUCTURE_CONCURRENCY) || 4)) {}

  async extract(input: StructureProviderInput): Promise<StructureProviderResult> {
    assertProviderInput(input);
    const started = Date.now();
    const map = input.sourceMap;
    const view = outlineView(map);
    const outline = await this.readOutline(input, view);
    const units = planOutline(map, outline.value);
    const leaves = units.filter(unit => unit.leaf);
    await input.checkpoints?.save("plan", hashRevision({ configurationHash: this.configuration.configurationHash,
      outline: outline.value }), { sections: leaves.map((unit, index) => ({ step: sectionStep(index), address: unit.address })) });
    const details = await mapPool(leaves, this.concurrency, (unit, index) =>
      this.readUnit(input, unit, sectionStep(index), outline.value.scheme, outline.value.profile));

    const warnings = outline.issues.map(issue => `outline_review: ${issue}`);
    const segments: CandidateSegment[] = [];
    const ids = new Map<string, string>();
    const add = (segment: Omit<CandidateSegment, "id">) => {
      const key = addressKey(segment.address);
      if (ids.has(key)) { warnings.push(`duplicate_address: ${JSON.stringify(segment.address)}`); return; }
      const id = `seg:${segments.length + 1}`;
      ids.set(key, id);
      segments.push({ id, ...segment });
    };
    const located: LocatedReference[] = [];
    const scopes: LocatedScope[] = [];
    const missed: DetectedMention[][] = [];
    const mentions = detectedMentions(map);
    let leafIndex = 0;
    for (const unit of units) {
      if (unit.inferredNumber) warnings.push(`inferred_number: ${JSON.stringify(unit.address)} shows only part of its number`);
      if (!unit.leaf) { add(containerSegment(map, unit)); continue; }
      const detail = details[leafIndex]!;
      const read = readDetail(map, unit, detail.value);
      const root = read.segments.find(s => addressKey(s.address) === addressKey(unit.address));
      const opening = unit.blocks[0]!;
      if (root && unit.blocks.some(i => i < opening)) root.opening = { start: map.spans[opening]!.start, end: map.spans[opening]!.end };
      if (root && detail.issues.some(issue => issue.startsWith("incomplete_structure:"))) root.needsReview = true;
      warnings.push(...[...new Set([...read.issues, ...detail.issues])].map(issue => `section_review: ${JSON.stringify(unit.address)}: ${issue}`));
      if (!read.segments.some(segment => addressKey(segment.address) === addressKey(unit.address)))
        add(segmentOf(map, unit.address, unit.kind, [], []));
      read.segments.forEach(add);
      located.push(...read.references);
      scopes.push(...read.scopes);
      missed.push(missedMentions(map, unit, read.references, mentions));
      leafIndex++;
    }
    // Mentions the detail call left out are settled in a small call of their own, never by re-reading the section.
    const checks = await mapPool(leaves, this.concurrency, (unit, index) => missed[index]!.length
      ? this.checkMentions(input, unit, sectionStep(index), outline.value.scheme, outline.value.profile, missed[index]!) : Promise.resolve(null));
    const dismissedMentions: NonNullable<CandidateStructure["dismissedMentions"]> = [];
    for (const [index, check] of checks.entries()) {
      if (!check) continue;
      warnings.push(...check.issues.map(issue => `section_review: ${JSON.stringify(leaves[index]!.address)}: mention_check: ${issue}`));
      for (const { mention, answer } of check.answers) {
        if (answer.refersTo === "nothing") dismissedMentions.push({ start: mention.start, end: mention.end,
          text: mention.text, reason: answer.reason });
        else located.push({ start: mention.start, end: mention.end, targets: answer.refersTo === "provision" ? answer.targets : [],
          external: answer.refersTo === "other_instrument" ? answer.external ?? mention.text : null });
      }
    }

    // Exact address first, then the one segment whose address ends with the target component by component.
    const addressed = segments.filter(segment => segment.address).map(segment => ({ id: segment.id, address: segment.address! }));
    const resolve = (target: string[]): string | null => ids.get(addressKey(target)) ?? matchAddress(target, addressed)?.id ?? null;
    const references: CandidateReference[] = located.map(reference => {
      const targetSegmentIds = [...new Set(reference.targets.map(resolve).filter((id): id is string => !!id))];
      const unresolvedTargets = reference.external ? [] :
        reference.targets.filter(target => !resolve(target)).map(target => target.join(" / "));
      const complete = !unresolvedTargets.length;
      if (!reference.external && !complete) warnings.push(`unresolved_target: ${map.text.slice(reference.start, reference.end)}`);
      return { start: reference.start, end: reference.end, exactMention: map.text.slice(reference.start, reference.end),
        targetSegmentIds, unresolvedTargets, sourceSpans: sourceLocations(map, reference),
        targetHint: reference.external ?? (reference.targets.map(target => target.join(" / ")).join("; ") || null),
        resolutionStatus: reference.external ? "external" : complete && targetSegmentIds.length ? "resolved" : "pending" };
    });

    const definitionScopes = scopes.map(scope => {
      const governs = scope.governs.map(target => ({ target, id: resolve(target) }));
      const unresolvedGoverns = governs.filter(item => !item.id).map(item => item.target.join(" / "));
      const quote = map.text.slice(scope.start, scope.end);
      if (unresolvedGoverns.length) warnings.push(`definition_scope_target: ${JSON.stringify(scope.introduces)}: ` +
        `${JSON.stringify(quote)} names ${unresolvedGoverns.join("; ")}, which is not in the outline`);
      return { start: scope.start, end: scope.end, quote, introducesSegmentId: ids.get(addressKey(scope.introduces)) ?? null,
        governsSegmentIds: [...new Set(governs.flatMap(item => item.id ? [item.id] : []))],
        governsDocument: scope.governs.length === 0, unresolvedGoverns };
    });

    const usage: StructureProviderUsage = { inputTokens: null, outputTokens: null, totalTokens: null };
    for (const step of [outline, ...details, ...checks]) if (step) addUsage(usage, step.usage);
    return {
      candidate: { schemaVersion: 1, textHash: map.textHash, provider: "llm", model: this.configuration.model,
        promptVersion: this.configuration.promptVersion, processingStrategy: this.configuration.processingStrategy,
        segments, references, dismissedMentions, profile: outline.value.profile, definitionScopes,
        furniture: outline.value.furniture.map(id => sourceIndexOf(map, id)).filter((i): i is number => i !== null)
          .map(i => ({ start: map.spans[i]!.start, end: map.spans[i]!.end })), unresolvedItems: warnings.filter(w => w.includes("incomplete_structure:")), warnings },
      rawResponse: { outline: outline.value, outlineIssues: outline.issues,
        sections: leaves.map((unit, index) => ({ step: sectionStep(index), address: unit.address,
          calls: details[index]!.calls, issues: details[index]!.issues, detail: details[index]!.value,
          ...(checks[index] ? { mentionCheck: checks[index]!.value } : {}) })) },
      usage, durationMs: Date.now() - started,
    };
  }

  private async readOutline(input: StructureProviderInput, view: string): Promise<StepResult<Outline>> {
    const map = input.sourceMap;
    const groups = structureGroups(map, map.spans.map((_, i) => i), true);
    const lines = view.split("\n");
    const merged: Outline = { scheme: "", profile: emptyProfile(), units: [], furniture: [], tables: [] };
    const issues: string[] = [], usage = emptyUsage();
    let calls = 0;
    for (const [index, group] of groups.entries()) {
      const regional = groups.length > 1;
      const step = regional ? `outline_part_${index + 1}` : "outline";
      const context = merged.units.at(-1)?.address ?? [];
      const prompt = regional ? `Previous unit path (context only): ${JSON.stringify(context)}. Return only units starting in these blocks. A region may continue the preceding unit.\n` +
        group.map(i => lines[i]).join("\n") : view;
      const fallback: Outline = { scheme: "", profile: emptyProfile(), tables: [], furniture: [],
        units: [{ address: [`Unclassified blocks ${group[0]}–${group.at(-1)}`], kind: "unknown", title: null, start: sourceIdOf(group[0]!) }] };
      const allowed = new Set(group);
      const inRegion = (id: string) => allowed.has(sourceIndexOf(map, id) ?? -1);
      const check = (value: Outline) => regional ? [...value.units.map(u => u.start), ...value.furniture]
        .filter(id => !inRegion(id)).map(id => `outside_region: ${id}`) : outlineIssues(map, value);
      const part = prompt.length > 90_000 || group.length > 600 ?
        { value: fallback, issues: [`incomplete_structure: oversized outline region ${step}`], calls: 0, usage: null } :
        await requestStructure(input, this.client, step, [], OutlineSchema, OUTLINE_SYSTEM_PROMPT, prompt,
          check, OUTLINE_REPAIR_ROUNDS, fallback);
      addUsage(usage, part.usage);
      calls += part.calls;
      issues.push(...part.issues);
      merged.scheme ||= part.value.scheme;
      mergeProfile(merged.profile, part.value.profile);
      merged.units.push(...part.value.units.filter(u => inRegion(u.start)));
      merged.furniture.push(...part.value.furniture.filter(inRegion));
      for (const table of part.value.tables) {
        if (!merged.tables.some(t => t.table === table.table && addressKey(t.owner) === addressKey(table.owner)))
          merged.tables.push(table);
      }
    }
    return { value: merged, usage, calls, issues: [...new Set([...issues, ...outlineIssues(map, merged)])] };
  }

  /** Ask what each missed mention refers to. "Nothing" is an answer, so a false detector match closes. */
  private async checkMentions(input: StructureProviderInput, unit: PlannedUnit, step: string, scheme: string,
    profile: DocumentProfile, missed: DetectedMention[]) {
    const map = input.sourceMap, opening = unit.blocks[0]!;
    const shown = [opening, ...[...new Set(missed.map(m => m.block))].filter(i => i !== opening).sort((a, b) => a - b)];
    const lines = missed.map((mention, i) => {
      const span = map.spans[mention.block]!;
      const context = map.text.slice(Math.max(span.start, mention.start - 80), Math.min(span.end, mention.end + 80));
      return `m${i + 1} [${sourceIdOf(mention.block)}] ${JSON.stringify(mention.text)} in ${JSON.stringify(context)}`;
    });
    const prompt = [`Numbering scheme: ${scheme}`, ...profileLines(profile), `Unit: ${JSON.stringify(unit.address)} (${unit.kind})`, "Blocks:",
      blockLines(map, shown), "Mentions:", ...lines].join("\n");
    const ids = missed.map((_, i) => `m${i + 1}`);
    const check = (value: MentionAnswers) => {
      const issues = ids.filter(id => value.mentions.filter(m => m.id === id).length !== 1)
        .map(id => `unanswered_mention: answer ${id} exactly once`);
      for (const answer of value.mentions) {
        if (!ids.includes(answer.id)) issues.push(`unknown_mention: ${answer.id}`);
        else if (answer.refersTo === "provision" && !answer.targets.length) issues.push(`missing_targets: ${answer.id}`);
      }
      return issues;
    };
    const result = await requestStructure(input, this.client, `${step}_mentions`, unit.address, MentionSchema,
      MENTION_SYSTEM_PROMPT, prompt, check, MENTION_REPAIR_ROUNDS, { mentions: [] });
    const answers = ids.flatMap((id, i) => {
      const answer = result.value.mentions.find(m => m.id === id);
      return answer ? [{ mention: missed[i]!, answer }] : [];
    });
    return { ...result, answers };
  }

  private async readUnit(input: StructureProviderInput, unit: PlannedUnit, step: string, scheme: string,
    profile: DocumentProfile): Promise<StepResult<Detail>> {
    const map = input.sourceMap, groups = structureGroups(map, unit.blocks);
    const usage = emptyUsage(), issues: string[] = [];
    const merged: Detail = { segments: [], references: [], definitionScopes: [] };
    const byAddress = new Map<string, Detail["segments"][number]>();
    let calls = 0;
    // Where the previous part stopped: a long unit is read in parts, and an item continuing across the cut must
    // keep its place ("(B)" after "(v)(4)(A)" is "(v)(4)(B)", not "(a)(4)(B)").
    let openPath: string[] | null = null;
    for (const [index, blocks] of groups.entries()) {
      const grouped = groups.length > 1;
      const source = { ...unit, blocks };
      const name = grouped ? `${step}_part_${index + 1}` : step;
      const open = openPath;
      const levels = open ? Array.from({ length: open.length - unit.address.length + 1 },
        (_, i) => open.slice(0, unit.address.length + i)) : [];
      const prompt = [`Numbering scheme: ${scheme}`, ...profileLines(profile), `Unit: ${JSON.stringify(unit.address)} (${unit.kind})`,
        ...(grouped ? [groupContext(map, unit, blocks), "Use full addresses. Own only the blocks below."] : []),
        ...(open ? [`The previous part ended inside ${JSON.stringify(open)}. An item here either continues it or is the ` +
          `next item under one of these: ${levels.map(level => JSON.stringify(level)).join(", ")}.`] : []),
        "Blocks:", blockLines(map, blocks)].join("\n");
      const known = new Set([addressKey(unit.address), ...merged.segments.map(s => addressKey(s.address))]);
      const continues = (value: Detail) => {
        const here = new Set(value.segments.map(s => addressKey(s.address)));
        return value.segments.filter(s => s.address.length > unit.address.length &&
          !known.has(addressKey(s.address.slice(0, -1))) && !here.has(addressKey(s.address.slice(0, -1))))
          .map(s => `missing_parent: ${JSON.stringify(s.address)} hangs under ${JSON.stringify(s.address.slice(0, -1))}, ` +
            `which no part of this unit has${open ? `; the previous part ended inside ${JSON.stringify(open)}` : ""}`);
      };
      // Preserve the known unit and exact blocks even when finer-grained ownership cannot be extracted.
      const whole = (i: number) => ({ sourceId: sourceIdOf(i), startQuote: null, endQuote: null });
      const notes = blocks.filter(i => !isBody(map, i)).map(whole);
      const fallback: Detail = { segments: [{ address: unit.address, kind: unit.kind,
        bodyParts: blocks.filter(i => isBody(map, i)).map(whole),
        attachments: notes.length ? [{ kind: "margin_note", parts: notes }] : [], term: null }], references: [], definitionScopes: [] };
      const part: Omit<StepResult<Detail>, "usage"> & { usage: StepResult<Detail>["usage"] | null } = prompt.length > 40_000 || blocks.length > 96 || unit.kind === "unknown" && unit.address[0]?.startsWith("Unclassified blocks ") ?
        { value: fallback, issues: [`incomplete_structure: ${name}`], usage: null, calls: 0 } :
        await requestStructure(input, this.client, name, unit.address, DetailSchema, DETAIL_SYSTEM_PROMPT, prompt,
          value => [...readDetail(map, source, value, unit.blocks[0]).issues, ...continues(value)], DETAIL_REPAIR_ROUNDS, fallback);
      calls += part.calls;
      addUsage(usage, part.usage);
      issues.push(...part.issues);
      if (part.issues.some(i => i.startsWith("incomplete_structure:")))
        issues.push(`incomplete_structure: ${name} requires review of ${blocks.map(sourceIdOf).join(", ")}`);
      const allowed = new Set(blocks);
      const own = (p: { sourceId: string }) => allowed.has(sourceIndexOf(map, p.sourceId) ?? -1);
      merged.references.push(...part.value.references.filter(own));
      merged.definitionScopes.push(...part.value.definitionScopes.filter(own));
      for (const s of part.value.segments) {
        const key = addressKey(s.address);
        const prior = grouped ? byAddress.get(key) : undefined;
        const parts = s.bodyParts.filter(own);
        const attachments = s.attachments.map(a => ({ ...a, parts: a.parts.filter(own) })).filter(a => a.parts.length);
        if (prior) {
          if (prior.kind !== s.kind) issues.push(`conflicting_kind: ${key}`);
          prior.bodyParts.push(...parts);
          prior.attachments.push(...attachments);
        } else {
          const record = { ...s, bodyParts: parts, attachments };
          byAddress.set(key, record);
          merged.segments.push(record);
        }
      }
      // Answers list segments in reading order; the last one that owns words here is where this part stopped.
      openPath = part.value.segments.filter(s => s.bodyParts.some(own)).at(-1)?.address ?? openPath;
    }
    return { value: merged, issues, usage, calls };
  }
}

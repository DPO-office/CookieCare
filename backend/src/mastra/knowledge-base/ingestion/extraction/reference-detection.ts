import { hashRevision } from "../schemas/common.js";
import type { SourceMap } from "./source-map.js";
import { isRangePurelyNonSubstantive } from "./layout-zones.js";
import { sourceLocations, type SourceLocation } from "./structure-provider.js";
import { parseCitation } from "./citation-grammar.js";

export interface DetectedReference {
  id: string;
  start: number;
  end: number;
  exactMention: string;
  kind: "rule" | "section" | "article" | "schedule" | "relative" | "external" | "chapter" | "part" | "title" | "division" | "annex";
  targetHint: string;
  externalInstrumentHint: string | null;
  sourceSpans: SourceLocation[];
  resolutionStatus: "unresolved";
}
export interface ReferenceDetection {
  schemaVersion: 1;
  sourceVersionId: string;
  textHash: string;
  detectorVersion: "3";
  references: DetectedReference[];
  warnings: string[];
}

/** "section" -> "[Ss][Ee]...": words match in any case while Roman numerals stay upper case ("Rule IV", not "rule did"). */
const anyCase = (pattern: string) => pattern.replace(/[a-z]/gu, letter => `[${letter}${letter.toUpperCase()}]`);
const UNIT_WORD = anyCase("(?:articles?|sections?|rules?|regulations?|chapters?|parts?|titles?|divisions?|schedules?|annex(?:es)?|appendix|appendices|recitals?)");
const LEVEL_WORD = anyCase("(?:sub-?sections?|subdivisions?|paragraphs?|sub-?paragraphs?|clauses?|sub-?clauses?|points?|items?|indents?)");
const SUBPOINT_GROUP = String.raw`(?:\s*\(\s*[A-Za-z0-9]{1,6}\s*\))+`;
const UNIT_BASE = String.raw`(?:\d+(?:\.\d+)*[A-Za-z]{0,3}\b|[IVXLCDM]+\b)`;
const UNIT_NUMBER = String.raw`${UNIT_BASE}(?:\s*\(\s*[A-Za-z0-9]{1,6}\s*\))*`;
const UNIT_WITH_SUB = String.raw`${UNIT_BASE}${SUBPOINT_GROUP}`;
const LABEL = String.raw`(?:\(\s*[A-Za-z0-9]{1,6}\s*\)|\d+[A-Za-z]?\b)`;
const SEPARATOR = String.raw`(?:\s*,\s*${anyCase("(?:and|or)")}\s+|\s*,\s*|\s+${anyCase("(?:and|or|to|through)")}\s+|\s*[-‐-―]\s*)`;
const LEVEL_PART = String.raw`${LEVEL_WORD}\s+${LABEL}(?:${SEPARATOR}${LABEL})*`;
const ORDINAL = anyCase("(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)");
const ORDINAL_LEVEL = String.raw`(?:${anyCase("the")}\s+)?${ORDINAL}\s+${LEVEL_WORD}`;
/**
 * Every citation shape the grammar reads, as one pattern: a chain of levels ("paragraph (2) of subdivision (m) of",
 * "the second subparagraph of") ending in a list or range of numbered units (including shared-anchor subpoint lists
 * like "Article 22(1) and (4)"), "this <unit or level>", a bare list of levels, or a schedule by name.
 */
const CITATION = new RegExp(String.raw`\b(?:(?:${LEVEL_PART}|${ORDINAL_LEVEL})\s+${anyCase("of")}\s+(?:${anyCase("the")}\s+)?)*(?:` +
  String.raw`${UNIT_WORD}\s+(?:${UNIT_WITH_SUB}(?:${SEPARATOR}(?:${UNIT_NUMBER}|${SUBPOINT_GROUP}))*|${UNIT_NUMBER}(?:${SEPARATOR}${UNIT_NUMBER})*)|` +
  String.raw`${anyCase("this")}\s+(?:${UNIT_WORD}|${LEVEL_WORD})\b|` +
  String.raw`${LEVEL_PART}|${ORDINAL}\s+${anyCase("(?:schedule|annex)")}\b|${anyCase("the")}\s+${anyCase("(?:schedule|annex)")}\b)`, "gu");
const EXTERNAL = /\b(?:(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,8}\s+)?(?:Act|Code|Regulation|Directive|Convention)[,\s]+\d{4}(?:\/\d+)?|[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,8}\s+(?:Act|Code|Regulation|Directive|Convention)(?:,?\s+\d{4})?|(?:Regulation|Directive|Decision)\s+(?:\([A-Z]{2,6}\)\s+)?(?:No\.?\s*)?\d{1,4}\/\d{1,4}(?:\/[A-Z]{2,6})?|(?:Act|Statute|Law|Ordinance|Code)\s+(?:No\.?\s*)?\d+\s+of\s+\d{4})\b/gu;

const NAMED_KINDS: Array<DetectedReference["kind"]> = ["rule", "section", "article", "schedule", "chapter", "part",
  "title", "division", "annex"];

/** The unit a citation names, else "relative" to where it is printed; null when the grammar cannot read it. */
function citationKind(mention: string): DetectedReference["kind"] | null {
  const parsed = parseCitation(mention);
  if (!parsed) return null;
  const anchor = [...parsed.targets, ...parsed.ranges.map(range => range.from)][0]?.anchor;
  const kind = anchor && "kind" in anchor ? anchor.kind : null;
  return NAMED_KINDS.find(item => item === kind) ?? "relative";
}

/** Every citation the grammar reads in a piece of text, e.g. "This subdivision" in "This subdivision shall not apply". */
export function citationsIn(text: string): Array<{ start: number; end: number; text: string }> {
  return [...text.matchAll(CITATION)].filter(match => citationKind(match[0]))
    .map(match => ({ start: match.index, end: match.index + match[0].length, text: match[0] }));
}

/** Independent of the structure model: a recall check, so mentions the model missed remain visible for review. */
export function detectReferences(map: SourceMap, sourceVersionId: string): ReferenceDetection {
  const references: DetectedReference[] = [];
  const warnings: string[] = [];
  const found = [...[...map.text.matchAll(CITATION)].map(match => ({ match, kind: citationKind(match[0]) })),
    ...[...map.text.matchAll(EXTERNAL)].map(match => ({ match, kind: "external" as const }))];
  for (const { match, kind } of found) {
    // The grammar is the one reader of citations; a match it cannot read is not reported as one.
    if (!kind) continue;
    const start = match.index, end = start + match[0].length;
    if (isRangePurelyNonSubstantive(map, start, end)) continue;
    const sourceSpans = sourceLocations(map, { start, end });
    if (!sourceSpans.length || sourceSpans.some(span => span.physicalPage === null)) {
      warnings.push(`Reference has uncertain PDF location: ${match[0]} at ${start}`);
    }
    const exactMention = map.text.slice(start, end);
    references.push({ id: hashRevision({ sourceVersionId, textHash: map.textHash, start, end, kind }),
      start, end, exactMention, kind, targetHint: exactMention,
      externalInstrumentHint: kind === "external" ? exactMention : null,
      sourceSpans, resolutionStatus: "unresolved" });
  }
  references.sort((a, b) => a.start - b.start || a.end - b.end || a.kind.localeCompare(b.kind));
  return { schemaVersion: 1, sourceVersionId, textHash: map.textHash,
    detectorVersion: "3", references, warnings };
}

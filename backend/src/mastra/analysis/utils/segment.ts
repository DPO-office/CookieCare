import type { Block, Definition, DocumentReference, DocumentWindow, Section } from "../schemas/document.js";

/**
 * Splits plain document text into sections and blocks with exact character offsets. This is a reading aid for
 * locating and citing; assessors still read whole sections, so a missed heading never hides text.
 */

const KEYWORD_SECTION = /^(section|clause|article|art\.|annex|schedule|appendix|exhibit|attachment|part|chapter)\s+([0-9]+[A-Z]?(?:\.[0-9]+)*|[IVXLC]+|[A-Z])(?![\w/])[.:)]?/i;
/**
 * "1. Scope", "2) Term", "1.1 The Processor". A bare number needs its "." or ")" and a dotted number needs a capital
 * after it, so a sentence wrapped onto a new line ("…within\n72 hours of…") never starts a fake clause.
 */
const NUMBERED_SECTION = /^(?:([0-9]{1,3}(?:\.[0-9]{1,3}){0,4})[.)]\s+(?=[A-Za-z(“"'])|([0-9]{1,3}(?:\. ?[0-9]{1,3}){1,4})\s+(?=[A-Z(“"']))/;
const ROMAN_SECTION = /^([IVXLC]{1,6})\.\s+(?=[A-Z])/;
const LIST_ITEM = /^\(?([a-z]{1,2}|[ivx]{1,5}|[0-9]{1,2})\)\s+/;
const STANDALONE_KEYWORDS = new Set(["annex", "schedule", "appendix", "exhibit", "attachment", "part", "chapter"]);
const ANNEX_REF = /^(Annex|Schedule|Appendix|Exhibit|Attachment) [^ ]+$/;

/** A keyword heading, unless the line goes on as a sentence ("Section 5 of this Agreement…" wrapped onto a new line). */
function keywordHeading(line: string): RegExpExecArray | null {
  // Headings are capitalised; "section 7 (hereinafter…" at a line start is a wrapped sentence.
  if (/^[a-z]/.test(line)) return null;
  const match = KEYWORD_SECTION.exec(line);
  return match && !/^\s*[a-z,;]/.test(line.slice(match[0].length)) ? match : null;
}

/** A line compared across pages: digits and spacing ignored, so "Page 3 of 20" and "Page 4 of 20" are one line. */
function furnitureKey(line: string): string {
  return line.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

/**
 * Running headers and footers: lines among the first or last three of a page that repeat on at least three pages
 * and a quarter of all pages. They are kept as text (offsets never move) but never open or split a clause.
 */
export function pageFurniture(text: string, pageBreaks: number[]): Set<string> {
  const found = new Set<string>();
  if (pageBreaks.length < 3) return found;
  const pagesWith = new Map<string, Set<number>>();
  pageBreaks.forEach((start, page) => {
    const end = pageBreaks[page + 1] ?? text.length;
    const lines = text.slice(start, end).split("\n").map(l => l.trim()).filter(Boolean);
    for (const line of [...lines.slice(0, 3), ...lines.slice(-3)]) {
      if (line.length > 120) continue;
      const key = furnitureKey(line);
      const letters = key.replace(/[^a-z]/g, "").length;
      // Too short to be a header, or a bare clause number such as "5." that merely starts several pages.
      if (letters > 0 && letters < 3) continue;
      if (!letters && !/^[-–—\s([]*#[-–—\s)\]]*$/.test(key)) continue;
      pagesWith.set(key, (pagesWith.get(key) ?? new Set()).add(page));
    }
  });
  const needed = Math.max(3, Math.ceil(pageBreaks.length / 4));
  for (const [key, pages] of pagesWith) if (pages.size >= needed) found.add(key);
  return found;
}

function numberedRef(line: string): string | null {
  const match = NUMBERED_SECTION.exec(line);
  // PDF text sometimes splits a number after its dot ("11. 4 The security…"): the ref is still "11.4".
  return match ? match[1] ?? match[2]!.replace(/\s+/g, "") : null;
}

/** "Schedules" → "schedule", "Annexes" → "annex", "Appendices" → "appendix". */
function singular(keyword: string): string {
  const k = keyword.toLowerCase();
  if (k === "annexes") return "annex";
  if (k === "appendices") return "appendix";
  return k.replace(/s$/, "");
}

interface Paragraph { start: number; end: number; furniture?: boolean }

function paragraphs(text: string, furniture: Set<string>): Paragraph[] {
  const out: Paragraph[] = [];
  const lineRe = /[^\n]*(?:\n|$)/g;
  let current: Paragraph | null = null;
  for (let m = lineRe.exec(text); m && m[0].length > 0; m = lineRe.exec(text)) {
    const lineStart = m.index;
    const raw = m[0].replace(/\n$/, "");
    const trimmed = raw.trim();
    if (!trimmed) { if (current) { out.push(current); current = null; } continue; }
    const lead = raw.length - raw.trimStart().length;
    const start = lineStart + lead, end = lineStart + raw.trimEnd().length;
    if (furniture.has(furnitureKey(trimmed))) {
      if (current) out.push(current);
      out.push({ start, end, furniture: true });
      current = null;
      continue;
    }
    const numberedStart = !!keywordHeading(trimmed) || numberedRef(trimmed) !== null || ROMAN_SECTION.test(trimmed) ||
      LIST_ITEM.test(trimmed);
    const startsNew = numberedStart || isHeadingLine(trimmed);
    // An ALL-CAPS paragraph or a heading wrapped over two lines continues while the lines stay in capitals.
    if (current && !numberedStart && isCapsLine(trimmed) && isPlainCaps(text.slice(current.start, current.end))) current.end = end;
    else if (current && !startsNew && !endsHeading(text.slice(current.start, current.end))) current.end = end;
    else { if (current) out.push(current); current = { start, end }; }
  }
  if (current) out.push(current);
  return out;
}

function isCapsLine(line: string): boolean {
  const letters = line.replace(/[^A-Za-z]/g, "");
  return letters.length >= 4 && letters === letters.toUpperCase();
}

/** A paragraph in capitals that is not a numbered or keyword heading ("BY CLICKING…", a wrapped title). */
function isPlainCaps(paragraph: string): boolean {
  const t = paragraph.trim();
  return isCapsLine(t) && !keywordHeading(t) && numberedRef(t) === null && !ROMAN_SECTION.test(t) && !LIST_ITEM.test(t) &&
    !/[.;:]$/.test(t);
}

function isHeadingLine(line: string): boolean {
  if (line.length > 90 || /[.;:,]$/.test(line)) return false;
  const letters = line.replace(/[^A-Za-z]/g, "");
  return letters.length >= 4 && letters === letters.toUpperCase();
}

function endsHeading(paragraph: string): boolean {
  return isHeadingLine(paragraph.trim()) || !!keywordHeading(paragraph.trim()) && paragraph.trim().length < 90 &&
    !/[.;]$/.test(paragraph.trim());
}

function keywordRef(keyword: string, number: string): { ref: string; level: number } {
  const k = keyword.toLowerCase().replace(".", "");
  if (STANDALONE_KEYWORDS.has(k)) return { ref: `${k[0]!.toUpperCase()}${k.slice(1)} ${number}`, level: 1 };
  return { ref: number, level: number.split(".").length };
}

export function pageAt(pageBreaks: number[], offset: number): number | null {
  if (!pageBreaks.length) return null;
  let page = 1;
  for (let i = 0; i < pageBreaks.length; i++) if (pageBreaks[i]! <= offset) page = i + 1;
  return page;
}

export function segment(text: string, pageBreaks: number[] = []): { sections: Section[]; blocks: Block[] } {
  const sections: Section[] = [{ id: "s0", ref: null, heading: "(preamble)", level: 0, start: 0, end: text.length,
    parentId: null, blockIds: [] }];
  const blocks: Block[] = [];
  const open: Section[] = [];
  let current = sections[0]!;
  let annexContext: Section | null = null;

  for (const p of paragraphs(text, pageFurniture(text, pageBreaks))) {
    const body = text.slice(p.start, p.end);
    if (p.furniture) {
      const block: Block = { id: `b${blocks.length + 1}`, start: p.start, end: p.end, page: pageAt(pageBreaks, p.start),
        kind: "furniture", sectionId: current.id, ref: null };
      blocks.push(block);
      current.blockIds.push(block.id);
      continue;
    }
    let match: RegExpExecArray | null;
    let numbered: string | null;
    let ref: string | null = null, level = 0, kind: Block["kind"] = "text";
    if ((match = keywordHeading(body))) ({ ref, level } = keywordRef(match[1]!, match[2]!));
    else if ((numbered = numberedRef(body)) !== null && !/^\d{4}\b/.test(body)) {
      // "7.0" is clause 7 written with a zero, the parent of 7.1, 7.2 (live MSA 2026-12-04: as a level-2 section, 7.1-7.9
      // were its siblings, so reading clause 7 missed them, and 2.0-18.0 all sat under clause 1).
      ref = numbered; level = ref.replace(/(\.0+)+\.?$/, "").split(".").length;
      // Numbering restarts inside an annex: keep the annex as the parent so "1." there is not the main "1.".
      if (annexContext) { ref = `${annexContext.ref}, ${ref}`; level += 1; }
    } else if ((match = ROMAN_SECTION.exec(body))) { ref = match[1]!; level = 1; }
    else if (isHeadingLine(body.split("\n")[0]!.trim()) && isCapsLine(body)) {
      // An unnumbered heading ("SECURITY MEASURES", "AVAILABILITY") sits inside the numbered part it appears in,
      // so it never closes an open appendix or clause.
      const numbered = [...open].reverse().find(s => s.ref !== null);
      level = numbered ? numbered.level + 1 : 1;
    }

    const isListItem = !ref && LIST_ITEM.test(body);
    if (ref !== null || (level >= 1 && !isListItem)) {
      while (open.length && open[open.length - 1]!.level >= level) open.pop();
      const parent = open[open.length - 1] ?? null;
      const section: Section = { id: `s${sections.length}`, ref, heading: firstLine(body), level, start: p.start,
        end: p.end, parentId: parent?.id ?? null, blockIds: [] };
      sections.push(section);
      open.push(section);
      current = section;
      // Once an annex starts, later plain numbering belongs to it until the next annex.
      if (ref && ANNEX_REF.test(ref)) annexContext = section;
      kind = body.length < 120 && !/[.;]$/.test(body.trim()) ? "heading" : "text";
    } else if (isListItem) kind = "list_item";

    const itemRef = kind === "list_item" ? `${current.ref ?? ""}(${LIST_ITEM.exec(body)![1]})` : null;
    const block: Block = { id: `b${blocks.length + 1}`, start: p.start, end: p.end, page: pageAt(pageBreaks, p.start),
      kind, sectionId: current.id, ref: itemRef };
    blocks.push(block);
    current.blockIds.push(block.id);
  }

  // A section's range covers its own blocks and every descendant's, so reading a section never drops a sub-clause.
  const byId = new Map(sections.map(s => [s.id, s]));
  for (const s of sections) {
    const last = s.blockIds.length ? blocks[Number(s.blockIds[s.blockIds.length - 1]!.slice(1)) - 1]! : null;
    s.end = last ? last.end : s.start;
  }
  for (let i = sections.length - 1; i > 0; i--) {
    const s = sections[i]!, parent = s.parentId ? byId.get(s.parentId) : null;
    if (parent && s.end > parent.end) parent.end = s.end;
  }
  sections[0]!.end = text.length;
  return { sections, blocks };
}

function firstLine(body: string): string {
  const line = body.split("\n")[0]!.trim();
  return line.length > 140 ? `${line.slice(0, 137)}...` : line;
}

const DEFINITION_MEANS = /[“"]([A-Z][^”"\n]{1,80})[”"]\s*(?:,\s*)?(?:means|shall mean|has the meaning|shall have the meaning|refers to|includes)\b/g;
const DEFINITION_INLINE = /\((?:the|each,? an?|together,? the|collectively,? the|hereinafter(?: referred to as)?|referred to as)?\s*[“"]([A-Z][^”"\n]{1,60})[”"]\)/g;

export function findDefinitions(text: string, blocks: Block[]): Definition[] {
  const found = new Map<string, Definition>();
  const blockAt = (offset: number) => blocks.find(b => b.start <= offset && offset < b.end);
  for (const [re, priority] of [[DEFINITION_MEANS, true], [DEFINITION_INLINE, false]] as const) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const term = m[1]!.trim(), block = blockAt(m.index);
      if (!block || (found.has(term.toLowerCase()) && !priority)) continue;
      if (found.has(term.toLowerCase())) continue;
      found.set(term.toLowerCase(), { term, sectionId: block.sectionId, start: block.start, end: block.end,
        text: text.slice(block.start, block.end) });
    }
  }
  return [...found.values()];
}

const INTERNAL_REFERENCE = /\b([Ss]ections?|[Cc]lauses?|[Aa]rticles?|[Pp]aragraphs?|[Aa]nnex(?:es)?|[Ss]chedules?|[Aa]ppendix|[Aa]ppendices|[Ee]xhibits?|[Aa]ttachments?)\s+([0-9]+[A-Z]?(?:\.[0-9]+)*(?:\([a-z0-9]+\))*|[IVXLC]+\b|[A-Z]\b)/g;
const LAW_CONTEXT = /^\s*(?:of\s+(?:the\s+)?)?(?:GDPR|Regulation|Directive|Act|Code|CCPA|CPRA|DPDPA|UK GDPR|\(EU\)|EU)\b/i;
const EXTERNAL_DOCUMENT = /\b(?:the|our|its|any)\s+((?:[A-Z][\w&-]*\s){0,5}(?:Agreement|Policy|Terms(?: of (?:Service|Use))?|Addendum|Order Form|Statement of Work|SOW|MSA|Standard Contractual Clauses))\b/g;
/** A URL without the full stop or comma that ends the sentence it sits in. */
const URL = /\bhttps?:\/\/[^\s)>\]"”]+?(?=[.,;:]?(?:[\s)>\]"”]|$))/g;

export function findReferences(text: string, sections: Section[], blocks: Block[]): DocumentReference[] {
  const refs: DocumentReference[] = [];
  const blockAt = (offset: number) => blocks.find(b => b.start <= offset && offset < b.end);
  const byRef = new Map(sections.filter(s => s.ref).map(s => [s.ref!.toLowerCase(), s]));
  INTERNAL_REFERENCE.lastIndex = 0;
  for (let m = INTERNAL_REFERENCE.exec(text); m; m = INTERNAL_REFERENCE.exec(text)) {
    if (LAW_CONTEXT.test(text.slice(m.index + m[0].length, m.index + m[0].length + 30))) continue;
    const block = blockAt(m.index);
    if (!block) continue;
    const keyword = singular(m[1]!);
    const number = m[2]!.replace(/\(.*$/, "");
    const key = (STANDALONE_KEYWORDS.has(keyword) ? `${keyword} ${number}` : number).toLowerCase();
    // "see schedule 11.4" in a document with no Schedule 11.4 means its clause 11.4.
    const target = byRef.get(key) ?? (key !== number.toLowerCase() ? byRef.get(number.toLowerCase()) : undefined) ?? null;
    refs.push({ fromSectionId: block.sectionId, mention: m[0], start: m.index, end: m.index + m[0].length,
      targetSectionId: target?.id ?? null, external: false });
  }
  for (const re of [EXTERNAL_DOCUMENT, URL]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      const block = blockAt(m.index);
      if (!block) continue;
      refs.push({ fromSectionId: block.sectionId, mention: (m[1] ?? m[0]).trim(), start: m.index,
        end: m.index + m[0].length, targetSectionId: null, external: true });
    }
  }
  return refs;
}

/** Above this the assessor reads evidence packs, not the whole text: recall drops in the middle of very long inputs. */
export const FULL_READING_TOKEN_LIMIT = Number(process.env.ANALYSIS_FULL_READING_TOKENS ?? 30_000);
export const WINDOW_TOKENS = Number(process.env.ANALYSIS_WINDOW_TOKENS ?? 16_000);

export interface ReadingLimits { fullReadingTokens?: number; windowTokens?: number }

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

interface Unit { sectionId: string; start: number; end: number }

/**
 * Windows are runs of whole sections. A section too big for one window is replaced by its own lead-in plus its
 * children, recursively, so a 200-page schedule still splits at clause boundaries. Each window repeats the previous
 * window's last unit, so a clause that leans on the one before it is read with it.
 */
export function planWindows(text: string, sections: Section[], blocks: Block[], limits: ReadingLimits = {}): DocumentWindow[] {
  const full = limits.fullReadingTokens ?? FULL_READING_TOKEN_LIMIT, size = limits.windowTokens ?? WINDOW_TOKENS;
  if (estimateTokens(text) <= full) return [];
  const children = new Map<string, Section[]>();
  for (const s of sections) if (s.parentId) children.set(s.parentId, [...(children.get(s.parentId) ?? []), s]);
  const blockById = new Map(blocks.map(b => [b.id, b]));
  const tokens = (u: Unit) => estimateTokens(text.slice(u.start, u.end));
  /** A section's own blocks in runs that fit a window. One block is never split, even if it alone is too big. */
  const blockRuns = (sectionId: string, blockIds: string[]): Unit[] => {
    const runs: Unit[] = [];
    for (const block of blockIds.map(id => blockById.get(id)).filter((b): b is Block => !!b)) {
      const last = runs.at(-1);
      if (last && estimateTokens(text.slice(last.start, block.end)) <= size) last.end = block.end;
      else runs.push({ sectionId, start: block.start, end: block.end });
    }
    return runs;
  };
  const unitsOf = (s: Section): Unit[] => {
    const whole = { sectionId: s.id, start: s.start, end: s.end };
    if (tokens(whole) <= size) return [whole];
    const kids = children.get(s.id) ?? [];
    // Too big: its own text (the lead-in, or all of it for an unnumbered section) in runs, then each child.
    return [...blockRuns(s.id, s.blockIds), ...kids.flatMap(unitsOf)];
  };
  const preamble = sections[0]!;
  const units: Unit[] = [
    ...blockRuns(preamble.id, preamble.blockIds),
    ...sections.filter(s => s.id !== preamble.id && !s.parentId).flatMap(unitsOf),
  ];
  const windows: DocumentWindow[] = [];
  let group: Unit[] = [];
  const flush = () => {
    if (!group.length) return;
    windows.push({ index: windows.length, sectionIds: [...new Set(group.map(u => u.sectionId))], start: group[0]!.start,
      end: Math.max(...group.map(u => u.end)) });
  };
  for (const unit of units) {
    const groupTokens = group.reduce((n, u) => n + tokens(u), 0);
    if (group.length && groupTokens + tokens(unit) > size) {
      const overlap = group.at(-1)!;
      flush();
      group = tokens(overlap) + tokens(unit) <= size ? [overlap] : [];
    }
    group.push(unit);
  }
  flush();
  return windows;
}

import type { AnalysisDocument, DocumentLink, FetchedSource } from "../schemas/document.js";
import { estimateTokens, findDefinitions, findReferences, FULL_READING_TOKEN_LIMIT, pageAt, planWindows, segment } from "./segment.js";
import type { ReadingLimits } from "./segment.js";
import { findSection } from "./render.js";

export interface DocumentInput {
  id: string;
  sessionId: string;
  name: string;
  order: number;
  text: string;
  pageBreaks?: number[];
  derivedFrom?: { docId: string; sectionRef: string } | null;
  limits?: ReadingLimits;
  /** PDF link annotations from extraction (see ExtractedLink in utils/extractText). */
  links?: { url: string; page: number; anchorText: string }[];
  fetched?: FetchedSource | null;
}

/** Turns extracted text into a readable, citable document. Deterministic: same text, same blocks. */
export function buildDocument(input: DocumentInput): AnalysisDocument {
  const { text, pageBreaks } = normalizeLineEnds(input.text, input.pageBreaks ?? []);
  const { sections, blocks } = segment(text, pageBreaks);
  const tokenEstimate = estimateTokens(text);
  const warnings: string[] = [];
  if (!text.trim()) warnings.push("No text could be extracted. The file may be a scanned image without a text layer.");
  if (pageBreaks.length > 1 && text.length / pageBreaks.length < 300)
    warnings.push("Very little text per page. Parts of the file may be scanned images; quotes from those parts cannot be checked.");
  const odd = (text.match(/[�]/g) ?? []).length;
  if (odd > 20) warnings.push("The text contains unreadable characters; some quotes may not match the original.");
  if (sections.length <= 1 && text.length > 5_000)
    warnings.push("No numbered clauses were recognised; clause references in the report use block ids and pages.");
  return {
    id: input.id, sessionId: input.sessionId, name: input.name, order: input.order, uploadedAt: new Date().toISOString(),
    text, pageBreaks, blocks, sections, definitions: findDefinitions(text, blocks),
    references: findReferences(text, sections, blocks), tokenEstimate,
    readingMode: tokenEstimate <= (input.limits?.fullReadingTokens ?? FULL_READING_TOKEN_LIMIT) ? "full" : "windowed",
    windows: planWindows(text, sections, blocks, input.limits), profile: null, derivedFrom: input.derivedFrom ?? null, warnings,
    links: collectLinks(text, pageBreaks, input.links ?? []), fetched: input.fetched ?? null,
  };
}

const TEXT_URL = /\bhttps?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/gi;

/** One entry per URL: annotations first (they may have no printed URL), then URLs written in the text. Web links only. */
export function collectLinks(text: string, pageBreaks: number[], annotations: { url: string; page: number; anchorText: string }[]): DocumentLink[] {
  const byUrl = new Map<string, DocumentLink>();
  const web = (url: string) => /^https?:\/\//i.test(url) && !url.includes("...");
  for (const a of annotations) {
    if (!web(a.url)) continue;
    const link = byUrl.get(a.url);
    if (!link) byUrl.set(a.url, { url: a.url, pages: [a.page], anchorText: a.anchorText.slice(0, 160), source: "annotation" });
    else {
      if (!link.pages.includes(a.page)) link.pages.push(a.page);
      if (a.anchorText.length > link.anchorText.length) link.anchorText = a.anchorText.slice(0, 160);
    }
  }
  for (const m of text.matchAll(TEXT_URL)) {
    const url = m[0];
    const page = pageAt(pageBreaks, m.index!) ?? 1;
    const around = text.slice(Math.max(0, m.index! - 80), m.index! + url.length + 40).replace(/\s+/g, " ").trim();
    const link = byUrl.get(url);
    if (!link) byUrl.set(url, { url, pages: [page], anchorText: around.slice(0, 160), source: "text" });
    else {
      if (link.source === "annotation") link.source = "both";
      if (!link.pages.includes(page)) link.pages.push(page);
    }
  }
  return [...byUrl.values()].map(l => ({ ...l, pages: l.pages.sort((a, b) => a - b) }));
}

/** "\r\n" → "\n" and lone "\r" → "\n", moving page-break offsets back by the characters removed before them. */
export function normalizeLineEnds(raw: string, rawBreaks: number[]): { text: string; pageBreaks: number[] } {
  const removedBefore: number[] = [];
  let text = "";
  for (let i = 0; i < raw.length; i++) {
    removedBefore[i] = i - text.length;
    if (raw[i] === "\r") { if (raw[i + 1] !== "\n") text += "\n"; continue; }
    text += raw[i];
  }
  removedBefore[raw.length] = raw.length - text.length;
  const pageBreaks = rawBreaks.map(b => b - (removedBefore[Math.min(Math.max(b, 0), raw.length)] ?? 0));
  return { text, pageBreaks };
}

export interface HypotheticalEdit { sectionRef: string; replacementText: string }

/**
 * A what-if copy of a document with one or more sections replaced. Sections are located on the original text, checked
 * for overlaps, and spliced from bottom to top so offsets stay exact.
 */
export function deriveHypotheticalMany(doc: AnalysisDocument, edits: HypotheticalEdit[], newId: string): AnalysisDocument {
  if (!edits.length) throw new Error("At least one section replacement is required.");
  const targets = edits.map(edit => {
    const section = findSection(doc, edit.sectionRef);
    if (!section || section.id === "s0") throw new Error(`Section "${edit.sectionRef}" was not found in ${doc.name}`);
    return { edit, section };
  });
  const sorted = [...targets].sort((a, b) => a.section.start - b.section.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.section.start < sorted[i - 1]!.section.end) {
      throw new Error(`Sections "${sorted[i - 1]!.edit.sectionRef}" and "${sorted[i]!.edit.sectionRef}" overlap and cannot both be replaced at once.`);
    }
  }
  let text = doc.text;
  for (const { edit, section } of [...sorted].reverse()) {
    text = `${text.slice(0, section.start)}${keepNumbering(text, section, edit.replacementText.trim())}${text.slice(section.end)}`;
  }
  const refs = edits.map(e => e.sectionRef).join(", ");
  const originId = doc.derivedFrom?.docId ?? doc.id;
  const originRef = doc.derivedFrom ? `${doc.derivedFrom.sectionRef}, ${refs}` : refs;
  const baseName = doc.name.replace(/ \(what-if:.*\)$/, "");
  const derived = buildDocument({ id: newId, sessionId: doc.sessionId, name: `${baseName} (what-if: ${originRef} changed)`,
    order: doc.order, text, derivedFrom: { docId: originId, sectionRef: originRef } });
  return { ...derived, profile: doc.profile };
}

/**
 * The replacement keeps the section's number (and its title, when the title is a line of its own), so the changed
 * section can still be found as "2.5" in the what-if copy. Replacement text that already starts with the number is used as is.
 */
function keepNumbering(text: string, section: { ref: string | null; heading: string; start: number; end: number }, replacement: string): string {
  if (!section.ref || replacement.startsWith(section.ref)) return replacement;
  const original = text.slice(section.start, section.end);
  const firstLine = original.split("\n", 1)[0]!.trim();
  const rest = original.slice(original.indexOf("\n") + 1).trim();
  const titleLine = original.includes("\n") && rest.length > 0 && firstLine.startsWith(section.ref) && firstLine.length <= 120 &&
    !/[.;:]$/.test(firstLine);
  return titleLine ? `${firstLine}\n${replacement}` : `${section.ref} ${replacement}`;
}

/** A what-if copy of a document with one section replaced. Checked like any other document and marked hypothetical. */
export function deriveHypothetical(doc: AnalysisDocument, sectionRef: string, replacementText: string, newId: string): AnalysisDocument {
  return deriveHypotheticalMany(doc, [{ sectionRef, replacementText }], newId);
}

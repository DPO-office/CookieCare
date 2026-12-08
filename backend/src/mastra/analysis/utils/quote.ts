import type { AnalysisDocument } from "../schemas/document.js";
import type { ModelQuote, Quote } from "../schemas/common.js";

export type QuoteCheck =
  | { status: "exact" | "normalized"; quote: Quote }
  | { status: "elsewhere"; quote: Quote; note: string }
  | { status: "missing"; note: string };

const MIN_QUOTE_CHARS = 8;

/** Characters PDF extraction moves around: whitespace, line-break hyphens ("sub-\nprocessor", "pro-\ncessor"), dashes. */
const IGNORED = /[\s­\-‐‑‒–—]/;

/**
 * Compares letters and punctuation only: whitespace and dashes are dropped and quote marks unified, keeping a map
 * back to original offsets so the stored quote is always the document's own text. Skipped ranges (running page
 * headers and footers) are left out, so a quote that runs across a page break still matches.
 */
function normalize(text: string, skip: [number, number][] = []): { value: string; map: number[] } {
  let value = "";
  const map: number[] = [];
  let s = 0;
  for (let i = 0; i < text.length; i++) {
    while (s < skip.length && skip[s]![1] <= i) s++;
    if (s < skip.length && skip[s]![0] <= i) continue;
    const ch = text[i]!;
    if (IGNORED.test(ch)) continue;
    value += ch.replace(/[“”„]/, "\"").replace(/[‘’‚]/, "'").toLowerCase();
    map.push(i);
  }
  return { value, map };
}

function locate(doc: AnalysisDocument, start: number, end: number, needle: string): { start: number; end: number; exact: boolean } | null {
  const haystack = doc.text.slice(start, end);
  const exact = haystack.indexOf(needle);
  if (exact >= 0) return { start: start + exact, end: start + exact + needle.length, exact: true };
  const skip = doc.blocks.filter(b => b.kind === "furniture" && b.end > start && b.start < end)
    .map(b => [Math.max(b.start, start) - start, Math.min(b.end, end) - start] as [number, number]);
  const h = normalize(haystack, skip), n = normalize(needle.trim()).value;
  if (n.length < 6) return null;
  const at = h.value.indexOf(n);
  if (at < 0) return null;
  return { start: start + h.map[at]!, end: start + h.map[at + n.length - 1]! + 1, exact: false };
}

/**
 * Finds a model's quote in the named block first (continuing into the next block when only a page header or footer
 * lies between), then anywhere in the document. Never invents text.
 */
export function checkQuote(doc: AnalysisDocument, quote: ModelQuote): QuoteCheck {
  const words = quote.text.trim();
  if (words.length < MIN_QUOTE_CHARS) return { status: "missing", note: `Quote "${words}" is too short to verify` };
  const index = doc.blocks.findIndex(b => b.id === quote.blockId);
  if (index >= 0) {
    const block = doc.blocks[index]!;
    let last = index;
    if (doc.blocks[index + 1]?.kind === "furniture") {
      while (doc.blocks[last + 1]?.kind === "furniture") last++;
      if (doc.blocks[last + 1]) last++;
    }
    const hit = locate(doc, block.start, doc.blocks[last]!.end, words);
    if (hit) return { status: hit.exact ? "exact" : "normalized",
      quote: { docId: doc.id, start: hit.start, end: hit.end, text: doc.text.slice(hit.start, hit.end) } };
  }
  const anywhere = locate(doc, 0, doc.text.length, words);
  if (anywhere) return { status: "elsewhere", note: `Quote found outside block ${quote.blockId}`,
    quote: { docId: doc.id, start: anywhere.start, end: anywhere.end, text: doc.text.slice(anywhere.start, anywhere.end) } };
  return { status: "missing", note: `Quote not found in ${doc.name}: "${words.slice(0, 80)}"` };
}

/** True when a quote's offsets still point at the same words. */
export function quoteIsExact(doc: AnalysisDocument, quote: Quote): boolean {
  return doc.id === quote.docId && doc.text.slice(quote.start, quote.end) === quote.text;
}

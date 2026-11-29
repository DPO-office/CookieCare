import type { SourceMap } from "./source-map.js";
import type { TextRange } from "./structure-provider.js";

export interface TextPiece extends TextRange { textStart: number; textEnd: number }
export interface LocatedText { start: number; end: number; text: string; textPieces?: TextPiece[] }

const markerCache = new WeakMap<object, Map<number, string>>();
/**
 * Printed numbering Docling kept outside a block's text, keyed by the block's start offset, joined as printed:
 * "37." + "(1) The…" reads "37. (1) The…", "1798." + "105. …" reads "1798.105. …". Markers without a letter or
 * digit are Docling's default bullet for any list item, not printed text.
 */
function markersOf(map: Pick<SourceMap, "text" | "spans">): Map<number, string> {
  let markers = markerCache.get(map.spans);
  if (!markers) {
    markers = new Map();
    for (const span of map.spans) {
      const marker = span.marker?.trim(), text = map.text.slice(span.start, span.end);
      if (!marker || !/[\p{L}\p{N}]/u.test(marker) || text.startsWith(marker)) continue;
      markers.set(span.start, marker.endsWith(".") && /^\d/u.test(text) ? marker : `${marker} `);
    }
    markerCache.set(map.spans, markers);
  }
  return markers;
}

/**
 * Assemble exact source slices, reading as printed: a block's detached marker is restored before it.
 * Inserted markers and separators have no source coordinates.
 */
export function assembleText(map: Pick<SourceMap, "text" | "spans">, ranges: TextRange[]): { text: string; textPieces: TextPiece[] } {
  const source = map.text, markers = markersOf(map);
  let text = "";
  const textPieces: TextPiece[] = [];
  for (const range of ranges) {
    if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 0 ||
        range.end <= range.start || range.end > source.length) throw new Error("Invalid owned source range");
    if (text) text += "\n";
    const marker = markers.get(range.start);
    if (marker) text += marker;
    const textStart = text.length;
    text += source.slice(range.start, range.end);
    textPieces.push({ ...range, textStart, textEnd: text.length });
  }
  return { text, textPieces };
}

/** Convert an assembled-text match to exact source ranges, including cross-piece quotes. */
export function sourceRangesForText(value: LocatedText, start: number, end: number): TextRange[] {
  if (start < 0 || end > value.text.length || end <= start) return [];
  if (!value.textPieces) return [{ start: value.start + start, end: value.start + end }];
  return value.textPieces.filter(p => p.textStart < end && p.textEnd > start).map(p => ({
    start: p.start + Math.max(start, p.textStart) - p.textStart,
    end: p.start + Math.min(end, p.textEnd) - p.textStart,
  }));
}

export function singleSourceRange(value: LocatedText, start: number, end: number): TextRange | null {
  const ranges = sourceRangesForText(value, start, end);
  return ranges.length === 1 && ranges[0]!.end - ranges[0]!.start === end - start ? ranges[0]! : null;
}

export function mergeSourceRanges(ranges: TextRange[]): TextRange[] {
  const result: TextRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = result.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else result.push({ start: range.start, end: range.end });
  }
  return result;
}

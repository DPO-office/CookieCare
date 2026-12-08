import type { SourceMap } from "./source-map.js";
import { blockText } from "./outline.js";

// Input length and item count are separate limits. Even very short numbered items expand into JSON.
export function structureGroups(map: SourceMap, blocks: number[], outline = false): number[][] {
  const maxChars = outline ? 80_000 : 24_000;
  const maxItems = outline ? 600 : 72;
  const groups: number[][] = [];
  let current: number[] = [], chars = 0, boundary = 0;
  const weight = (i: number) => 80 + Math.min(map.spans[i]!.end - map.spans[i]!.start, outline ? 120 : Infinity);
  for (let pos = 0; pos < blocks.length;) {
    const first = blocks[pos++]!, span = map.spans[first]!;
    const atom = [first];
    if (span.kind === "table_cell") {
      let lastRow = (span.row ?? 0) + (span.rowSpan || 1) - 1;
      while (pos < blocks.length) {
        const i = blocks[pos]!, next = map.spans[i]!;
        if (next.itemRef !== span.itemRef || next.kind !== "table_cell" ||
          (span.row != null && next.row != null && next.row > lastRow)) break;
        lastRow = Math.max(lastRow, (next.row ?? 0) + (next.rowSpan || 1) - 1);
        atom.push(i);
        pos++;
      }
    }
    const cost = atom.reduce((n, i) => n + weight(i), 0);
    const startsItem = span.kind === "table_cell" || Boolean(span.marker) ||
      /^\s*(?:\(\s*[a-z\d]+\s*\)|(?:article|section|chapter|part)\s)/iu.test(blockText(map, first));
    if (current.length && (chars + cost > maxChars || current.length + atom.length > maxItems)) {
      const cut = !startsItem && boundary > current.length / 2 ? boundary : current.length;
      groups.push(current.splice(0, cut));
      boundary = 0;
      chars = current.reduce((n, i) => n + weight(i), 0);
      if (current.length && (chars + cost > maxChars || current.length + atom.length > maxItems)) {
        groups.push(current);
        current = [];
        chars = 0;
      }
    }
    if (startsItem) boundary = current.length;
    current.push(...atom);
    chars += cost;
  }
  if (current.length) groups.push(current);
  return groups;
}

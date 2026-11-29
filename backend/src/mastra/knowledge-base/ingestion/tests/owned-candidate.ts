import type { SourceMap } from "../extraction/source-map.js";
import { sourceLocations, type CandidateReference, type CandidateSegment, type CandidateStructure,
  type OwnedSourcePart } from "../extraction/structure-provider.js";

/** A whole source block by index, or an exact [start, end) range of map text. */
export type Part = number | [number, number];

export function ownedPart(map: SourceMap, part: Part): OwnedSourcePart {
  if (typeof part === "number") return { sourceId: `src:${part}`, start: map.spans[part]!.start, end: map.spans[part]!.end };
  const index = map.spans.findIndex(span => span.start <= part[0] && span.end >= part[1]);
  if (index < 0) throw new Error(`Range ${part[0]}-${part[1]} is not inside one block`);
  return { sourceId: `src:${index}`, start: part[0], end: part[1] };
}

/** Range of the first occurrence of `text` in the map, for readable fixtures. */
export const rangeOf = (map: SourceMap, text: string, from = 0): [number, number] => {
  const start = map.text.indexOf(text, from);
  if (start < 0) throw new Error(`Fixture text not found: ${text}`);
  return [start, start + text.length];
};

export function ownedSegment(map: SourceMap, id: string, address: string[], type: string, parts: Part[],
  attachments: Array<{ kind: string; parts: Part[] }> = []): CandidateSegment {
  const bodyRanges = parts.map(part => ownedPart(map, part));
  const attached = attachments.map(a => ({ kind: a.kind, ranges: a.parts.map(part => ownedPart(map, part)) }));
  const all = [...bodyRanges, ...attached.flatMap(a => a.ranges)];
  return { id, address, type, bodyRanges, attachments: attached,
    span: all.length ? { start: Math.min(...all.map(r => r.start)), end: Math.max(...all.map(r => r.end)) } : { start: 0, end: 0 },
    sourceSpans: bodyRanges.flatMap(r => sourceLocations(map, r)) };
}

export function ownedCandidate(map: SourceMap, segments: CandidateSegment[],
  references: CandidateReference[] = []): CandidateStructure {
  return { schemaVersion: 1, textHash: map.textHash, provider: "llm", model: "mock", promptVersion: "test",
    processingStrategy: "test", segments, references, unresolvedItems: [], warnings: [] };
}

/** Minimal Docling document: one paragraph per text, all on page 1 unless pages are given. */
export function doclingTexts(texts: string[], pages: number[] = texts.map(() => 1)) {
  return { pages: Object.fromEntries([...new Set(pages)].map(page => [String(page), { page_no: page }])),
    body: { children: texts.map((_, i) => ({ $ref: `#/texts/${i}` })) }, tables: [],
    texts: texts.map((text, i) => ({ self_ref: `#/texts/${i}`, text, label: "paragraph", prov: [{ page_no: pages[i] }] })) };
}

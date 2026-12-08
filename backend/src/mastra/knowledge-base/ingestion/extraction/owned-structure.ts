import { hashRevision } from "../schemas/common.js";
import type { SourceMap } from "./source-map.js";
import { addressKey } from "./outline.js";
import { sourceLocations, type CandidateSegment, type CandidateStructure, type TextRange } from "./structure-provider.js";
import type { DraftProvision } from "./reconstruct.js";
import { assembleText, mergeSourceRanges } from "./owned-text.js";

/** Units numbered once across an instrument; a citation starts at the nearest one, as lawyers cite ("Section 8(2)"). */
const CITABLE = new Set(["preamble", "recital", "section", "article", "rule", "schedule", "annex"]);
const joinCitation = (parts: string[]) => parts.reduce((value, part) =>
  !value ? part : part.startsWith("(") ? value + part : `${value}, ${part}`, "");

/**
 * Citation per segment: from the nearest citable unit down, skipping untitled tables. Containers such as
 * chapters stay in the path, and join a citation only where two provisions would otherwise cite alike.
 */
function citations(segments: CandidateSegment[]): Map<string, string> {
  const kinds = new Map(segments.map(s => [addressKey(s.address), s.type]));
  const kindAt = (address: string[], i: number) => kinds.get(addressKey(address.slice(0, i + 1)));
  const starts = new Map(segments.map(s => [s.id,
    s.address.reduce((found, _, i) => CITABLE.has(kindAt(s.address, i) ?? "") ? i : found, 0)]));
  const natural = new Map(starts);
  const byKey = new Map(segments.map(s => [addressKey(s.address), s]));
  const cite = (s: CandidateSegment) => joinCitation(s.address.slice(starts.get(s.id)!)
    .filter((_, j, rest) => j === rest.length - 1 || kindAt(s.address, starts.get(s.id)! + j) !== "table"));
  for (let round = 0; round < 8; round++) {
    const groups = new Map<string, CandidateSegment[]>();
    for (const s of segments) groups.set(cite(s).toLowerCase(), [...(groups.get(cite(s).toLowerCase()) ?? []), s]);
    const widen = [...groups.values()].filter(group => group.length > 1).flat().filter(s => starts.get(s.id)! > 0);
    if (!widen.length) break;
    for (const s of widen) starts.set(s.id, starts.get(s.id)! - 1);
    // Items cited through the same unit ("Section 1, Explanation") widen with it, top-down.
    for (const s of [...segments].sort((a, b) => a.address.length - b.address.length)) {
      const parent = byKey.get(addressKey(s.address.slice(0, -1)));
      if (parent && natural.get(s.id) === natural.get(parent.id))
        starts.set(s.id, Math.min(starts.get(s.id)!, starts.get(parent.id)!));
    }
  }
  return new Map(segments.map(s => [s.id, cite(s)]));
}

/** Build model-owned legal units. A parent is found by exact address, never by numbering guesses. */
export function buildOwnedProvisions(map: SourceMap, candidate: CandidateStructure, sourceVersionId: string) {
  const warnings = [...candidate.warnings, ...candidate.unresolvedItems, ...map.warnings];
  const bySegment = new Map(candidate.segments.map(s => [s.id, hashRevision({ sourceVersionId,
    address: s.address, bodyRanges: s.bodyRanges, segmentId: s.id })]));
  const byAddress = new Map(candidate.segments.map(s => [addressKey(s.address), s.id]));
  const parentOf = new Map(candidate.segments.map(s => [s.id,
    s.address.length > 1 ? byAddress.get(addressKey(s.address.slice(0, -1))) ?? null : null]));
  const children = new Map<string, string[]>();
  for (const segment of candidate.segments) {
    const parent = parentOf.get(segment.id);
    if (parent) children.set(parent, [...(children.get(parent) ?? []), segment.id]);
    else if (segment.address.length > 1) warnings.push(`missing_parent:${segment.id}`);
  }
  const byId = new Map(candidate.segments.map(s => [s.id, s]));
  const allRanges = (id: string): TextRange[] => [...byId.get(id)!.bodyRanges,
    ...(children.get(id) ?? []).flatMap(allRanges)];
  const citationOf = citations(candidate.segments);
  // Text reads as printed: the opening block first, then everything else in source order.
  const textRanges = (segment: CandidateSegment): TextRange[] => {
    const all = allRanges(segment.id), opening = segment.opening;
    if (!opening) return mergeSourceRanges(all);
    const opens = (r: TextRange) => r.start >= opening.start && r.end <= opening.end;
    return [...mergeSourceRanges(all.filter(opens)), ...mergeSourceRanges(all.filter(r => !opens(r)))];
  };
  const provisions: DraftProvision[] = candidate.segments.map(segment => {
    const ranges = textRanges(segment);
    const citation = citationOf.get(segment.id)!;
    const ancestors: string[] = [];
    for (let parent = parentOf.get(segment.id); parent; parent = parentOf.get(parent)) ancestors.unshift(bySegment.get(parent)!);
    const parent = parentOf.get(segment.id);
    return { id: bySegment.get(segment.id)!, candidateSegmentId: segment.id,
      parentId: parent ? bySegment.get(parent)! : null,
      kind: segment.type, originalType: segment.type, label: segment.address.at(-1)!,
      canonicalCitation: citation, address: segment.address, ownRanges: segment.bodyRanges,
      attachments: segment.attachments, ...assembleText(map, ranges),
      start: ranges.length ? Math.min(...ranges.map(r => r.start)) : segment.span.start,
      end: ranges.length ? Math.max(...ranges.map(r => r.end)) : segment.span.end,
      sourceSpans: ranges.flatMap(r => sourceLocations(map, r)),
      childIds: (children.get(segment.id) ?? []).map(id => bySegment.get(id)!),
      structuralPath: segment.address, inheritedParentIds: ancestors,
      ...(segment.type === "table_row" ? { tableItemRef: map.spans.find(s => s.kind === "table_cell" &&
        segment.bodyRanges.some(r => r.start < s.end && r.end > s.start))?.itemRef } : {}),
      ...(segment.needsReview ? { incompleteStructure: true } : {}),
      ...(segment.definedTerm ? { definedTerm: segment.definedTerm } : {}),
      status: "candidate",
    };
  });
  return { provisions, warnings, bySegment };
}

/** Cheap checks on owned segments. They report conflicts; they never invent replacement structure. */
export function ownedSegmentIssues(map: SourceMap, segments: Array<Pick<CandidateSegment, "address" | "bodyRanges">>): string[] {
  const issues: string[] = [];
  const addressed = new Set<string>();
  const ranges: TextRange[] = [];
  for (const segment of segments) {
    const label = JSON.stringify(segment.address);
    const key = addressKey(segment.address);
    if (addressed.has(key)) issues.push(`duplicate_address: ${label}`);
    addressed.add(key);
    // The first part may be an opening heading the PDF placed late; the rest follow reading order.
    let previous = -1;
    for (const [index, range] of segment.bodyRanges.entries()) {
      if (index > 1 && range.start < previous) issues.push(`source_order: ${label} parts are not in reading order`);
      if (index > 0) previous = range.end;
      if (ranges.some(r => r.start < range.end && r.end > range.start))
        issues.push(`duplicate_ownership: ${label} owns text another segment owns`);
      ranges.push(range);
      if (map.spans.some(s => s.layoutZone && s.layoutZone !== "main" && s.start < range.end && s.end > range.start))
        issues.push(`non_body_source: ${label} owns a margin note or page furniture; attach it instead`);
    }
  }
  return [...new Set(issues)];
}

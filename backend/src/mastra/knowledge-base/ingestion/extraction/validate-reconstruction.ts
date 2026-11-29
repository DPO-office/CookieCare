import { assembleText } from "./owned-text.js";
import type { SourceMap } from "./source-map.js";
import { isSubstantiveZone } from "./layout-zones.js";
import type { ReconstructionDraft } from "./reconstruct.js";
import type { DocumentModel } from "./document-model.js";

export interface SourceValidationIssue {
  code: "missing_page" | "unmapped_source" | "unclassified_text" |
    "invalid_provision_span" | "invalid_source_location" | "unresolved_reference" | "missing_structure" |
    "unknown_structure" | "hierarchy_cycle" | "invalid_parent_containment" | "damaged_table" |
    "unresolved_footnote" | "unavailable_external_source" | "incomplete_context" | "source_quality" |
    "duplicate_ownership" | "body_attachment_conflict" | "invalid_address" | "unreconciled_boundary" | "heuristic_relationship" | "duplicate_citation" | "missing_numbered_boundary";
  detail: string;
  /** The provision or edge the issue concerns, when it concerns one; review shows it there. */
  provisionId?: string;
  relationshipId?: string;
}

export interface SourceValidationReport {
  schemaVersion: 1;
  sourceVersionId: string;
  textHash: string;
  status: "needs_review" | "candidate_ready";
  issues: SourceValidationIssue[];
}

/** Independent coverage checks over the original page inventory and exact source map. */
export function validateReconstruction(sourceVersionId: string, map: SourceMap,
  draft: ReconstructionDraft, document?: DocumentModel): SourceValidationReport {
  const issues: SourceValidationIssue[] = [];
  const add = (code: SourceValidationIssue["code"], detail: string,
    item: Pick<SourceValidationIssue, "provisionId" | "relationshipId"> = {}) => issues.push({ code, detail, ...item });
  for (const page of map.pages) {
    if (page.status !== "mapped" || page.itemCount === 0) {
      add("missing_page", `Physical page ${page.physicalPage} has no mapped content`);
    }
  }
  for (const span of map.spans) {
    if (span.page === null || span.page < 1 || span.page > map.pages.length) {
      add("unmapped_source", `Source item ${span.itemRef} has uncertain physical page`);
    }
  }
  if (draft.sourceVersionId !== sourceVersionId || draft.textHash !== map.textHash) {
    throw new Error("Reconstruction does not match the source map");
  }
  if (!draft.provisions.length) add("missing_structure", "No provisions were reconstructed");
  const named = (id: string) => {
    const p = draft.provisions.find(item => item.id === id);
    return p?.canonicalCitation ?? p?.label ?? "this article";
  };
  const citations = new Map<string, string>();
  for (const provision of draft.provisions) {
    const citation = provision.address ? JSON.stringify(provision.address) : provision.canonicalCitation;
    if (!citation || !provision.address && !/^(?:Section|Article|Rule)\s+\S/u.test(citation)) continue;
    const existing = citations.get(citation);
    if (existing && existing !== provision.id) add("duplicate_citation", `Duplicate citation ${provision.canonicalCitation ?? provision.label ?? citation}`, { provisionId: provision.id });
    else citations.set(citation, provision.id);
  }
  for (const span of map.spans.filter(s => s.kind === "text" && isSubstantiveZone(s.layoutZone) && !["page_header", "page_footer"].includes(s.blockType ?? ""))) {
    for (const marker of map.text.slice(span.start, span.end).matchAll(/(?:^|\n)[ \t]*(?:\d+[a-z]?\.[ \t]+|\((?:\d+[a-z]?|[a-z]|[ivxlcdm]+)\)[ \t]+)/giu)) {
      const start = span.start + marker.index! + marker[0].search(/\S/u);
      if (!draft.provisions.some(p => p.start === start)) add("missing_numbered_boundary", `Numbered source opening at ${start} has no distinct provision`);
    }
  }
  for (const provision of draft.provisions) {
    let preservesText = false;
    try {
      if (provision.textPieces) {
        const assembled = assembleText(map, provision.textPieces);
        preservesText = assembled.text === provision.text && assembled.textPieces.every((p, i) =>
          p.textStart === provision.textPieces![i]!.textStart && p.textEnd === provision.textPieces![i]!.textEnd);
      } else preservesText = map.text.slice(provision.start, provision.end) === provision.text;
    } catch { /* Invalid saved source ranges must become review issues, not crash validation. */ }
    if (provision.start < 0 || provision.end > map.text.length ||
        provision.end <= provision.start ||
        !preservesText) {
      add("invalid_provision_span", "This article does not preserve exact source wording", { provisionId: provision.id });
    }
    if (provision.ownRanges) {
      const parent = draft.provisions.find(p => p.id === provision.parentId);
      if (!provision.address?.length || (parent?.address &&
          JSON.stringify(provision.address.slice(0, -1)) !== JSON.stringify(parent.address)) ||
          (!provision.parentId && (provision.address?.length ?? 0) > 1))
        add("invalid_address", "This article has a missing or inconsistent parent address", { provisionId: provision.id });
      for (const range of provision.ownRanges) {
        if (!provision.textPieces?.some(p => p.start <= range.start && p.end >= range.end))
          add("invalid_provision_span", "Owned source text is missing from this article", { provisionId: provision.id });
        if (map.spans.some(s => !isSubstantiveZone(s.layoutZone) && s.start < range.end && s.end > range.start))
          add("body_attachment_conflict", "This article includes text classified outside the document body", { provisionId: provision.id });
        for (const other of draft.provisions) if (other.id > provision.id &&
          other.ownRanges?.some(r => r.start < range.end && r.end > range.start))
          add("duplicate_ownership", `Source text overlaps with ${named(other.id)}`, { provisionId: provision.id });
        if (draft.provisions.some(p => p.attachments?.some(a => a.ranges.some(r =>
          r.start < range.end && r.end > range.start))))
          add("body_attachment_conflict", "This article's text is also classified as an attachment", { provisionId: provision.id });
      }
    }
    if (provision.kind === "unknown") add("unknown_structure", "This article could not be classified into a known type", { provisionId: provision.id });
    if (["paragraph", "subsection", "point"].includes(provision.kind) && !/[.!?;:]\s*$/u.test(provision.text)) {
      const next = draft.provisions.filter(p => p.start >= provision.end && p.id !== provision.id &&
        p.kind === provision.kind && p.parentId === provision.parentId).sort((a, b) => a.start - b.start)[0];
      const lastPage = provision.sourceSpans.at(-1)?.physicalPage;
      const nextPage = next?.sourceSpans[0]?.physicalPage;
      if (next && lastPage && nextPage === lastPage + 1 && /^\s*\p{Ll}/u.test(next.text)) {
        add("unreconciled_boundary", `Possible cross-page continuation into ${named(next.id)}; explicit evidence required`, { provisionId: provision.id });
      }
    }
    if (provision.parentId) {
      const parent = draft.provisions.find(item => item.id === provision.parentId);
      const attachedTableRow = parent && ["table_row", "table"].includes(provision.kind) && provision.tableItemRef &&
        ["schedule", "annex"].includes(parent.kind) && parent.sourceSpans.some(location =>
          map.spans.some(span => span.itemRef === location.itemRef && span.parentRef === provision.tableItemRef));
      if (!parent || !attachedTableRow && (parent.start > provision.start || parent.end < provision.end)) {
        add("invalid_parent_containment", "Parent section does not span this article's text", { provisionId: provision.id });
      }
      const seen = new Set([provision.id]);
      let cursor = parent;
      while (cursor) {
        if (seen.has(cursor.id)) { add("hierarchy_cycle", "This article is part of a hierarchy cycle", { provisionId: provision.id }); break; }
        seen.add(cursor.id);
        cursor = cursor.parentId ? draft.provisions.find(item => item.id === cursor!.parentId) : undefined;
      }
    }
    for (const location of provision.sourceSpans) {
      if (!map.spans.some(span => span.itemRef === location.itemRef &&
          span.page === location.physicalPage && span.start <= location.start &&
          span.end >= location.end)) {
        add("invalid_source_location", "This article has an unmatched PDF page location", { provisionId: provision.id });
      }
    }
  }
  for (const gap of draft.unresolvedText) {
    if (gap.text.trim()) add("unclassified_text", `Source text ${gap.start}-${gap.end} is unclassified`);
  }
  for (const span of map.spans) {
    if (!isSubstantiveZone(span.layoutZone)) continue;
    if (!map.text.slice(span.start, span.end).trim()) continue;
    const intervals = draft.provisions.flatMap(p => [...(p.textPieces ?? [{ start: p.start, end: p.end }]),
        ...(p.attachments ?? []).flatMap(a => a.ranges)])
      .filter(r => r.start < span.end && r.end > span.start)
      .map(r => ({ start: Math.max(span.start, r.start), end: Math.min(span.end, r.end) }))
      .sort((a, b) => a.start - b.start);
    let coveredUntil = span.start;
    for (const interval of intervals) {
      if (interval.start > coveredUntil && map.text.slice(coveredUntil, interval.start).trim()) break;
      coveredUntil = Math.max(coveredUntil, interval.end);
    }
    if (coveredUntil < span.end && map.text.slice(coveredUntil, span.end).trim()) {
      add("unclassified_text", `Mapped item ${span.itemRef} is not within a complete provision`);
    }
  }
  for (const relation of draft.relationships) {
    const completeRange = relation.status === "proposed" && relation.rangeTarget?.complete === true &&
      relation.targetProvisionIds.length > 0;
    if (relation.status !== "proposed" || relation.semanticStatus === "needs_review" || !relation.sourceProvisionId ||
        (!relation.targetProvisionId && !completeRange)) {
      add("unresolved_reference", `Reference ${relation.exactMention} needs review`, { relationshipId: relation.id, provisionId: relation.sourceProvisionId ?? undefined });
    }
  }
  if (document) {
    if (document.textHash !== map.textHash || document.sourceVersionId !== sourceVersionId) {
      throw new Error("Document model does not match the source map");
    }
    for (const table of document.tables) for (const issue of table.issues) {
      add("damaged_table", issue.replace(/_/g, " "));
    }
    for (const footnote of document.footnotes) {
      if (footnote.status === "unresolved") add("unresolved_footnote", "This footnote is not attached to any article", { provisionId: footnote.footnoteProvisionId });
      else add("heuristic_relationship", "This footnote has a provisional attachment", { provisionId: footnote.footnoteProvisionId });
    }
    for (const definition of document.definitionScopes.filter(scope => scope.reviewStatus === "needs_review")) {
      add("heuristic_relationship", "This definition has a provisional scope", { provisionId: definition.definitionProvisionId });
    }
    for (const relation of document.relationships) if (relation.status === "external_unavailable") {
      add("unavailable_external_source", `External target unavailable for ${relation.exactMention}`);
    }
    // Other laws are reported per relationship above. A broken link is flagged on the article that holds it, not on
    // every article whose context reaches it: one bad citation in Section 28(11) must not flag thirty articles.
    // Only what concerns this article's own context remains: parts cut for size, or a dependency that is missing.
    for (const manifest of document.contextManifests) if (!manifest.internallyComplete) {
      const cut = manifest.omitted.map(item => named(item.provisionId));
      const missing = manifest.missingTargetIds.map(named);
      if (!cut.length && !missing.length) continue;
      add("incomplete_context", [
        cut.length ? `Its context is too long to send whole: ${cut.length} provision(s) it depends on were left out (${cut.slice(0, 3).join(", ")}${cut.length > 3 ? ", …" : ""})` : "",
        missing.length ? `It depends on ${missing.slice(0, 3).join(", ")}, which is missing from the extraction` : "",
      ].filter(Boolean).join(". "), { provisionId: manifest.targetProvisionId });
    }
    for (const issue of document.sourceQualityIssues) add("source_quality", issue.detail);
  }
  if (map.warnings.length || draft.warnings.length) {
    add("unmapped_source", "Extraction or reconstruction reported warnings requiring review");
  }
  return { schemaVersion: 1, sourceVersionId, textHash: map.textHash,
    status: issues.length ? "needs_review" : "candidate_ready", issues };
}

import { hashRevision } from "../schemas/common.js";
import type { SourceMap, SourceSpan } from "./source-map.js";
import type { DraftProvision, DraftRelationship, ReconstructionDraft } from "./reconstruct.js";
import { collectDefinitions, definitionScopeFor, type DefinitionScopeReading } from "./definitions.js";
import { ownSourceRanges, relationshipUsable } from "./graph-evidence.js";

export interface DocumentDirectoryEntry {
  provisionId: string;
  kind: string;
  label: string | null;
  structuralPath: string[];
  parentId: string | null;
  start: number;
  end: number;
  reviewStatus: "candidate" | "needs_review";
}

export interface ReconstructedTableCell {
  row: number;
  column: number;
  rowSpan: number;
  columnSpan: number;
  text: string;
  isHeader: boolean;
  sourceStarts: number[];
  pages: number[];
}

export interface ReconstructedTable {
  id: string;
  provisionId: string | null;
  sourceItemRefs: string[];
  cells: ReconstructedTableCell[];
  headerCells: Array<{ row: number; column: number; text: string }>;
  continuationStatus: "single_block" | "continued" | "uncertain";
  reviewStatus: "candidate" | "needs_review";
  issues: string[];
}

export interface DefinitionScope extends DefinitionScopeReading {
  definitionProvisionId: string;
  /** Only a scope two independent readings agree on stands without review. */
  reviewStatus: "candidate" | "needs_review";
}

export interface FootnoteAttachment {
  footnoteProvisionId: string;
  targetProvisionId: string | null;
  status: "proposed" | "unresolved";
  reviewStatus: "requires_review";
  basis: "nearest_preceding_provision" | "none";
}

export interface InferredLinkCandidate {
  sourceProvisionId: string;
  targetProvisionId: string;
  kind: "interprets";
  evidenceTerms: string[];
  reviewStatus: "requires_review";
}

export interface ContextManifest {
  targetProvisionId: string;
  includedProvisionIds: string[];
  selections: Array<{ provisionId: string; reason: "target" | "parent_condition" | "explicit_reference" | "contained_provision" | "incoming_modifier" }>;
  unresolvedRelationshipIds: string[];
  unavailableExternalRelationshipIds: string[];
  missingTargetIds: string[];
  selectedPaths: Array<{ provisionId: string; path: string[] }>;
  omitted: Array<{ provisionId: string; reason: "character_limit" | "cycle" }>;
  characterCount: number;
  /** Everything it needs from this instrument was found and fits. */
  internallyComplete: boolean;
  /** Other laws it depends on, listed rather than hidden; they are not in the knowledge base. */
  externalDependencies: Array<{ relationshipId: string; instrument: string }>;
  /** Internally complete and depends on no other law. */
  complete: boolean;
  parentConditionRanges?: Array<{ provisionId: string; start: number; end: number; text: string }>;
  conditions?: Array<{ relationshipId: string; text: string; applicability: "requires_case_facts" }>;
}

export interface DocumentModel {
  schemaVersion: 1;
  sourceVersionId: string;
  textHash: string;
  directory: DocumentDirectoryEntry[];
  tables: ReconstructedTable[];
  footnotes: FootnoteAttachment[];
  attachments?: Array<{ ownerProvisionId: string; kind: string; ranges: Array<{ start: number; end: number }> }>;
  definitionScopes: DefinitionScope[];
  relationships: DraftRelationship[];
  inferredLinkCandidates: InferredLinkCandidate[];
  contextManifests: ContextManifest[];
  sourceQualityIssues: Array<{ code: string; detail: string; page: number | null; sourceId: string | null }>;
  reviewStatus: "candidate" | "needs_review";
}

function ownerOf(span: SourceSpan, provisions: DraftProvision[]): DraftProvision | null {
  return provisions.filter(provision => provision.start <= span.start && provision.end >= span.end)
    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] ?? null;
}

function buildTables(map: SourceMap, provisions: DraftProvision[]): ReconstructedTable[] {
  const sourceTables = new Map<string, SourceSpan[]>();
  for (const span of map.spans.filter(item => item.kind === "table_cell")) {
    sourceTables.set(span.itemRef, [...(sourceTables.get(span.itemRef) ?? []), span]);
  }
  // Docling item references identify physical table objects. Keep them distinct even
  // when two tables share a schedule or annex owner.
  const groups = new Map<string, SourceSpan[]>();
  for (const [key, spans] of sourceTables) {
    const owners = provisions.filter(p => p.kind === "table" && p.ownRanges &&
      spans.every(s => p.textPieces?.some(r => r.start <= s.start && r.end >= s.end)));
    const group = owners.length === 1 ? `owned:${owners[0]!.id}` : key;
    groups.set(group, [...(groups.get(group) ?? []), ...spans]);
  }
  return [...groups.entries()].map(([key, spans]) => {
    const tableStart = Math.min(...spans.map(span => span.start));
    const tableEnd = Math.max(...spans.map(span => span.end));
    const captionRefs = new Set(map.spans.filter(span => span.parentRef === key).map(span => span.itemRef));
    const captionOwner = provisions.find(provision => ["schedule", "annex"].includes(provision.kind) &&
      provision.sourceSpans.some(location => captionRefs.has(location.itemRef)));
    const owner = (key.startsWith("owned:") ? provisions.find(p => p.id === key.slice(6)) : null) ?? captionOwner ?? provisions.filter(provision => provision.kind !== "table_row" &&
      provision.start <= tableStart && provision.end >= tableEnd)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] ?? null;
    const logicalRows = provisions.filter(p => p.kind === "table_row" && p.ownRanges &&
      spans.some(s => p.ownRanges!.some(r => r.start <= s.start && r.end >= s.end)))
      .sort((a, b) => a.start - b.start);
    const cells = new Map<string, ReconstructedTableCell>();
    const issues: string[] = [];
    for (const span of spans) {
      const rowOwner = key.startsWith("owned:") ? logicalRows.findIndex(p =>
        p.ownRanges!.some(r => r.start <= span.start && r.end >= span.end)) : -1;
      const row = rowOwner >= 0 ? rowOwner : span.row ?? -1, column = span.column ?? -1;
      if (row < 0 || column < 0) issues.push(`missing_coordinates:${span.itemRef}:${span.start}`);
      issues.push(...(span.extractionWarnings ?? []).map(warning => `${warning}:${span.itemRef}:${span.start}`));
      const cellKey = `${rowOwner >= 0 ? "owned" : span.itemRef}:${row}:${column}`;
      const existing = cells.get(cellKey);
      if (existing) {
        existing.text += `\n${map.text.slice(span.start, span.end)}`;
        existing.sourceStarts.push(span.start);
        if (span.page !== null && !existing.pages.includes(span.page)) existing.pages.push(span.page);
      } else cells.set(cellKey, { row, column, rowSpan: span.rowSpan ?? 1, columnSpan: span.columnSpan ?? 1,
        text: map.text.slice(span.start, span.end), isHeader: span.isHeader ?? false,
        sourceStarts: [span.start], pages: span.page === null ? [] : [span.page] });
    }
    const sourceItemRefs = [...new Set(spans.map(span => span.itemRef))];
    const pages = new Set(spans.flatMap(span => span.page === null ? [] : [span.page]));
    if (!owner) issues.push("table_not_attached_to_provision");
    const values = [...cells.values()].sort((a, b) => a.row - b.row || a.column - b.column);
    return { id: hashRevision({ sourceVersionId: map.textHash, key, sourceItemRefs }),
      provisionId: owner?.id ?? null, sourceItemRefs, cells: values,
      headerCells: values.filter(cell => cell.isHeader).map(({ row, column, text }) => ({ row, column, text })),
      continuationStatus: pages.size > 1 ? "continued" : "single_block",
      reviewStatus: issues.length ? "needs_review" : "candidate", issues };
  });
}

function significantTerms(text: string): Set<string> {
  return new Set((text.toLocaleLowerCase("en").match(/[a-z][a-z-]{4,}/g) ?? [])
    .filter(term => !["shall", "where", "which", "under", "their", "thereof", "article"].includes(term)));
}

function inferredRecitalCandidates(provisions: DraftProvision[]): InferredLinkCandidate[] {
  const recitals = provisions.filter(provision => provision.kind === "recital");
  const operative = provisions.filter(provision => ["article", "rule", "section", "paragraph"].includes(provision.kind));
  const links: InferredLinkCandidate[] = [];
  for (const recital of recitals) {
    const sourceTerms = significantTerms(recital.text);
    for (const target of operative) {
      const shared = [...significantTerms(target.text)].filter(term => sourceTerms.has(term));
      if (shared.length >= 3) links.push({ sourceProvisionId: recital.id, targetProvisionId: target.id,
        kind: "interprets", evidenceTerms: shared.slice(0, 12), reviewStatus: "requires_review" });
    }
  }
  return links;
}

function buildManifest(target: DraftProvision, provisions: DraftProvision[], relationships: DraftRelationship[],
  maxCharacters: number): ContextManifest {
  const byId = new Map(provisions.map(provision => [provision.id, provision]));
  const selected: DraftProvision[] = [], selections: ContextManifest["selections"] = [];
  const unresolvedRelationshipIds: string[] = [], unavailableExternalRelationshipIds: string[] = [];
  const missingTargetIds: string[] = [], selectedPaths: ContextManifest["selectedPaths"] = [];
  const omitted: ContextManifest["omitted"] = [], visited = new Set<string>(), queued = new Set<string>();
  const parentConditionRanges: NonNullable<ContextManifest["parentConditionRanges"]> = [];
  const conditions: NonNullable<ContextManifest["conditions"]> = [];
  const queue: Array<{ id: string; reason: ContextManifest["selections"][number]["reason"]; path: string[] }> = [
    { id: target.id, reason: "target", path: [] },
    ...target.inheritedParentIds.map(id => ({ id, reason: "parent_condition" as const, path: [target.id] })),
  ];
  let characterCount = 0;
  while (queue.length) {
    const next = queue.shift()!;
    queued.delete(next.id);
    if (next.path.includes(next.id)) {
      continue;
    }
    if (visited.has(next.id)) continue;
    visited.add(next.id);
    const provision = byId.get(next.id);
    if (!provision) { missingTargetIds.push(next.id); continue; }
    const ranges = next.reason === "parent_condition" ? ownSourceRanges(provision, provisions) : [];
    const textSize = next.reason === "parent_condition" ? ranges.reduce((n, r) => n + r.end - r.start, 0) : provision.text.length;
    if (characterCount + textSize > maxCharacters) {
      omitted.push({ provisionId: provision.id, reason: "character_limit" }); continue;
    }
    selected.push(provision); selections.push({ provisionId: provision.id, reason: next.reason });
    selectedPaths.push({ provisionId: provision.id, path: [...next.path, provision.id] });
    characterCount += textSize;
    for (const range of ranges) parentConditionRanges.push({ provisionId: provision.id, ...range,
      text: provision.textPieces ? provision.textPieces.filter(p => p.start < range.end && p.end > range.start)
        .map(p => provision.text.slice(p.textStart + Math.max(range.start, p.start) - p.start,
          p.textStart + Math.min(range.end, p.end) - p.start)).join("\n") :
        provision.text.slice(range.start - provision.start, range.end - provision.start) });
    // Expand selected targets, but not every sibling merely because an ancestor was
    // included to supply introductory wording. Child-owned table references matter.
    if (next.reason !== "parent_condition") for (const child of provisions.filter(p => p.parentId === provision.id)) {
      if (!visited.has(child.id) && !queued.has(child.id)) {
        queue.push({ id: child.id, reason: "contained_provision", path: [...next.path, provision.id] });
        queued.add(child.id);
      }
    }
    for (const relation of relationships.filter(item => item.sourceProvisionId === provision.id)) {
      if (relation.status === "external_unavailable") unavailableExternalRelationshipIds.push(relation.id);
      else if (!relationshipUsable(relation) || !relation.targetProvisionIds.length) unresolvedRelationshipIds.push(relation.id);
      else for (const targetId of relation.targetProvisionIds) {
        const pathToSource = [...next.path, provision.id];
        if (pathToSource.includes(targetId)) {
          continue;
        } else if (!visited.has(targetId) && !queued.has(targetId)) {
          queue.push({ id: targetId, reason: "explicit_reference", path: pathToSource }); queued.add(targetId);
        }
      }
      if (relationshipUsable(relation) && relation.semanticCondition) conditions.push({ relationshipId: relation.id,
        text: relation.semanticCondition, applicability: "requires_case_facts" });
    }
    for (const relation of relationships.filter(item => item.targetProvisionId === provision.id &&
      relationshipUsable(item) && ["penalty_for", "exempts_from", "exception_to", "defines",
        "interprets"].includes(item.relationType))) {
      const sourceId = relation.sourceProvisionId;
      if (sourceId && !visited.has(sourceId) && !queued.has(sourceId)) {
        queue.push({ id: sourceId, reason: "incoming_modifier", path: [...next.path, provision.id] });
        queued.add(sourceId);
      }
    }
  }
  const internallyComplete = !unresolvedRelationshipIds.length && !missingTargetIds.length && !omitted.length;
  const externalDependencies = [...new Set(unavailableExternalRelationshipIds)].map(id => {
    const relation = relationships.find(item => item.id === id);
    return { relationshipId: id, instrument: relation?.externalTarget?.instrumentHint ?? relation?.exactMention ?? id };
  });
  return { targetProvisionId: target.id, includedProvisionIds: selected.map(provision => provision.id),
    selections, unresolvedRelationshipIds: [...new Set(unresolvedRelationshipIds)],
    unavailableExternalRelationshipIds: [...new Set(unavailableExternalRelationshipIds)],
    missingTargetIds: [...new Set(missingTargetIds)], selectedPaths, omitted,
    characterCount, parentConditionRanges, conditions, internallyComplete, externalDependencies,
    complete: internallyComplete && !externalDependencies.length };
}

export function buildDocumentModel(map: SourceMap, draft: ReconstructionDraft,
  maxContextCharacters = 190_000): DocumentModel {
  if (draft.textHash !== map.textHash) throw new Error("Document model inputs refer to different source text");
  const directory = draft.provisions.map(provision => ({ provisionId: provision.id, kind: provision.kind,
    label: provision.label, structuralPath: provision.structuralPath, parentId: provision.parentId,
    start: provision.start, end: provision.end, reviewStatus: provision.status }));
  const tables = buildTables(map, draft.provisions);
  const footnotes = draft.provisions.filter(provision => provision.kind === "footnote").map(footnote => {
    const target = draft.provisions.filter(provision => provision.id !== footnote.id && provision.end <= footnote.start)
      .sort((a, b) => b.end - a.end)[0] ?? null;
    return { footnoteProvisionId: footnote.id, targetProvisionId: target?.id ?? null,
      status: target ? "proposed" as const : "unresolved" as const,
      reviewStatus: "requires_review" as const,
      basis: target ? "nearest_preceding_provision" as const : "none" as const };
  });
  const scopeOf = (definitionProvisionId: string, reading: DefinitionScopeReading): DefinitionScope => ({
    definitionProvisionId, scope: reading.scope, scopeProvisionIds: reading.scopeProvisionIds, basis: reading.basis,
    scopeQuote: reading.scopeQuote, note: reading.note,
    reviewStatus: reading.basis === "checked" ? "candidate" : "needs_review" });
  const definitionScopes = [...new Map(collectDefinitions(draft).map(definition =>
    [definition.provisionId, scopeOf(definition.provisionId, definition)])).values()];
  // Definitions the structure model classified without a quoted term (e.g. table definitions) get the same reading.
  for (const provision of draft.provisions.filter(p => p.kind === "definition")) {
    if (!definitionScopes.some(d => d.definitionProvisionId === provision.id))
      definitionScopes.push(scopeOf(provision.id, definitionScopeFor(draft, provision)));
  }
  const sourceQualityIssues = [
    ...map.pages.filter(page => page.status === "missing" || page.itemCount === 0).map(page => ({
      code: "missing_or_empty_page", detail: `Physical page ${page.physicalPage} has no mapped content`,
      page: page.physicalPage, sourceId: null })),
    ...map.spans.flatMap(span => (span.extractionWarnings ?? []).map(warning => ({ code: warning,
      detail: `Extraction warning for ${span.itemRef}`, page: span.page, sourceId: span.itemRef }))),
    ...draft.unresolvedText.map(gap => ({ code: "unclassified_text", detail: `Unclassified text ${gap.start}-${gap.end}`,
      page: null, sourceId: null })),
  ];
  const contextManifests = draft.provisions.map(provision =>
    buildManifest(provision, draft.provisions, draft.relationships, maxContextCharacters));
  const inferredLinkCandidates = inferredRecitalCandidates(draft.provisions);
  const needsReview = draft.status === "needs_review" || tables.some(table => table.reviewStatus === "needs_review") ||
    footnotes.length > 0 || definitionScopes.some(scope => scope.reviewStatus === "needs_review") || sourceQualityIssues.length > 0 ||
    contextManifests.some(manifest => !manifest.internallyComplete) || inferredLinkCandidates.length > 0;
  return { schemaVersion: 1, sourceVersionId: draft.sourceVersionId, textHash: map.textHash,
    directory, tables, footnotes,
    attachments: draft.provisions.flatMap(p => (p.attachments ?? []).map(a => ({
      ownerProvisionId: p.id, kind: a.kind, ranges: a.ranges }))),
    definitionScopes, relationships: draft.relationships,
    inferredLinkCandidates, contextManifests, sourceQualityIssues,
    reviewStatus: needsReview ? "needs_review" : "candidate" };
}

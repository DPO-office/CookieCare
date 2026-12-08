import type { PoolClient } from "pg";
import { hashRevision } from "../schemas/common.js";
import type { SourceMap, SourceSpan } from "../extraction/source-map.js";
import type { ReconstructionDraft, DraftProvision } from "../extraction/reconstruct.js";
import type { SourceValidationReport } from "../extraction/validate-reconstruction.js";
import { PROVISION_KINDS } from "../extraction/outline.js";
import { validationFlag, type ReviewFlag } from "../extraction/review-flags.js";
import { buildCandidateRelations, hasBlockingFlag, type CandidateOccurrence,
  type CandidateRelation } from "./review-relations.js";

/** Kinds the structure calls emit; kb_provisions also keeps "list_item" rows written before them. */
export const PERSISTED_PROVISION_KINDS: ReadonlySet<string> = new Set(PROVISION_KINDS);

export interface CandidateBlock {
  id: string; text: string; readingOrder: number; page: number; bbox: unknown;
  itemRef: string; startOffset: number; endOffset: number;
}
export interface CandidateFragment { blockId: string; startOffset: number; endOffset: number }
export interface CandidateProvision {
  id: string; draftProvisionId: string; parentId: string | null; kind: string;
  originalLabel: string | null; citation: { instrumentId: string; sourceVersionId: string; path: string[]; label: string };
  text: string; reconstructionStatus: "complete" | "needs_review"; contentHash: string;
  reviewFlags: ReviewFlag[];
  fragments: CandidateFragment[];
  sourceAssembly?: Record<string, unknown>;
}
export interface ReviewCandidates {
  blocks: CandidateBlock[];
  /** Parents always precede their children. */
  provisions: CandidateProvision[];
  skippedDraftIds: string[];
  /** Mentions and the edges read from them, both pointing at kept provisions. */
  occurrences: CandidateOccurrence[];
  relations: CandidateRelation[];
}

function blockId(sourceVersionId: string, textHash: string, span: SourceSpan, index: number): string {
  return `kbb_${hashRevision({ sourceVersionId, textHash, itemRef: span.itemRef, start: span.start,
    end: span.end, index }).slice(0, 40)}`;
}

/** Same field set KbProvisionCorrectionService hashes, so later revisions stay comparable. */
export function provisionRevisionHash(input: { id: string; revision: number; sourceVersionId: string;
  citation: unknown; parentId: string | null; parentRevision: number | null; kind: string;
  originalLabel: string | null; semanticPurposes: string[]; text: string; normalization: unknown; sourceAssembly?: unknown }): string {
  return hashRevision(input);
}

/**
 * Turns a reconstruction draft into immutable review rows without changing any wording.
 * Provision ids are content-addressed: an identical replay maps to the same rows, so earlier
 * reviews still apply, while any changed provision gets a fresh id.
 */
export function buildReviewCandidates(input: { sourceVersionId: string; instrumentId: string;
  map: SourceMap; draft: ReconstructionDraft; validation: SourceValidationReport | null }): ReviewCandidates {
  const { sourceVersionId, instrumentId, map, draft, validation } = input;
  if (draft.sourceVersionId !== sourceVersionId || draft.textHash !== map.textHash) {
    throw new Error("Reconstruction does not match the source map");
  }
  const blocks: CandidateBlock[] = [];
  const spansByItem = new Map<string, Array<{ span: SourceSpan; block: CandidateBlock }>>();
  map.spans.forEach((span, index) => {
    // kb_blocks requires a physical page; spans without one stay visible as validation issues.
    if (span.page === null || span.page < 1) return;
    const block: CandidateBlock = { id: blockId(sourceVersionId, map.textHash, span, index),
      text: map.text.slice(span.start, span.end), readingOrder: index, page: span.page,
      bbox: span.bbox ?? null, itemRef: span.itemRef, startOffset: span.start, endOffset: span.end };
    blocks.push(block);
    const list = spansByItem.get(span.itemRef) ?? [];
    list.push({ span, block });
    spansByItem.set(span.itemRef, list);
  });

  const byId = new Map(draft.provisions.map(provision => [provision.id, provision]));
  const kept = new Set(draft.provisions.filter(provision => provision.text.trim().length > 0).map(p => p.id));
  const skippedDraftIds = draft.provisions.filter(p => !kept.has(p.id)).map(p => p.id);
  // Nearest kept ancestor; a cycle or missing parent makes the provision a root.
  const keptParent = (provision: DraftProvision): string | null => {
    const seen = new Set<string>([provision.id]);
    let parentId = provision.parentId;
    while (parentId && !seen.has(parentId)) {
      if (kept.has(parentId)) return parentId;
      seen.add(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
    return null;
  };
  // Validation findings join the provision's own flags; findings about the whole document stay in the report.
  const validationFlags = new Map<string, ReviewFlag[]>();
  for (const issue of validation?.issues ?? []) {
    const flag = issue.provisionId ? validationFlag(issue) : null;
    if (flag) validationFlags.set(issue.provisionId!, [...(validationFlags.get(issue.provisionId!) ?? []), flag]);
  }

  const dbIds = new Map<string, string>();
  const ordered: DraftProvision[] = [];
  const visiting = new Set<string>();
  const place = (provision: DraftProvision) => {
    if (dbIds.has(provision.id) || visiting.has(provision.id)) return;
    visiting.add(provision.id);
    const parent = keptParent(provision);
    if (parent) place(byId.get(parent)!);
    visiting.delete(provision.id);
    if (dbIds.has(provision.id)) return;
    const parentDbId = parent ? dbIds.get(parent) ?? null : null;
    dbIds.set(provision.id, `kbp_${hashRevision({ sourceVersionId, draftId: provision.id, parentDbId,
      kind: provision.kind, label: provision.label, canonicalCitation: provision.canonicalCitation ?? null,
      path: provision.structuralPath, text: provision.text,
      ...(provision.ownRanges ? { ownRanges: provision.ownRanges, attachments: provision.attachments ?? [], textPieces: provision.textPieces ?? null } : {}),
      start: provision.start, end: provision.end }).slice(0, 40)}`);
    ordered.push(provision);
  };
  for (const provision of draft.provisions) if (kept.has(provision.id)) place(provision);

  const provisions = ordered.map((provision): CandidateProvision => {
    const id = dbIds.get(provision.id)!;
    const parent = keptParent(provision);
    const parentId = parent ? dbIds.get(parent) ?? null : null;
    const kind = PERSISTED_PROVISION_KINDS.has(provision.kind) ? provision.kind : "unknown";
    const label = provision.canonicalCitation ?? provision.label ?? kind;
    const path = provision.structuralPath.filter(part => part.trim().length > 0);
    const citation = { instrumentId, sourceVersionId, path: path.length ? path : [label], label };
    const fragments: CandidateFragment[] = [];
    for (const location of provision.sourceSpans) {
      const match = spansByItem.get(location.itemRef)?.find(({ span }) =>
        span.start <= location.start && span.end >= location.end);
      if (!match || location.end <= location.start) continue;
      fragments.push({ blockId: match.block.id, startOffset: location.start - match.span.start,
        endOffset: location.end - match.span.start });
    }
    const reviewFlags = [...(provision.reviewFlags ?? []), ...(validationFlags.get(provision.id) ?? [])];
    const reconstructionStatus = provision.status === "candidate" && !reviewFlags.some(flag => flag.severity === "blocking")
      ? "complete" as const : "needs_review" as const;
    const sourceAssembly = provision.ownRanges ? { version: 1, address: provision.address ?? provision.structuralPath,
      ownRanges: provision.ownRanges, textPieces: provision.textPieces ?? null, attachments: provision.attachments ?? [] } : undefined;
    const contentHash = provisionRevisionHash({ id, revision: 1, sourceVersionId, citation, parentId,
      parentRevision: parentId ? 1 : null, kind, originalLabel: provision.label, semanticPurposes: [],
      text: provision.text, normalization: [], ...(sourceAssembly ? { sourceAssembly } : {}) });
    return { id, draftProvisionId: provision.id, parentId, kind, originalLabel: provision.label,
      citation, text: provision.text, reconstructionStatus, contentHash, reviewFlags, fragments, sourceAssembly };
  });
  const keptFor = (draftId: string) => {
    const own = byId.get(draftId);
    if (!own) return null;
    const keptId = kept.has(draftId) ? draftId : keptParent(own);
    const keptDraft = keptId ? byId.get(keptId) : undefined;
    const id = keptId ? dbIds.get(keptId) : undefined;
    return keptDraft && id ? { id, text: keptDraft.text, start: keptDraft.start } : null;
  };
  const { occurrences, relations } = buildCandidateRelations({ sourceVersionId,
    relationships: draft.relationships ?? [], validation, provisionFor: keptFor });
  return { blocks, provisions, skippedDraftIds, occurrences, relations };
}

export function reviewSetIdFor(jobId: string, reconstructionArtifactId: string): string {
  return `kbrs_${hashRevision({ jobId, reconstructionArtifactId }).slice(0, 40)}`;
}

/** Writes one review set inside the caller's transaction. Safe to repeat for the same job. */
export async function persistReviewCandidates(client: PoolClient, input: { jobId: string;
  sourceVersionId: string; reconstructionArtifactId: string; validationArtifactId: string;
  candidates: ReviewCandidates }): Promise<{ reviewSetId: string; provisionCount: number }> {
  const { candidates } = input;
  const reviewSetId = reviewSetIdFor(input.jobId, input.reconstructionArtifactId);
  const existing = await client.query("SELECT 1 FROM kb_review_sets WHERE id = $1", [reviewSetId]);
  if (existing.rows.length) return { reviewSetId, provisionCount: candidates.provisions.length };

  for (const block of candidates.blocks) {
    await client.query(`INSERT INTO kb_blocks
      (id, source_version_id, text, reading_order, page, bbox, extraction_method, item_ref, start_offset, end_offset)
      VALUES ($1,$2,$3,$4,$5,$6,'docling',$7,$8,$9) ON CONFLICT DO NOTHING`, [block.id, input.sourceVersionId,
      block.text, block.readingOrder, block.page, block.bbox === null ? null : JSON.stringify(block.bbox),
      block.itemRef, block.startOffset, block.endOffset]);
  }
  if (candidates.blocks.length) {
    const found = await client.query<{ count: string | number }>(`SELECT count(*) AS count FROM kb_blocks
      WHERE source_version_id = $1 AND id = ANY($2::text[])`,
    [input.sourceVersionId, candidates.blocks.map(block => block.id)]);
    if (Number(found.rows[0]?.count ?? 0) !== candidates.blocks.length) {
      throw new Error("Source version already has text blocks from a different extraction; upload a new revision to review it");
    }
  }
  for (const provision of candidates.provisions) {
    const inserted = await client.query(`INSERT INTO kb_provisions
      (id, revision, source_version_id, citation, parent_id, parent_revision, kind, original_label,
       semantic_purposes, text, reconstruction_status, normalization, content_hash, source_assembly)
      VALUES ($1,1,$2,$3,$4,$5,$6,$7,'{}'::text[],$8,$9,'[]'::jsonb,$10,$11)
      ON CONFLICT DO NOTHING RETURNING id`, [provision.id, input.sourceVersionId,
      JSON.stringify(provision.citation), provision.parentId, provision.parentId ? 1 : null, provision.kind,
      provision.originalLabel, provision.text, provision.reconstructionStatus, provision.contentHash,
      provision.sourceAssembly ? JSON.stringify(provision.sourceAssembly) : null]);
    if (!inserted.rows.length) continue;
    for (const [ordinal, fragment] of provision.fragments.entries()) {
      await client.query(`INSERT INTO kb_provision_fragments
        (provision_id, provision_revision, source_version_id, ordinal, block_id, start_offset, end_offset)
        VALUES ($1,1,$2,$3,$4,$5,$6)`, [provision.id, input.sourceVersionId, ordinal,
        fragment.blockId, fragment.startOffset, fragment.endOffset]);
    }
  }
  await client.query(`INSERT INTO kb_review_sets
    (id, source_version_id, job_id, reconstruction_artifact_id, validation_artifact_id, provision_count, skipped_count)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [reviewSetId, input.sourceVersionId, input.jobId,
    input.reconstructionArtifactId, input.validationArtifactId, candidates.provisions.length,
    candidates.skippedDraftIds.length]);
  for (const occurrence of candidates.occurrences) {
    await client.query(`INSERT INTO kb_reference_occurrences
      (id, revision, source_provision_id, source_provision_revision, exact_mention, start_offset, end_offset,
       proposed_targets, resolution_status)
      VALUES ($1,1,$2,1,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`, [occurrence.id, occurrence.sourceProvisionId,
      occurrence.exactMention, occurrence.startOffset, occurrence.endOffset,
      JSON.stringify(occurrence.proposedTargets), occurrence.resolutionStatus]);
  }
  for (const relation of candidates.relations) {
    await client.query(`INSERT INTO kb_legal_relation_revisions
      (id, revision, source_provision_id, source_provision_revision, target_provision_id, target_provision_revision,
       reference_occurrence_id, reference_occurrence_revision, kind, basis, supporting_passages, content_hash,
       role, condition_text, source_version_id, status, reference_type, exact_mention, detected_by, target_hint,
       external_target, semantic_effect)
      VALUES ($1,1,$2,1,$3,$4,$5,$6,$7,'explicit',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      ON CONFLICT DO NOTHING`, [relation.id, relation.sourceProvisionId, relation.targetProvisionId,
      relation.targetProvisionId ? 1 : null, relation.occurrenceId, relation.occurrenceId ? 1 : null,
      relation.kind, JSON.stringify(relation.supportingPassages), relation.contentHash, relation.role,
      relation.conditionText, input.sourceVersionId, relation.status, relation.referenceType, relation.exactMention,
      relation.detectedBy, relation.targetHint,
      relation.externalTarget ? JSON.stringify(relation.externalTarget) : null,
      relation.semanticEffect ? JSON.stringify(relation.semanticEffect) : null]);
  }
  // The provision row may come from an earlier run with the same text; what this run found lives on its member.
  for (const [ordinal, provision] of candidates.provisions.entries()) {
    await client.query(`INSERT INTO kb_review_set_members
      (review_set_id, source_version_id, provision_id, provision_revision, ordinal, draft_provision_id,
       review_flags, reconstruction_status)
      VALUES ($1,$2,$3,1,$4,$5,$6,$7)`, [reviewSetId, input.sourceVersionId, provision.id, ordinal,
      provision.draftProvisionId, JSON.stringify(provision.reviewFlags), provision.reconstructionStatus]);
  }
  for (const [ordinal, relation] of candidates.relations.entries()) {
    await client.query(`INSERT INTO kb_review_set_relations
      (review_set_id, source_version_id, relation_id, relation_revision, ordinal, draft_relationship_id,
       review_flags, has_blocking_flag)
      VALUES ($1,$2,$3,1,$4,$5,$6,$7)`, [reviewSetId, input.sourceVersionId, relation.id, ordinal,
      relation.draftRelationshipId, JSON.stringify(relation.reviewFlags), hasBlockingFlag(relation.reviewFlags)]);
  }
  return { reviewSetId, provisionCount: candidates.provisions.length };
}

import type { ReviewFlag } from "../extraction/review-flags.js";
import type { Pool, PoolClient } from "pg";
import { LEGAL_EFFECT_KINDS } from "./review-relations.js";
import { approvedUser, KbAccessDeniedError, requireSourcePermission, type SourceRow } from "./source-store.js";
import { deriveIngestionProgress, type IngestionPhase, type IngestionProgress,
  type ProgressJob, type ProgressStep, sectionStatuses, type PlannedSection } from "./ingestion-progress.js";
export type { PlannedSection };

type JobRow = { id: string; status: string; attempts: number; max_attempts: number;
  error_message: string | null; waiting_reason: string | null; result: Record<string, unknown> | null;
  created_at: string; completed_at?: string | null };

export interface ReviewCounts {
  total: number; approved: number; rejected: number; changesRequested: number;
  unreviewed: number; needsReview: number; edited: number;
}
export interface ReviewProvisionRow {
  id: string; revision: number; kind: string; original_label: string | null; text: string;
  citation: unknown; parent_id: string | null; reconstruction_status: string; content_hash: string;
  /** Why this review set's run asked for review. */
  review_flags: ReviewFlag[];
  source_assembly?: unknown;
  normalization: unknown; ordinal: number; draft_provision_id: string; original_revision: number;
  original_text: string; original_kind: string; original_label_at_extraction: string | null;
  pages: number[] | null;
  latest_review: { id: string; decision: string; reason: string; reviewedAt: string; reviewerUserId: string } | null;
  /** A review exists, but this set's run found a blocking problem nobody had seen when it was given. */
  reopened: boolean;
}

/**
 * A review given before this set's run still stands unless the run found a blocking flag (same check, same edge)
 * that no review set existing at review time had shown for the provision. A human revision is reviewed afresh, so
 * reviews of it always count.
 */
const REVIEW_STILL_STANDS = `(p.revision > m.provision_revision OR NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(m.review_flags) flag WHERE flag->>'severity' = 'blocking' AND NOT EXISTS (
      SELECT 1 FROM kb_review_set_members seen JOIN kb_review_sets seen_set ON seen_set.id = seen.review_set_id,
        jsonb_array_elements(seen.review_flags) shown
      WHERE seen.provision_id = m.provision_id AND seen_set.created_at <= r.reviewed_at
        AND shown->>'severity' = 'blocking' AND shown->>'code' = flag->>'code'
        AND coalesce(shown->>'relationshipId', '') = coalesce(flag->>'relationshipId', ''))))`;


function toJob(row: JobRow | undefined): ProgressJob | null {
  return row ? { id: row.id, status: row.status, attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts), errorMessage: row.error_message,
    waitingReason: row.waiting_reason } : null;
}

/** Latest revision + latest review for every provision in one review set. */
export const MEMBER_STATE_SQL = `
  SELECT m.review_set_id, m.ordinal, m.draft_provision_id, m.provision_revision AS original_revision,
    p.id, p.revision, p.kind, p.original_label, p.text, p.citation, p.parent_id,
    -- Until someone edits it, the extracted revision's status is what this set's run found.
    CASE WHEN p.revision = m.provision_revision THEN m.reconstruction_status ELSE p.reconstruction_status END
      AS reconstruction_status,
    p.content_hash, p.normalization, p.source_assembly,
    first.text AS original_text, first.kind AS original_kind,
    first.original_label AS original_label_at_extraction, m.review_flags,
    (SELECT array_agg(DISTINCT b.page ORDER BY b.page) FROM kb_provision_fragments f
      JOIN kb_blocks b ON b.source_version_id = f.source_version_id AND b.id = f.block_id
      WHERE f.provision_id = p.id AND f.provision_revision = p.revision) AS pages,
    lr.review AS latest_review,
    (lr.review IS NULL AND EXISTS (SELECT 1 FROM kb_reviews r
      WHERE r.provision_id = p.id AND r.provision_revision = p.revision)) AS reopened
  FROM kb_review_set_members m
  JOIN LATERAL (SELECT * FROM kb_provisions WHERE id = m.provision_id
    ORDER BY revision DESC LIMIT 1) p ON true
  JOIN kb_provisions first ON first.id = m.provision_id AND first.revision = m.provision_revision
  LEFT JOIN LATERAL (SELECT json_build_object('id', r.id, 'decision', r.decision, 'reason', r.reason,
      'reviewedAt', r.reviewed_at, 'reviewerUserId', r.reviewer_user_id) AS review
    FROM kb_reviews r WHERE r.provision_id = p.id AND r.provision_revision = p.revision
      AND ${REVIEW_STILL_STANDS}
    ORDER BY r.reviewed_at DESC, r.id DESC LIMIT 1) lr ON true`;

export interface ReviewRelationRow {
  id: string; revision: number; original_revision: number; ordinal: number; draft_relationship_id: string;
  kind: string; reference_type: string | null; status: string;
  source_provision_id: string; source_provision_revision: number; source_latest_revision: number;
  target_provision_id: string | null; target_provision_revision: number | null;
  exact_mention: string; detected_by: string[]; target_hint: string | null; external_target: unknown;
  semantic_effect: unknown; condition_text: string | null; role: string | null; supporting_passages: unknown;
  content_hash: string; review_flags: ReviewFlag[]; has_blocking_flag: boolean;
  latest_review: { id: string; decision: string; reason: string; reviewedAt: string; reviewerUserId: string } | null;
}

/** Same rule as provisions: a review stands unless this run found a blocking problem nobody had seen then. */
const RELATION_REVIEW_STANDS = `(r.revision > sr.relation_revision OR NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(sr.review_flags) flag WHERE flag->>'severity' = 'blocking' AND NOT EXISTS (
      SELECT 1 FROM kb_review_set_relations seen JOIN kb_review_sets seen_set ON seen_set.id = seen.review_set_id,
        jsonb_array_elements(seen.review_flags) shown
      WHERE seen.relation_id = sr.relation_id AND seen_set.created_at <= rv.reviewed_at
        AND shown->>'severity' = 'blocking' AND shown->>'code' = flag->>'code')))`;

/** Latest revision + latest standing review for every edge one review set proposed. */
export const RELATION_STATE_SQL = `
  SELECT sr.ordinal, sr.draft_relationship_id, sr.relation_revision AS original_revision, sr.review_flags,
    sr.has_blocking_flag, r.id, r.revision, r.kind, r.reference_type, r.status, r.source_provision_id,
    r.source_provision_revision, r.target_provision_id, r.target_provision_revision, r.exact_mention,
    r.detected_by, r.target_hint, r.external_target, r.semantic_effect, r.condition_text, r.role,
    r.supporting_passages, r.content_hash,
    (SELECT max(revision) FROM kb_provisions WHERE id = r.source_provision_id) AS source_latest_revision,
    lr.review AS latest_review
  FROM kb_review_set_relations sr
  JOIN LATERAL (SELECT * FROM kb_legal_relation_revisions WHERE id = sr.relation_id
    ORDER BY revision DESC LIMIT 1) r ON true
  LEFT JOIN LATERAL (SELECT json_build_object('id', rv.id, 'decision', rv.decision, 'reason', rv.reason,
      'reviewedAt', rv.reviewed_at, 'reviewerUserId', rv.reviewer_user_id) AS review
    FROM kb_relation_reviews rv WHERE rv.relation_id = r.id AND rv.relation_revision = r.revision
      AND ${RELATION_REVIEW_STANDS}
    ORDER BY rv.reviewed_at DESC, rv.id DESC LIMIT 1) lr ON true`;

/**
 * Why an edge needs a person's decision before lock, or null when its source article's approval covers it.
 * Rejected edges are left out of the baseline; request_changes still has to be resolved.
 */
export function relationDecisionReason(row: Pick<ReviewRelationRow, "kind" | "has_blocking_flag" | "revision" |
  "original_revision" | "source_latest_revision" | "source_provision_revision">):
  "flagged" | "legal_effect" | "corrected" | "source_edited" | null {
  if (Number(row.revision) > Number(row.original_revision)) return "corrected";
  if (row.has_blocking_flag) return "flagged";
  if (LEGAL_EFFECT_KINDS.has(row.kind)) return "legal_effect";
  if (Number(row.source_latest_revision) > Number(row.source_provision_revision)) return "source_edited";
  return null;
}

export function countReviews(rows: Array<Pick<ReviewProvisionRow, "latest_review" | "reconstruction_status" |
  "revision" | "original_revision">>): ReviewCounts {
  const counts: ReviewCounts = { total: rows.length, approved: 0, rejected: 0, changesRequested: 0,
    unreviewed: 0, needsReview: 0, edited: 0 };
  for (const row of rows) {
    const decision = row.latest_review?.decision;
    if (decision === "approve") counts.approved++;
    else if (decision === "reject") counts.rejected++;
    else if (decision === "request_changes") counts.changesRequested++;
    else counts.unreviewed++;
    if (row.reconstruction_status !== "complete") counts.needsReview++;
    if (Number(row.revision) > Number(row.original_revision)) counts.edited++;
  }
  return counts;
}

export class KbReviewQueries {
  constructor(private readonly pool: Pool) {}

  private async withClient<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try { return await work(client); } finally { client.release(); }
  }

  private async requireVersion(client: PoolClient, actorId: string, sourceId: string,
    versionId: string) {
    const user = await approvedUser(client, actorId);
    const found = await client.query<SourceRow & { support_status: string; original_file_name: string;
      upload_revision: number; original_page_count: number | null; jurisdiction: string | null }>(`
      SELECT s.*, v.support_status, v.original_file_name, v.upload_revision, v.original_page_count
      FROM kb_sources s JOIN kb_source_versions v ON v.source_id = s.id
      WHERE s.id = $1 AND v.id = $2`, [sourceId, versionId]);
    const row = found.rows[0];
    if (!row) throw new KbAccessDeniedError();
    await requireSourcePermission(client, actorId, row, "read", user);
    return { source: row, supportStatus: row.support_status, document: { title: row.title,
      instrumentId: row.instrument_id, jurisdiction: row.jurisdiction, fileName: row.original_file_name,
      uploadRevision: Number(row.upload_revision), pageCount: row.original_page_count } };
  }

  private async latestJobs(client: PoolClient, versionId: string) {
    const jobs = await client.query<JobRow & { job_type: string }>(`
      SELECT DISTINCT ON (job_type) id, job_type, status, attempts, max_attempts, error_message,
        waiting_reason, result, created_at, completed_at
      FROM kb_ingestion_jobs WHERE source_version_id = $1 AND job_type IN ('intake', 'prepare_source')
      ORDER BY job_type, created_at DESC, id DESC`, [versionId]);
    return { intake: jobs.rows.find(job => job.job_type === "intake"),
      preparation: jobs.rows.find(job => job.job_type === "prepare_source") };
  }

  private async latestReviewSet(client: PoolClient, versionId: string) {
    const found = await client.query<{ id: string; job_id: string; reconstruction_artifact_id: string;
      validation_artifact_id: string; provision_count: number; skipped_count: number; created_at: string }>(`
      SELECT * FROM kb_review_sets WHERE source_version_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [versionId]);
    return found.rows[0] ?? null;
  }

  private async lockFor(client: PoolClient, versionId: string) {
    const found = await client.query<{ id: string; manifest_hash: string; provision_count: number;
      note: string | null; locked_at: string; locked_by: string; locked_by_name: string | null;
      review_set_id: string; relation_count: number }>(`
      SELECT l.id, l.manifest_hash, l.provision_count, l.relation_count, l.note, l.locked_at, l.locked_by, l.review_set_id,
        to_jsonb(u) ->> 'name' AS locked_by_name
      FROM kb_baseline_locks l LEFT JOIN users u ON u.id = l.locked_by
      WHERE l.source_version_id = $1`, [versionId]);
    const row = found.rows[0];
    return row ? { id: row.id, manifestHash: row.manifest_hash, provisionCount: Number(row.provision_count),
      relationCount: Number(row.relation_count ?? 0),
      note: row.note, lockedAt: row.locked_at, lockedBy: row.locked_by_name ?? row.locked_by,
      reviewSetId: row.review_set_id } : null;
  }

  /**
   * Pipeline progress for one source version. `sectionTotal` resolves the planned structure-section
   * count from the saved plan artifact; the caller owns artifact access and caching.
   */
  async progress(actorId: string, sourceId: string, versionId: string,
    sectionPlan: (prepareJobId: string, planArtifact: unknown) => Promise<PlannedSection[] | null>):
    Promise<IngestionProgress & { sourceVersionId: string; supportStatus: string;
      intakeJobId: string | null; prepareJobId: string | null; reviewSetId: string | null;
      sectionMap: Array<{ address: string[]; status: "queued" | "reading" | "done" }> | null;
      startedAt: string | null; finishedAt: string | null;
      summary: { articles: number; needsReview: number } | null;
      document: { title: string; instrumentId: string; jurisdiction: string | null; fileName: string;
        uploadRevision: number; pageCount: number | null } }> {
    return this.withClient(async client => {
      const { supportStatus, document } = await this.requireVersion(client, actorId, sourceId, versionId);
      const { intake, preparation } = await this.latestJobs(client, versionId);
      const jobIds = [intake?.id, preparation?.id].filter((id): id is string => Boolean(id));
      const steps = jobIds.length ? (await client.query<{ job_id: string; stage: string; status: string;
        error_message: string | null; checkpoint: unknown }>(`
        SELECT job_id, stage, status, error_message,
          CASE WHEN stage = 'structure_plan' THEN checkpoint ELSE NULL END AS checkpoint
        FROM kb_job_steps WHERE job_id = ANY($1::text[])`, [jobIds])).rows : [];
      const plan = preparation ? steps.find(step => step.job_id === preparation.id &&
        step.stage === "structure_plan" && step.status === "completed") : undefined;
      const planned = preparation && plan ? await sectionPlan(preparation.id, plan.checkpoint).catch(() => null) : null;
      const total = planned?.length ?? null;
      const sectionMap = planned ? sectionStatuses(planned, steps.filter(step => step.job_id === preparation?.id)) : null;
      const reviewSet = await this.latestReviewSet(client, versionId);
      const progressSteps: ProgressStep[] = steps.map(step => ({ jobId: step.job_id, stage: step.stage,
        status: step.status, errorMessage: step.error_message }));
      const progress = deriveIngestionProgress({ supportStatus, intake: toJob(intake),
        preparation: toJob(preparation), steps: progressSteps, sectionTotal: total, hasReviewSet: Boolean(reviewSet) });
      const lock = await this.lockFor(client, versionId);
      const summary = reviewSet ? (await client.query<{ articles: string; needs_review: string }>(`
        SELECT count(*) AS articles, count(*) FILTER (WHERE reconstruction_status <> 'complete') AS needs_review
        FROM kb_review_set_members WHERE review_set_id = $1`, [reviewSet.id])).rows[0] : undefined;
      return { ...progress, phase: lock ? "locked" as const : progress.phase, sectionMap,
        startedAt: intake?.created_at ?? preparation?.created_at ?? null,
        finishedAt: preparation?.completed_at ?? null,
        summary: summary ? { articles: Number(summary.articles), needsReview: Number(summary.needs_review) } : null,
        sourceVersionId: versionId, supportStatus, document,
        intakeJobId: intake?.id ?? null, prepareJobId: preparation?.id ?? null, reviewSetId: reviewSet?.id ?? null };
    });
  }

  /** Every source the actor can read, newest activity first, with its latest version's state. */
  async listSources(actorId: string) {
    return this.withClient(async client => {
      await approvedUser(client, actorId);
      const sources = await client.query<{
        id: string; title: string; instrument_id: string; issuer: string | null; jurisdiction: string | null;
        visibility: string; version_id: string; upload_revision: number; original_file_name: string;
        original_page_count: number | null; uploaded_at: string; support_status: string;
        uploaded_by: string | null; uploaded_by_name: string | null;
        intake_status: string | null; intake_error: string | null;
        prepare_job_id: string | null; prepare_status: string | null; prepare_error: string | null;
        prepare_attempts: number | null; activity_at: string;
        review_set_id: string | null; locked_at: string | null }>(`
        SELECT s.id, s.title, s.instrument_id, s.issuer, s.jurisdiction, s.visibility,
          v.id AS version_id, v.upload_revision, v.original_file_name, v.original_page_count,
          v.uploaded_at, v.support_status,
          i.created_by AS uploaded_by, to_jsonb(u) ->> 'name' AS uploaded_by_name,
          intake.status AS intake_status, intake.error_message AS intake_error,
          prep.id AS prepare_job_id, prep.status AS prepare_status, prep.error_message AS prepare_error,
          prep.attempts AS prepare_attempts,
          greatest(v.uploaded_at, prep.created_at, rs.created_at) AS activity_at,
          rs.id AS review_set_id, lk.locked_at
        FROM kb_sources s
        JOIN LATERAL (SELECT * FROM kb_source_versions WHERE source_id = s.id
          ORDER BY upload_revision DESC LIMIT 1) v ON true
        LEFT JOIN kb_upload_intents i ON i.source_version_id = v.id
        LEFT JOIN users u ON u.id = i.created_by
        LEFT JOIN LATERAL (SELECT status, error_message FROM kb_ingestion_jobs
          WHERE source_version_id = v.id AND job_type = 'intake' ORDER BY created_at DESC, id DESC LIMIT 1) intake ON true
        LEFT JOIN LATERAL (SELECT id, status, error_message, attempts, created_at FROM kb_ingestion_jobs
          WHERE source_version_id = v.id AND job_type = 'prepare_source'
          ORDER BY created_at DESC, id DESC LIMIT 1) prep ON true
        LEFT JOIN LATERAL (SELECT id, created_at FROM kb_review_sets WHERE source_version_id = v.id
          ORDER BY created_at DESC, id DESC LIMIT 1) rs ON true
        LEFT JOIN kb_baseline_locks lk ON lk.source_version_id = v.id
        WHERE s.visibility = 'curated_shared'
          OR (s.visibility = 'private' AND s.owner_user_id = $1)
          OR (s.visibility = 'workspace' AND EXISTS (SELECT 1 FROM kb_workspace_memberships wm
            WHERE wm.workspace_id = s.workspace_id AND wm.user_id = $1))
        ORDER BY activity_at DESC, s.id`, [actorId]);
      const setIds = sources.rows.map(row => row.review_set_id).filter((id): id is string => Boolean(id));
      const members = setIds.length ? (await client.query<ReviewProvisionRow & { review_set_id: string }>(
        `${MEMBER_STATE_SQL} WHERE m.review_set_id = ANY($1::text[])`, [setIds])).rows : [];
      return sources.rows.map(row => {
        const phase: IngestionPhase = row.locked_at ? "locked" : row.intake_status === "failed" || row.intake_status === "cancelled" ||
          row.prepare_status === "failed" || row.prepare_status === "cancelled" ? "failed"
          : row.prepare_status === "completed" ? "review"
            : row.intake_status === "completed" && !row.prepare_job_id ? "unsupported" : "processing";
        return {
          sourceId: row.id, title: row.title, instrumentId: row.instrument_id, issuer: row.issuer,
          jurisdiction: row.jurisdiction, visibility: row.visibility,
          versionId: row.version_id, uploadRevision: Number(row.upload_revision),
          fileName: row.original_file_name, pageCount: row.original_page_count,
          uploadedAt: row.uploaded_at, uploadedBy: row.uploaded_by_name ?? row.uploaded_by,
          supportStatus: row.support_status, phase, updatedAt: row.activity_at,
          errorMessage: row.prepare_error ?? row.intake_error, reviewSetId: row.review_set_id,
          reviewCounts: row.review_set_id
            ? countReviews(members.filter(member => member.review_set_id === row.review_set_id)) : null,
        };
      });
    });
  }

  /** Latest review set for a version: each provision's latest revision beside its extracted text. */
  async reviewSet(actorId: string, sourceId: string, versionId: string) {
    const header = await this.withClient(async client => {
      await this.requireVersion(client, actorId, sourceId, versionId);
      const [reviewSet, lock] = await Promise.all([
        this.latestReviewSet(client, versionId),
        this.lockFor(client, versionId),
      ]);
      return { reviewSet, lock };
    });
    const { reviewSet, lock } = header;
    if (!reviewSet) return { reviewSet: null, lock, provisions: [] as ReviewProvisionRow[],
      relations: [] as Array<ReviewRelationRow & { decision_reason: string | null }>, counts: countReviews([]) };
    // Run provision and relation queries concurrently across pool connections to cut review-bundle load latency.
    const [provisionsResult, relationsResult] = await Promise.all([
      this.pool.query<ReviewProvisionRow>(
        `${MEMBER_STATE_SQL} WHERE m.review_set_id = $1 ORDER BY m.ordinal`, [reviewSet.id]),
      this.pool.query<ReviewRelationRow>(
        `${RELATION_STATE_SQL} WHERE sr.review_set_id = $1 ORDER BY sr.ordinal`, [reviewSet.id]),
    ]);
    const provisions = provisionsResult.rows;
    const relations = relationsResult.rows.map(row => ({ ...row, decision_reason: relationDecisionReason(row) }));
    return { reviewSet: { id: reviewSet.id, jobId: reviewSet.job_id,
      reconstructionArtifactId: reviewSet.reconstruction_artifact_id,
      validationArtifactId: reviewSet.validation_artifact_id,
      provisionCount: Number(reviewSet.provision_count), skippedCount: Number(reviewSet.skipped_count),
      createdAt: reviewSet.created_at }, lock, provisions, relations, counts: countReviews(provisions) };
  }
}

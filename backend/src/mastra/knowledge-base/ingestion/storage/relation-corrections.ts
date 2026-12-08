import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { approvedUser, KbAccessDeniedError, requireSourcePermission, type SourceRow } from "./source-store.js";
import { assertVersionUnlocked } from "./baseline-lock.js";
import { PERSISTED_RELATION_KINDS, relationRevisionHash } from "./review-relations.js";
import { RELATION_STATE_SQL, relationDecisionReason, type ReviewRelationRow } from "./review-queries.js";

export type HydratedReviewRelation = ReviewRelationRow & { decision_reason: string | null };

async function loadReviewRelations(client: PoolClient, versionId: string, relationIds: string[]): Promise<HydratedReviewRelation[]> {
  if (!relationIds.length) return [];
  const rs = await client.query<{ id: string }>(
    `SELECT id FROM kb_review_sets WHERE source_version_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [versionId],
  );
  const reviewSetId = rs.rows[0]?.id;
  if (!reviewSetId) return [];
  const rows = (await client.query<ReviewRelationRow>(
    `${RELATION_STATE_SQL} WHERE sr.review_set_id = $1 AND sr.relation_id = ANY($2::text[]) ORDER BY sr.ordinal`,
    [reviewSetId, relationIds],
  )).rows;
  return rows.map(row => ({ ...row, decision_reason: relationDecisionReason(row) }));
}

const ExternalTargetInput = z.strictObject({
  instrumentHint: z.string().trim().min(1).max(300),
  provisionHint: z.string().trim().max(200).nullable().optional(),
});

const ReviseInput = z.strictObject({
  revision: z.number().int().positive(),
  revisionHash: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(PERSISTED_RELATION_KINDS).optional(),
  /** Another provision of the same version, or null when the citation points outside this document. */
  targetProvisionId: z.string().min(1).nullable().optional(),
  exactMention: z.string().trim().min(1).max(1000).optional(),
  conditionText: z.string().trim().max(2000).nullable().optional(),
  externalTarget: ExternalTargetInput.nullable().optional(),
  /** When true, approves the new revision atomically in the same transaction. */
  approve: z.boolean().optional(),
  reason: z.string().trim().min(1).max(4000),
}).refine(input => input.kind !== undefined || input.targetProvisionId !== undefined ||
  input.exactMention !== undefined || input.conditionText !== undefined || input.externalTarget !== undefined,
  "Change the link type, target, mention, condition, or external reference");

const CreateInput = z.strictObject({
  sourceProvisionId: z.string().min(1),
  kind: z.enum(PERSISTED_RELATION_KINDS),
  exactMention: z.string().trim().min(1).max(1000),
  /** Single target (legacy/convenience) or multiple targets for one mention (e.g. "Articles 13 and 14"). */
  targetProvisionId: z.string().min(1).nullable().optional(),
  targetProvisionIds: z.array(z.string().min(1)).max(100).optional(),
  /** Optional group ID so adding another target attaches to an existing link card. */
  draftRelationshipId: z.string().trim().min(1).max(200).optional(),
  conditionText: z.string().trim().max(2000).nullable().optional(),
  externalTarget: ExternalTargetInput.nullable().optional(),
  /** Defaults to true because a reviewer explicitly authored the link. */
  approve: z.boolean().optional(),
  reason: z.string().trim().min(1).max(4000),
});

type RelationRow = {
  id: string; revision: number; content_hash: string; source_version_id: string | null;
  source_provision_id: string; source_provision_revision: number; target_provision_id: string | null;
  reference_occurrence_id: string | null; reference_occurrence_revision: number | null; kind: string;
  basis: string; supporting_passages: unknown; role: string | null; condition_text: string | null; status: string;
  reference_type: string | null; exact_mention: string; detected_by: string[]; target_hint: string | null;
  external_target: unknown; semantic_effect: unknown;
};

function normalizeExternalTarget(
  input: z.infer<typeof ExternalTargetInput> | null | undefined,
  fallback: unknown,
  targetProvisionId: string | null,
): unknown {
  if (targetProvisionId) return null;
  if (input === undefined) return fallback;
  if (input === null) return null;
  return {
    instrumentHint: input.instrumentHint,
    provisionHint: input.provisionHint?.trim() ? input.provisionHint.trim() : null,
    versionStatus: "unresolved",
    availability: "unavailable",
  };
}

/** A reviewer's fix to an edge is revision N+1 of the same edge; manual additions enter the active review set. */
export class KbRelationCorrectionService {
  constructor(private readonly pool: Pool) {}

  async create(actorId: string, sourceId: string, versionId: string, raw: unknown): Promise<{
    id: string; revision: number; contentHash: string;
    created: Array<{ id: string; revision: number; contentHash: string }>;
    relations: HydratedReviewRelation[];
  }> {
    const input = CreateInput.parse(raw);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const user = await approvedUser(client, actorId);
      const source = await client.query<SourceRow>(`SELECT s.* FROM kb_sources s
        JOIN kb_source_versions v ON v.source_id = s.id WHERE s.id = $1 AND v.id = $2`, [sourceId, versionId]);
      if (!source.rows[0]) throw new KbAccessDeniedError();
      await requireSourcePermission(client, actorId, source.rows[0], "review", user);
      await assertVersionUnlocked(client, versionId);

      const reviewSet = await client.query<{ id: string }>(`SELECT id FROM kb_review_sets
        WHERE source_version_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE`, [versionId]);
      const reviewSetId = reviewSet.rows[0]?.id;
      if (!reviewSetId) throw new Error("No review set exists for this version yet");

      const requestedIds = input.targetProvisionIds !== undefined
        ? [...new Set(input.targetProvisionIds)]
        : input.targetProvisionId ? [input.targetProvisionId] : [];
      for (const targetId of requestedIds) {
        if (targetId === input.sourceProvisionId) throw new Error("A link cannot point at its own article");
      }
      const neededProvisionIds = [...new Set([input.sourceProvisionId, ...requestedIds])];
      const latestRows = (await client.query<{ id: string; revision: number }>(`
        SELECT DISTINCT ON (id) id, revision FROM kb_provisions
        WHERE id = ANY($1::text[]) AND source_version_id = $2
        ORDER BY id, revision DESC`, [neededProvisionIds, versionId])).rows;
      const latestById = new Map(latestRows.map(r => [r.id, Number(r.revision)]));
      const sourceRevision = latestById.get(input.sourceProvisionId);
      if (!sourceRevision) throw new Error("The source article does not belong to this version");

      const targets: Array<string | null> = requestedIds.length ? requestedIds : [null];
      const targetRevisions = new Map<string, number>();
      for (const targetId of requestedIds) {
        const rev = latestById.get(targetId);
        if (!rev) throw new Error("The target is not an article of this version");
        targetRevisions.set(targetId, rev);
      }

      const conditionText = input.conditionText?.trim() ? input.conditionText.trim() : null;
      const supportingPassages = [{ exactQuote: input.exactMention }];
      const groupId = input.draftRelationshipId || `kbr_m_${randomUUID().replace(/-/g, "").slice(0, 32)}`;
      let nextOrdinal = Number((await client.query<{ next_ord: number }>(`
        SELECT COALESCE(MAX(ordinal), -1) + 1 AS next_ord FROM kb_review_set_relations WHERE review_set_id = $1`,
      [reviewSetId])).rows[0]?.next_ord ?? 0);

      const created: Array<{ id: string; revision: number; contentHash: string }> = [];
      for (let i = 0; i < targets.length; i++) {
        const targetProvisionId = targets[i]!;
        const targetRevision = targetProvisionId ? targetRevisions.get(targetProvisionId)! : null;
        const externalTarget = normalizeExternalTarget(input.externalTarget, null, targetProvisionId);
        const status = targetProvisionId ? "proposed"
          : externalTarget || input.kind === "external_reference" ? "external_unavailable" : "unresolved";
        const relationId = i === 0 && !input.draftRelationshipId
          ? groupId
          : `kbr_m_${randomUUID().replace(/-/g, "").slice(0, 32)}`;
        const revision = 1;
        const contentHash = relationRevisionHash({
          id: relationId, revision, sourceVersionId: versionId,
          sourceProvisionId: input.sourceProvisionId, sourceProvisionRevision: Number(sourceRevision),
          targetProvisionId, targetProvisionRevision: targetRevision,
          occurrenceId: null, kind: input.kind, referenceType: null, status,
          exactMention: input.exactMention, targetHint: null, externalTarget,
          semanticEffect: null, role: null, conditionText, supportingPassages,
        });

        await client.query(`INSERT INTO kb_legal_relation_revisions
          (id, revision, source_provision_id, source_provision_revision, target_provision_id, target_provision_revision,
           reference_occurrence_id, reference_occurrence_revision, kind, basis, supporting_passages, content_hash,
           role, condition_text, source_version_id, status, reference_type, exact_mention, detected_by, target_hint,
           external_target, semantic_effect)
          VALUES ($1,$2,$3,$4,$5,$6,NULL,NULL,$7,'explicit',$8,$9,NULL,$10,$11,$12,NULL,$13,$14,NULL,$15,NULL)`, [
          relationId, revision, input.sourceProvisionId, sourceRevision, targetProvisionId, targetRevision,
          input.kind, JSON.stringify(supportingPassages), contentHash, conditionText, versionId, status,
          input.exactMention, ["reviewer"], externalTarget === null ? null : JSON.stringify(externalTarget),
        ]);

        await client.query(`INSERT INTO kb_review_set_relations
          (review_set_id, source_version_id, relation_id, relation_revision, ordinal, draft_relationship_id,
           review_flags, has_blocking_flag)
          VALUES ($1,$2,$3,$4,$5,$6,'[]'::jsonb,false)`, [
          reviewSetId, versionId, relationId, revision, nextOrdinal++, groupId,
        ]);

        if (input.approve !== false) {
          await client.query(`INSERT INTO kb_relation_reviews
            (id, reviewer_user_id, relation_id, relation_revision, revision_hash, decision, reason, reviewed_at)
            VALUES ($1,$2,$3,$4,$5,'approve',$6,now())`, [
            randomUUID(), actorId, relationId, revision, contentHash, input.reason,
          ]);
        }

        await client.query(`INSERT INTO kb_audit_events (actor_user_id, event_type, entity_id, details)
          VALUES ($1,'relation_created',$2,$3)`, [actorId, relationId, JSON.stringify({
          sourceVersionId: versionId, sourceProvisionId: input.sourceProvisionId,
          targetProvisionId, draftRelationshipId: groupId, kind: input.kind, exactMention: input.exactMention,
          approved: input.approve !== false, reason: input.reason,
        })]);
        created.push({ id: relationId, revision, contentHash });
      }

      const relations = await loadReviewRelations(client, versionId, created.map(c => c.id));
      await client.query("COMMIT");
      return { ...created[0]!, created, relations };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async revise(actorId: string, relationId: string, raw: unknown): Promise<{ id: string; revision: number;
    contentHash: string; relation: HydratedReviewRelation | null }> {
    const input = ReviseInput.parse(raw);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const user = await approvedUser(client, actorId);
      const current = (await client.query<RelationRow>(`SELECT * FROM kb_legal_relation_revisions
        WHERE id = $1 ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [relationId])).rows[0];
      if (!current?.source_version_id) throw new KbAccessDeniedError();
      if (Number(current.revision) !== input.revision || current.content_hash !== input.revisionHash) {
        throw new Error("Link is stale or its exact content hash does not match");
      }
      const source = await client.query<SourceRow>(`SELECT s.* FROM kb_sources s
        JOIN kb_source_versions v ON v.source_id = s.id WHERE v.id = $1`, [current.source_version_id]);
      if (!source.rows[0]) throw new KbAccessDeniedError();
      await requireSourcePermission(client, actorId, source.rows[0], "review", user);
      await assertVersionUnlocked(client, current.source_version_id);

      // Endpoints bind to the latest revision of each article, so a link corrected after an edit follows it.
      const targetProvisionId = input.targetProvisionId === undefined ? current.target_provision_id
        : input.targetProvisionId;
      if (targetProvisionId === current.source_provision_id) throw new Error("A link cannot point at its own article");
      const neededIds = targetProvisionId ? [current.source_provision_id, targetProvisionId] : [current.source_provision_id];
      const latestRows = (await client.query<{ id: string; revision: number }>(`
        SELECT DISTINCT ON (id) id, revision FROM kb_provisions
        WHERE id = ANY($1::text[]) AND source_version_id = $2
        ORDER BY id, revision DESC`, [neededIds, current.source_version_id])).rows;
      const latestById = new Map(latestRows.map(r => [r.id, Number(r.revision)]));
      const sourceRevision = latestById.get(current.source_provision_id);
      if (!sourceRevision) throw new Error("The link's source article no longer exists");
      const targetRevision = targetProvisionId ? (latestById.get(targetProvisionId) ?? null) : null;
      if (targetProvisionId && !targetRevision) throw new Error("The new target is not an article of this version");
      const kind = input.kind ?? current.kind;
      const exactMention = input.exactMention ?? current.exact_mention;
      const conditionText = input.conditionText === undefined ? current.condition_text
        : input.conditionText?.trim() ? input.conditionText.trim() : null;
      const externalTarget = normalizeExternalTarget(input.externalTarget, current.external_target, targetProvisionId);
      const status = targetProvisionId ? "proposed"
        : externalTarget || kind === "external_reference" ? "external_unavailable" : "unresolved";
      const referenceType = input.kind !== undefined && input.kind !== current.kind ? null : current.reference_type;
      const revision = Number(current.revision) + 1;
      const contentHash = relationRevisionHash({ id: relationId, revision, sourceVersionId: current.source_version_id,
        sourceProvisionId: current.source_provision_id, sourceProvisionRevision: Number(sourceRevision),
        targetProvisionId, targetProvisionRevision: targetRevision === null ? null : Number(targetRevision),
        occurrenceId: current.reference_occurrence_id, kind, referenceType, status,
        exactMention, targetHint: current.target_hint, externalTarget,
        semanticEffect: current.semantic_effect, role: current.role, conditionText,
        supportingPassages: current.supporting_passages });
      await client.query(`INSERT INTO kb_legal_relation_revisions
        (id, revision, source_provision_id, source_provision_revision, target_provision_id, target_provision_revision,
         reference_occurrence_id, reference_occurrence_revision, kind, basis, supporting_passages, content_hash,
         role, condition_text, source_version_id, status, reference_type, exact_mention, detected_by, target_hint,
         external_target, semantic_effect)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`, [relationId, revision,
        current.source_provision_id, sourceRevision, targetProvisionId, targetRevision, current.reference_occurrence_id,
        current.reference_occurrence_revision, kind, current.basis, JSON.stringify(current.supporting_passages),
        contentHash, current.role, conditionText, current.source_version_id, status, referenceType,
        exactMention, current.detected_by, current.target_hint,
        externalTarget === null ? null : JSON.stringify(externalTarget),
        current.semantic_effect === null ? null : JSON.stringify(current.semantic_effect)]);

      if (input.approve) {
        await client.query(`INSERT INTO kb_relation_reviews
          (id, reviewer_user_id, relation_id, relation_revision, revision_hash, decision, reason, reviewed_at)
          VALUES ($1,$2,$3,$4,$5,'approve',$6,now())`, [
          randomUUID(), actorId, relationId, revision, contentHash, input.reason,
        ]);
      }

      await client.query(`INSERT INTO kb_audit_events (actor_user_id, event_type, entity_id, details)
        VALUES ($1,'relation_revised',$2,$3)`, [actorId, relationId, JSON.stringify({ fromRevision: current.revision,
        revision, kind, previousKind: current.kind, targetProvisionId,
        previousTarget: current.target_provision_id, exactMention, approved: Boolean(input.approve),
        reason: input.reason })]);
      const [relation] = await loadReviewRelations(client, current.source_version_id, [relationId]);
      await client.query("COMMIT");
      return { id: relationId, revision, contentHash, relation: relation ?? null };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
}

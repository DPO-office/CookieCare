import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { hashRevision } from "../schemas/common.js";
import { approvedUser, KbAccessDeniedError, requireSourcePermission, type SourceRow } from "./source-store.js";
import { MEMBER_STATE_SQL, RELATION_STATE_SQL, relationDecisionReason, type ReviewProvisionRow,
  type ReviewRelationRow } from "./review-queries.js";

export class KbVersionLockedError extends Error {
  constructor() { super("This source version is locked; upload a new version to change it"); }
}

/** Every review and revision write calls this inside its transaction. */
export async function assertVersionUnlocked(client: PoolClient, sourceVersionId: string): Promise<void> {
  const locked = await client.query("SELECT 1 FROM kb_baseline_locks WHERE source_version_id = $1",
    [sourceVersionId]);
  if (locked.rows.length) throw new KbVersionLockedError();
}

export interface BaselineManifestEntry {
  provisionId: string; revision: number; contentHash: string; kind: string; label: string | null;
  /** The approval this revision was locked on; absent in locks written before edges were stored. */
  reviewId?: string;
}
/** One approved edge, bound to the exact revisions it was read from. */
export interface BaselineRelationEntry {
  relationId: string; revision: number; contentHash: string; reviewId: string; kind: string; status: string;
  sourceProvisionId: string; sourceProvisionRevision: number;
  targetProvisionId: string | null; targetProvisionRevision: number | null;
}

const LockInput = z.strictObject({ note: z.string().trim().max(4000).optional(),
  /** The reviewer confirms the PDF is the official published text; publication requires it. */
  confirmOfficialText: z.boolean().optional() });

export class KbLinksPendingError extends Error {
  constructor(readonly pending: number) {
    super(`Every flagged or legal-effect link needs a decision before locking (${pending} left)`);
  }
}

/** Freezes the latest review set once every provision's latest revision is approved. */
export class KbBaselineLockService {
  constructor(private readonly pool: Pool) {}

  async lock(actorId: string, sourceId: string, versionId: string, raw: unknown = {}): Promise<{
    id: string; manifestHash: string; provisionCount: number; relationCount: number; lockedAt: string;
    authorityVerified: boolean }> {
    const input = LockInput.parse(raw ?? {});
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const user = await approvedUser(client, actorId);
      const source = await client.query<SourceRow>(`
        SELECT s.* FROM kb_sources s JOIN kb_source_versions v ON v.source_id = s.id
        WHERE s.id = $1 AND v.id = $2 FOR UPDATE OF v`, [sourceId, versionId]);
      if (!source.rows[0]) throw new KbAccessDeniedError();
      await requireSourcePermission(client, actorId, source.rows[0], "review", user);
      await assertVersionUnlocked(client, versionId);
      const set = await client.query<{ id: string }>(`SELECT id FROM kb_review_sets
        WHERE source_version_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [versionId]);
      const reviewSetId = set.rows[0]?.id;
      if (!reviewSetId) throw new Error("There are no extracted provisions to lock");
      const members = (await client.query<ReviewProvisionRow>(
        `${MEMBER_STATE_SQL} WHERE m.review_set_id = $1 ORDER BY m.ordinal`, [reviewSetId])).rows;
      if (!members.length) throw new Error("There are no extracted provisions to lock");
      const pending = members.filter(member => member.latest_review?.decision !== "approve");
      if (pending.length) {
        throw new Error(`Every provision must be approved before locking (${pending.length} not approved)`);
      }
      const relations = (await client.query<ReviewRelationRow>(
        `${RELATION_STATE_SQL} WHERE sr.review_set_id = $1 ORDER BY sr.ordinal`, [reviewSetId])).rows;
      const decided = (row: ReviewRelationRow) => row.latest_review?.decision === "approve" ||
        row.latest_review?.decision === "reject";
      const pendingLinks = relations.filter(row => row.latest_review?.decision === "request_changes" ||
        (relationDecisionReason(row) !== null && !decided(row)));
      if (pendingLinks.length) throw new KbLinksPendingError(pendingLinks.length);

      const lockedAt = new Date().toISOString();
      // A clean plain link is accepted with its approved source article; the decision is still recorded per edge.
      const relationManifest: BaselineRelationEntry[] = [];
      for (const row of relations) {
        if (row.latest_review?.decision === "reject") continue;
        let reviewId = row.latest_review?.decision === "approve" ? row.latest_review.id : null;
        if (!reviewId) {
          reviewId = randomUUID();
          await client.query(`INSERT INTO kb_relation_reviews
            (id, reviewer_user_id, relation_id, relation_revision, revision_hash, decision, reason, reviewed_at)
            VALUES ($1,$2,$3,$4,$5,'approve',$6,$7)`, [reviewId, actorId, row.id, row.revision, row.content_hash,
            "Accepted with its approved article at lock (no flags)", lockedAt]);
        }
        relationManifest.push({ relationId: row.id, revision: Number(row.revision), contentHash: row.content_hash,
          reviewId, kind: row.kind, status: row.status,
          sourceProvisionId: row.source_provision_id, sourceProvisionRevision: Number(row.source_provision_revision),
          targetProvisionId: row.target_provision_id,
          targetProvisionRevision: row.target_provision_revision === null ? null : Number(row.target_provision_revision) });
      }
      const manifest: BaselineManifestEntry[] = members.map(member => ({ provisionId: member.id,
        revision: Number(member.revision), contentHash: member.content_hash, kind: member.kind,
        label: member.original_label, reviewId: member.latest_review!.id }));
      const manifestHash = hashRevision({ sourceVersionId: versionId, reviewSetId, manifest, relationManifest });
      const id = randomUUID();
      await client.query(`INSERT INTO kb_baseline_locks
        (id, source_version_id, review_set_id, manifest, manifest_hash, provision_count, note, locked_by, locked_at,
         relation_manifest, relation_count)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [id, versionId, reviewSetId, JSON.stringify(manifest),
        manifestHash, manifest.length, input.note || null, actorId, lockedAt, JSON.stringify(relationManifest),
        relationManifest.length]);
      let authorityVerified = (source.rows[0] as SourceRow & { authority_status?: string }).authority_status === "verified";
      if (input.confirmOfficialText && !authorityVerified) {
        await client.query("UPDATE kb_sources SET authority_status = 'verified' WHERE id = $1", [sourceId]);
        authorityVerified = true;
      }
      await client.query(`INSERT INTO kb_audit_events (actor_user_id, event_type, entity_id, details)
        VALUES ($1,'baseline_locked',$2,$3)`, [actorId, versionId,
        JSON.stringify({ lockId: id, reviewSetId, manifestHash, provisionCount: manifest.length,
          relationCount: relationManifest.length, officialTextConfirmed: Boolean(input.confirmOfficialText) })]);
      await client.query("COMMIT");
      return { id, manifestHash, provisionCount: manifest.length, relationCount: relationManifest.length, lockedAt,
        authorityVerified };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
}

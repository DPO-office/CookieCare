import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { hashRevision } from "../schemas/common.js";
import { approvedUser, KbAccessDeniedError, requireSourcePermission, type SourceRow } from "./source-store.js";
import { MEMBER_STATE_SQL, type ReviewProvisionRow } from "./review-queries.js";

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
}

const LockInput = z.strictObject({ note: z.string().trim().max(4000).optional() });

/** Freezes the latest review set once every provision's latest revision is approved. */
export class KbBaselineLockService {
  constructor(private readonly pool: Pool) {}

  async lock(actorId: string, sourceId: string, versionId: string, raw: unknown = {}): Promise<{
    id: string; manifestHash: string; provisionCount: number; lockedAt: string }> {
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
      const manifest: BaselineManifestEntry[] = members.map(member => ({ provisionId: member.id,
        revision: Number(member.revision), contentHash: member.content_hash, kind: member.kind,
        label: member.original_label }));
      const manifestHash = hashRevision({ sourceVersionId: versionId, reviewSetId, manifest });
      const id = randomUUID();
      const lockedAt = new Date().toISOString();
      await client.query(`INSERT INTO kb_baseline_locks
        (id, source_version_id, review_set_id, manifest, manifest_hash, provision_count, note, locked_by, locked_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, versionId, reviewSetId, JSON.stringify(manifest),
        manifestHash, manifest.length, input.note || null, actorId, lockedAt]);
      await client.query(`INSERT INTO kb_audit_events (actor_user_id, event_type, entity_id, details)
        VALUES ($1,'baseline_locked',$2,$3)`, [actorId, versionId,
        JSON.stringify({ lockId: id, reviewSetId, manifestHash, provisionCount: manifest.length })]);
      await client.query("COMMIT");
      return { id, manifestHash, provisionCount: manifest.length, lockedAt };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
}

import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { approvedUser, KbAccessDeniedError, requireSourcePermission, type SourceRow, type UserRow } from "./source-store.js";
import { assertVersionUnlocked } from "./baseline-lock.js";

const ReviewInput = z.strictObject({
  targetKind: z.enum(["provision", "requirement", "profile", "relation"]),
  targetId: z.string().min(1), revision: z.number().int().positive(),
  revisionHash: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(["approve", "reject", "request_changes"]),
  reason: z.string().trim().min(1).max(4000),
});
export type SubmitReview = z.infer<typeof ReviewInput>;

const BulkInput = z.strictObject({
  decision: z.enum(["approve", "reject", "request_changes"]),
  reason: z.string().trim().min(1).max(4000),
  items: z.array(z.strictObject({ targetId: z.string().min(1), revision: z.number().int().positive(),
    revisionHash: z.string().regex(/^[a-f0-9]{64}$/) })).min(1).max(2000),
});
export type SubmitBulkProvisionReview = z.infer<typeof BulkInput>;

const TARGETS = {
  provision: { table: "kb_provisions", source: "source_version_id", hash: "content_hash" },
  requirement: { table: "kb_rules", source: "source_version_id", hash: "content_hash" },
  profile: { table: "kb_rule_profiles", source: "source_version_id", hash: "content_hash" },
  relation: { table: "kb_legal_relation_revisions", source: null, hash: "content_hash" },
} as const;

/** Reviews are append-only decisions against one exact immutable revision. */
export class KbReviewService {
  constructor(private readonly pool: Pool) {}

  async submit(actorId: string, raw: SubmitReview): Promise<{ id: string; reviewedAt: string }> {
    const input = ReviewInput.parse(raw);
    return this.transaction(async client => {
      const user = await approvedUser(client, actorId);
      return this.record(client, actorId, user, input);
    });
  }

  /** One decision applied to many exact provision revisions; all or nothing. */
  async submitProvisions(actorId: string, raw: SubmitBulkProvisionReview): Promise<{
    count: number; reviewedAt: string; reviews: Array<{ id: string; targetId: string; reviewedAt: string }>;
  }> {
    return this.submitMany(actorId, "provision", raw);
  }

  /** One decision for every edge read from one mention (a range citation is one edge per target). */
  async submitRelations(actorId: string, raw: SubmitBulkProvisionReview): Promise<{
    count: number; reviewedAt: string; reviews: Array<{ id: string; targetId: string; reviewedAt: string }>;
  }> {
    return this.submitMany(actorId, "relation", raw);
  }

  private async submitMany(actorId: string, targetKind: "provision" | "relation",
    raw: SubmitBulkProvisionReview): Promise<{
    count: number; reviewedAt: string; reviews: Array<{ id: string; targetId: string; reviewedAt: string }>;
  }> {
    const input = BulkInput.parse(raw);
    return this.transaction(async client => {
      const user = await approvedUser(client, actorId);
      const verifiedVersions = new Set<string>();
      const reviews: Array<{ id: string; targetId: string; reviewedAt: string }> = [];
      let reviewedAt = new Date().toISOString();
      for (const item of input.items) {
        const res = await this.record(client, actorId, user, { targetKind, targetId: item.targetId,
          revision: item.revision, revisionHash: item.revisionHash, decision: input.decision,
          reason: input.reason }, verifiedVersions);
        reviewedAt = res.reviewedAt;
        reviews.push({ id: res.id, targetId: item.targetId, reviewedAt: res.reviewedAt });
      }
      return { count: input.items.length, reviewedAt, reviews };
    });
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  private async record(client: PoolClient, actorId: string, user: UserRow,
    input: SubmitReview, verifiedVersions?: Set<string>): Promise<{ id: string; reviewedAt: string }> {
    const row = await this.targetRow(client, input);
    if (!row || Number(row.revision) !== input.revision || row.content_hash !== input.revisionHash) {
      throw new Error("Review target is stale or its exact content hash does not match");
    }
    if (!verifiedVersions?.has(row.source_version_id)) {
      const source = await client.query<SourceRow>(`
        SELECT s.* FROM kb_sources s JOIN kb_source_versions v ON v.source_id = s.id
        WHERE v.id = $1`, [row.source_version_id]);
      if (!source.rows[0]) throw new KbAccessDeniedError();
      await requireSourcePermission(client, actorId, source.rows[0], "review", user);
      await assertVersionUnlocked(client, row.source_version_id);
      verifiedVersions?.add(row.source_version_id);
    }
    const id = randomUUID();
    const reviewedAt = new Date().toISOString();
    if (input.targetKind === "relation") {
      await client.query(`INSERT INTO kb_relation_reviews
        (id, reviewer_user_id, relation_id, relation_revision, revision_hash, decision, reason, reviewed_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, actorId, input.targetId,
        input.revision, input.revisionHash, input.decision, input.reason, reviewedAt]);
    } else {
      const column = input.targetKind === "provision" ? "provision" :
        input.targetKind === "requirement" ? "rule" : "profile";
      await client.query(`INSERT INTO kb_reviews
        (id, reviewer_user_id, target_kind, ${column}_id, ${column}_revision,
         revision_hash, decision, reason, reviewed_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, actorId, input.targetKind,
        input.targetId, input.revision, input.revisionHash,
        input.decision, input.reason, reviewedAt]);
    }
    return { id, reviewedAt };
  }

  private async targetRow(client: PoolClient, input: SubmitReview): Promise<{
    revision: number; content_hash: string; source_version_id: string } | null> {
    const target = TARGETS[input.targetKind];
    if (input.targetKind === "relation") {
      const found = await client.query<{ revision: number; content_hash: string; source_version_id: string }>(`
        SELECT r.revision, r.content_hash, p.source_version_id
        FROM kb_legal_relation_revisions r JOIN kb_provisions p
          ON p.id = r.source_provision_id AND p.revision = r.source_provision_revision
        WHERE r.id = $1 ORDER BY r.revision DESC LIMIT 1 FOR UPDATE OF r`, [input.targetId]);
      return found.rows[0] ?? null;
    }
    const found = await client.query<{ revision: number; content_hash: string; source_version_id: string }>(`
      SELECT revision, ${target.hash} AS content_hash, ${target.source} AS source_version_id
      FROM ${target.table} WHERE id = $1 ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [input.targetId]);
    return found.rows[0] ?? null;
  }
}

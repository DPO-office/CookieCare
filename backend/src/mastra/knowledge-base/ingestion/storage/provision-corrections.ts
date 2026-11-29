import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { hashRevision } from "../schemas/common.js";
import { approvedUser, KbAccessDeniedError, requireSourcePermission, type SourceRow } from "./source-store.js";
import { PERSISTED_PROVISION_KINDS } from "./review-candidates.js";
import { assertVersionUnlocked } from "./baseline-lock.js";

const PersistedKind = z.string().refine(kind => PERSISTED_PROVISION_KINDS.has(kind), "Unsupported provision kind");

const Revision = z.strictObject({
  provisionId: z.string().min(1), basedOnRevision: z.number().int().positive(),
  expectedHash: z.string().regex(/^[a-f0-9]{64}$/),
  changes: z.strictObject({
    text: z.string().refine(text => text.trim().length > 0, "Text cannot be empty").optional(),
    kind: PersistedKind.optional(),
    originalLabel: z.string().trim().max(500).nullable().optional(),
  }),
  reason: z.string().trim().min(1).max(4000),
});
export type ProvisionRevisionInput = z.infer<typeof Revision>;

const Correction = z.strictObject({
  provisionId: z.string().min(1), basedOnRevision: z.number().int().positive(),
  expectedHash: z.string().regex(/^[a-f0-9]{64}$/), kind: PersistedKind,
  reason: z.string().trim().min(1).max(4000),
});
export type ProvisionKindCorrection = z.infer<typeof Correction>;

/**
 * Human corrections append a new immutable provision revision. Source fragments are copied, so
 * the revision still points at the original wording; a text edit is recorded in `normalization`.
 */
export class KbProvisionCorrectionService {
  constructor(private readonly pool: Pool) {}

  async correctKind(actorId: string, raw: ProvisionKindCorrection): Promise<{
    id: string; revision: number; contentHash: string }> {
    const input = Correction.parse(raw);
    return this.revise(actorId, { provisionId: input.provisionId, basedOnRevision: input.basedOnRevision,
      expectedHash: input.expectedHash, changes: { kind: input.kind }, reason: input.reason });
  }

  async revise(actorId: string, raw: ProvisionRevisionInput): Promise<{
    id: string; revision: number; contentHash: string }> {
    const input = Revision.parse(raw);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const user = await approvedUser(client, actorId);
      const found = await client.query<{
        id: string; revision: number; source_version_id: string; kind: string;
        citation: unknown; parent_id: string | null; parent_revision: number | null;
        original_label: string | null; semantic_purposes: string[]; text: string;
        normalization: unknown; source_assembly?: Record<string, unknown> | null; content_hash: string }>(`
        SELECT * FROM kb_provisions WHERE id = $1 ORDER BY revision DESC LIMIT 1 FOR UPDATE`, [input.provisionId]);
      const current = found.rows[0];
      if (!current || Number(current.revision) !== input.basedOnRevision ||
          current.content_hash !== input.expectedHash) throw new Error("Provision revision is stale");
      const source = await client.query<SourceRow>(`
        SELECT s.* FROM kb_sources s JOIN kb_source_versions v ON v.source_id = s.id
        WHERE v.id = $1`, [current.source_version_id]);
      if (!source.rows[0]) throw new KbAccessDeniedError();
      await requireSourcePermission(client, actorId, source.rows[0], "review", user);
      await assertVersionUnlocked(client, current.source_version_id);

      const kind = input.changes.kind ?? current.kind;
      const text = input.changes.text ?? current.text;
      const originalLabel = input.changes.originalLabel === undefined
        ? current.original_label : input.changes.originalLabel || null;
      const changed = [kind !== current.kind && "kind", text !== current.text && "text",
        originalLabel !== current.original_label && "label"].filter((field): field is string => Boolean(field));
      if (!changed.length) throw new Error("Correction must change the provision");
      const revision = Number(current.revision) + 1;
      const previous = Array.isArray(current.normalization) ? current.normalization : [];
      const normalization = changed.includes("text") ? [...previous, { type: "human_edit",
        fromRevision: Number(current.revision), fromHash: current.content_hash, fields: changed }] : previous;
      const sourceAssembly = current.source_assembly ? { ...current.source_assembly,
        ...(text !== current.text ? { textPieces: null, requiresRealignment: true } : {}) } : undefined;
      const contentHash = hashRevision({ id: current.id, revision,
        sourceVersionId: current.source_version_id, citation: current.citation,
        parentId: current.parent_id, parentRevision: current.parent_revision,
        kind, originalLabel, semanticPurposes: current.semantic_purposes, text, normalization, ...(sourceAssembly ? { sourceAssembly } : {}) });
      await client.query(`INSERT INTO kb_provisions
        (id, revision, source_version_id, citation, parent_id, parent_revision,
         kind, original_label, semantic_purposes, text, reconstruction_status,
         normalization, content_hash, source_assembly)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'needs_review',$11,$12,$13)`, [
        current.id, revision, current.source_version_id, JSON.stringify(current.citation),
        current.parent_id, current.parent_revision, kind, originalLabel,
        current.semantic_purposes, text, JSON.stringify(normalization), contentHash, sourceAssembly ? JSON.stringify(sourceAssembly) : null]);
      await client.query(`INSERT INTO kb_provision_fragments
        (provision_id, provision_revision, source_version_id, ordinal, block_id, start_offset, end_offset)
        SELECT provision_id, $3, source_version_id, ordinal, block_id, start_offset, end_offset
        FROM kb_provision_fragments WHERE provision_id = $1 AND provision_revision = $2`,
      [current.id, current.revision, revision]);
      await client.query(`INSERT INTO kb_audit_events (actor_user_id,event_type,entity_id,details)
        VALUES ($1,$2,$3,$4)`, [actorId,
        changed.length === 1 && changed[0] === "kind" ? "provision_kind_corrected" : "provision_revised",
        current.id, JSON.stringify({ fromRevision: current.revision, toRevision: revision, fields: changed,
          ...(changed.includes("kind") ? { fromKind: current.kind, toKind: kind } : {}),
          reason: input.reason, correctionId: randomUUID() })]);
      await client.query("COMMIT");
      return { id: current.id, revision, contentHash };
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
}

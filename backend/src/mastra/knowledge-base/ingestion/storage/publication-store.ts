import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { hashRevision, KB_SCHEMA_VERSION } from "../schemas/common.js";
import { PublicationManifestSchema, type PublicationManifest, type SearchEntry } from "../schemas/publication.js";
import type { ApprovedRecordState, IndexReadiness, SourceReadiness } from "../publication/preflight.js";
import type { SearchRecord } from "../publication/search-entries.js";
import { buildContextPack, citationAliases, citationFromPath, edgeIndex, isOperativeKind, passageHeader,
  selectIndexable, type LockedEdge, type LockedProvision } from "../publication/provision-index.js";
import type { PublicationGateway, PublicationPlan } from "../workflows/publish-approved-workflow.js";
import type { BaselineManifestEntry, BaselineRelationEntry } from "./baseline-lock.js";
import { approvedUser, KbAccessDeniedError, requireSourcePermission, type SourceRow } from "./source-store.js";
import type { KbJobStore } from "./job-store.js";

/** Bump when what a passage is searched by changes; a new version means a new publication. */
export const PASSAGE_INDEX_VERSION = "kb-passages-v1";
export const indexVersionFor = (embedding: { model: string; dimensions: number }) =>
  `${PASSAGE_INDEX_VERSION}:${embedding.model}:${embedding.dimensions}`;

export class KbPublicationBlockedError extends Error {}

type Baseline = {
  lock: { id: string; source_version_id: string; manifest: BaselineManifestEntry[];
    relation_manifest: BaselineRelationEntry[] };
  source: SourceRow & { jurisdiction: string | null; tags: string[]; authority_status: string };
  version: { language: string | null; effective_from: string | null; effective_until: string | null };
  provisions: LockedProvision[];
  edges: LockedEdge[];
  reviewIds: Map<string, string>;
};

type Queryable = Pick<PoolClient, "query">;

const dateText = (value: unknown): string | null => value === null || value === undefined ? null
  : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);

/** The locked provisions and edges exactly as frozen, with the source facts every passage is filtered by. */
async function loadBaseline(client: Queryable, lockId: string): Promise<Baseline> {
  const lock = (await client.query<Baseline["lock"]>(`SELECT id, source_version_id, manifest, relation_manifest
    FROM kb_baseline_locks WHERE id = $1`, [lockId])).rows[0];
  if (!lock) throw new Error("Baseline lock not found");
  const facts = (await client.query<Baseline["source"] & Baseline["version"]>(`
    SELECT s.*, v.language, v.effective_from, v.effective_until FROM kb_source_versions v
    JOIN kb_sources s ON s.id = v.source_id WHERE v.id = $1`, [lock.source_version_id])).rows[0];
  if (!facts) throw new Error("Locked source version not found");
  const ids = lock.manifest.map(entry => entry.provisionId);
  const rows = ids.length ? (await client.query<{ id: string; revision: number; kind: string; parent_id: string | null;
    citation: { path?: string[]; label?: string }; text: string; original_label: string | null }>(`
    SELECT p.id, p.revision, p.kind, p.parent_id, p.citation, p.text, p.original_label
    FROM kb_provisions p JOIN jsonb_to_recordset($1::jsonb) AS m(id text, revision int)
      ON m.id = p.id AND m.revision = p.revision`,
  [JSON.stringify(lock.manifest.map(entry => ({ id: entry.provisionId, revision: entry.revision })))])).rows : [];
  const byKey = new Map(rows.map(row => [`${row.id}:${row.revision}`, row]));
  const provisions = lock.manifest.map(entry => {
    const row = byKey.get(`${entry.provisionId}:${entry.revision}`);
    if (!row) throw new Error(`Locked provision ${entry.provisionId} r${entry.revision} is missing`);
    const path = (row.citation.path ?? []).map(String);
    return { id: row.id, revision: Number(row.revision), kind: row.kind, parentId: row.parent_id,
      label: row.citation.label ?? row.original_label ?? row.kind, path, text: row.text };
  });
  const relations = lock.relation_manifest.length ? (await client.query<{ id: string; kind: string;
    source_provision_id: string; target_provision_id: string | null; exact_mention: string; status: string;
    external_target: LockedEdge["externalTarget"] }>(`
    SELECT r.id, r.kind, r.source_provision_id, r.target_provision_id, r.exact_mention, r.status, r.external_target
    FROM kb_legal_relation_revisions r JOIN jsonb_to_recordset($1::jsonb) AS m(id text, revision int)
      ON m.id = r.id AND m.revision = r.revision`,
  [JSON.stringify(lock.relation_manifest.map(entry => ({ id: entry.relationId, revision: entry.revision })))])).rows : [];
  const edges = relations.map(row => ({ id: row.id, kind: row.kind, sourceProvisionId: row.source_provision_id,
    targetProvisionId: row.target_provision_id, exactMention: row.exact_mention, externalTarget: row.external_target,
    status: row.status }));
  // Locks written before review ids were frozen: the latest approval of each locked revision.
  const reviewIds = new Map(lock.manifest.flatMap(entry => entry.reviewId ? [[entry.provisionId, entry.reviewId]] : []));
  const missing = lock.manifest.filter(entry => !entry.reviewId);
  if (missing.length) {
    const found = await client.query<{ provision_id: string; id: string }>(`
      SELECT DISTINCT ON (r.provision_id) r.provision_id, r.id FROM kb_reviews r
      JOIN jsonb_to_recordset($1::jsonb) AS m(id text, revision int)
        ON m.id = r.provision_id AND m.revision = r.provision_revision
      WHERE r.decision = 'approve' ORDER BY r.provision_id, r.reviewed_at DESC, r.id DESC`,
    [JSON.stringify(missing.map(entry => ({ id: entry.provisionId, revision: entry.revision })))]);
    for (const row of found.rows) reviewIds.set(row.provision_id, row.id);
  }
  return { lock, source: facts, version: facts, provisions, edges, reviewIds };
}

function composeManifest(stored: unknown, row: { lexical_status: string; dense_status: string; state: string }):
  PublicationManifest {
  const { manifestHash: _hash, ...core } = stored as PublicationManifest;
  const payload = { ...core, lexicalStatus: row.lexical_status, denseStatus: row.dense_status, state: row.state };
  return PublicationManifestSchema.parse({ ...payload, manifestHash: hashRevision(payload) });
}

/** Search records for every indexable locked provision: header, exact wording, filters, context pack. */
export function searchRecordsFor(baseline: Baseline): SearchRecord[] {
  const byId = new Map(baseline.provisions.map(provision => [provision.id, provision]));
  const edges = edgeIndex(baseline.edges);
  const { source, version } = baseline;
  return selectIndexable(baseline.provisions).map(provision => {
    const pack = buildContextPack(provision, byId, edges);
    const citation = citationFromPath(provision.path, provision.label);
    return { kind: "provision" as const, id: provision.id, revision: provision.revision,
      sourceVersionId: baseline.lock.source_version_id, citation, text: provision.text,
      header: passageHeader(provision, byId, source.title),
      metadata: { sourceId: source.id, instrumentId: source.instrument_id, jurisdiction: source.jurisdiction,
        language: version.language, visibility: source.visibility, workspaceId: source.workspace_id,
        ownerUserId: source.owner_user_id, provisionKind: provision.kind, isOperative: isOperativeKind(provision.kind),
        citationLabel: citation, citationPath: provision.path, citationAliases: citationAliases(provision),
        tags: source.tags ?? [], effectiveFrom: dateText(version.effective_from),
        effectiveUntil: dateText(version.effective_until), dependencyProvisionIds: pack.provisionIds,
        dependencyReasons: pack.reasons, externalDependencies: pack.external } };
  });
}

const RequestInput = z.strictObject({ confirmOfficialText: z.boolean().optional() }).default({});

/** Creates the publication for a locked baseline and queues the job that indexes and activates it. */
export class KbPublicationService {
  constructor(private readonly pool: Pool, private readonly jobs: KbJobStore,
    private readonly embedding: { model: string; dimensions: number }) {}

  async request(actorId: string, sourceId: string, versionId: string, raw: unknown = {}): Promise<{
    publicationId: string; jobId: string; state: string }> {
    const input = RequestInput.parse(raw ?? {});
    const client = await this.pool.connect();
    let publicationId: string;
    let lockId: string;
    try {
      await client.query("BEGIN");
      const user = await approvedUser(client, actorId);
      const source = (await client.query<SourceRow & { authority_status: string }>(`SELECT s.* FROM kb_sources s
        JOIN kb_source_versions v ON v.source_id = s.id WHERE s.id = $1 AND v.id = $2 FOR UPDATE OF s`,
      [sourceId, versionId])).rows[0];
      if (!source) throw new KbAccessDeniedError();
      await requireSourcePermission(client, actorId, source, "review", user);
      const lock = (await client.query<{ id: string }>("SELECT id FROM kb_baseline_locks WHERE source_version_id = $1",
        [versionId])).rows[0];
      if (!lock) throw new KbPublicationBlockedError("Lock this version before publishing it");
      lockId = lock.id;
      if (source.authority_status !== "verified") {
        if (!input.confirmOfficialText) {
          throw new KbPublicationBlockedError("Confirm this PDF is the official published text before publishing");
        }
        await client.query("UPDATE kb_sources SET authority_status = 'verified' WHERE id = $1", [sourceId]);
      }
      const indexVersion = indexVersionFor(this.embedding);
      const existing = (await client.query<{ id: string; state: string }>(`SELECT id, state FROM kb_publications
        WHERE lock_id = $1 AND index_version = $2 AND state IN ('building', 'active')
        ORDER BY created_at DESC LIMIT 1`, [lock.id, indexVersion])).rows[0];
      if (existing) publicationId = existing.id;
      else {
        const baseline = await loadBaseline(client, lock.id);
        const records = searchRecordsFor(baseline);
        if (!records.length) throw new KbPublicationBlockedError("This baseline has no text to index");
        publicationId = randomUUID();
        const createdAt = new Date().toISOString();
        const approvedRecords = [
          ...records.map(record => {
            const reviewId = baseline.reviewIds.get(record.id);
            const entry = baseline.lock.manifest.find(item => item.provisionId === record.id)!;
            if (!reviewId) throw new Error(`Locked provision ${record.id} has no approval to publish`);
            return { kind: "provision" as const, record: { id: record.id, revision: record.revision },
              revisionHash: entry.contentHash, reviewDecisionId: reviewId };
          }),
          ...baseline.lock.relation_manifest.map(entry => ({ kind: "relation" as const,
            record: { id: entry.relationId, revision: entry.revision }, revisionHash: entry.contentHash,
            reviewDecisionId: entry.reviewId })),
        ];
        const payload = { schemaVersion: KB_SCHEMA_VERSION, id: publicationId, sourceVersionIds: [versionId],
          reviewedScope: records.map(record => ({ id: record.id, revision: record.revision })), approvedRecords,
          indexVersion, lexicalStatus: "pending" as const, denseStatus: "pending" as const, state: "building" as const,
          createdAt };
        const manifest = PublicationManifestSchema.parse({ ...payload, manifestHash: hashRevision(payload) });
        await client.query(`INSERT INTO kb_publications
          (id, manifest_hash, manifest, index_version, lexical_status, dense_status, state, created_by, created_at,
           source_id, lock_id)
          VALUES ($1,$2,$3,$4,'pending','pending','building',$5,$6,$7,$8)`, [publicationId, manifest.manifestHash,
          JSON.stringify(manifest), indexVersion, actorId, createdAt, sourceId, lock.id]);
        await client.query(`INSERT INTO kb_audit_events (actor_user_id, event_type, entity_id, details)
          VALUES ($1,'publication_requested',$2,$3)`, [actorId, publicationId,
          JSON.stringify({ lockId: lock.id, sourceVersionId: versionId, passages: records.length,
            links: baseline.lock.relation_manifest.length })]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }

    const active = (await this.pool.query<{ id: string; status: string }>(`SELECT id, status FROM kb_ingestion_jobs
      WHERE publication_id = $1 ORDER BY created_at DESC LIMIT 1`, [publicationId])).rows[0];
    if (active && ["queued", "running", "waiting", "completed"].includes(active.status)) {
      const state = (await this.pool.query<{ state: string }>("SELECT state FROM kb_publications WHERE id = $1",
        [publicationId])).rows[0]?.state ?? "building";
      return { publicationId, jobId: active.id, state };
    }
    const attempts = Number((await this.pool.query<{ count: string }>(
      "SELECT count(*) AS count FROM kb_ingestion_jobs WHERE publication_id = $1", [publicationId])).rows[0]?.count ?? 0);
    const job = await this.jobs.enqueue({ type: "publish_approved", sourceVersionIds: [versionId], publicationId,
      inputDescriptor: { lockId, attempt: attempts + 1 } });
    return { publicationId, jobId: job.id, state: "building" };
  }

  /** Latest publication of a version, for the review screen. */
  async status(versionId: string): Promise<{ publicationId: string; state: string; entryCount: number;
    jobStatus: string | null; error: string | null; activatedAt: string | null } | null> {
    const row = (await this.pool.query<{ id: string; state: string; activated_at: string | null;
      error_message: string | null; job_status: string | null; job_error: string | null; entries: string }>(`
      SELECT p.id, p.state, p.activated_at, p.error_message, j.status AS job_status, j.error_message AS job_error,
        (SELECT count(*) FROM kb_search_entries e WHERE e.publication_id = p.id) AS entries
      FROM kb_publications p JOIN kb_baseline_locks l ON l.id = p.lock_id
      LEFT JOIN LATERAL (SELECT status, error_message FROM kb_ingestion_jobs WHERE publication_id = p.id
        ORDER BY created_at DESC LIMIT 1) j ON true
      WHERE l.source_version_id = $1 ORDER BY p.created_at DESC LIMIT 1`, [versionId])).rows[0];
    return row ? { publicationId: row.id, state: row.state, entryCount: Number(row.entries),
      jobStatus: row.job_status, error: row.job_error ?? row.error_message, activatedAt: row.activated_at } : null;
  }
}

/** Reads and writes publications in PostgreSQL; every fact the gate checks is read back from storage. */
export class PostgresPublicationGateway implements PublicationGateway {
  constructor(private readonly pool: Pool) {}

  private async publication(client: Queryable, publicationId: string) {
    const row = (await client.query<{ id: string; manifest: unknown; lexical_status: string; dense_status: string;
      state: string; lock_id: string | null; index_version: string }>(
      "SELECT * FROM kb_publications WHERE id = $1", [publicationId])).rows[0];
    if (!row?.lock_id) throw new Error("Publication has no baseline lock");
    return row;
  }

  async loadPlan(publicationId: string): Promise<PublicationPlan> {
    const row = await this.publication(this.pool, publicationId);
    const baseline = await loadBaseline(this.pool, row.lock_id!);
    const manifest = composeManifest(row.manifest, row);
    const scope = new Set(manifest.reviewedScope.map(ref => `${ref.id}:${ref.revision}`));
    return { manifest, records: searchRecordsFor(baseline).filter(record => scope.has(`${record.id}:${record.revision}`)) };
  }

  async writeIndexes(publicationId: string, entries: SearchEntry[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const row = await this.publication(client, publicationId);
      if (row.state !== "building") throw new Error("Only a building publication can be indexed");
      for (const entry of entries) {
        const meta = entry.metadata;
        if (!meta || entry.recordKind !== "provision") throw new Error("Search entry lacks passage metadata");
        const keywords = [meta.citationLabel, ...meta.citationPath, ...meta.citationAliases].join(" ");
        await client.query(`INSERT INTO kb_search_entries
          (id, index_version, source_version_id, provision_id, provision_revision, purpose, search_text, text_hash,
           embedding_model, embedding_dimensions, embedding_configuration_version, document_task, query_task, embedding,
           publication_id, source_id, instrument_id, jurisdiction, language, visibility, workspace_id, owner_user_id,
           provision_kind, is_operative, citation_label, citation_path, citation_aliases, tags, effective_from,
           effective_until, chunk_index, chunk_count, search_tsv, dependency_provision_ids, dependency_reasons,
           external_dependencies)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::vector,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,
            $27,$28,$29,$30,$31,$32,
            setweight(to_tsvector('simple', $33), 'A') || setweight(to_tsvector('english', $7), 'B'),
            $34,$35,$36)
          ON CONFLICT (id) DO NOTHING`, [`kbse_${hashRevision({ publicationId, entry: entry.id }).slice(0, 40)}`,
          entry.indexVersion, entry.sourceVersionId, entry.record.id, entry.record.revision, entry.purpose, entry.text,
          entry.textHash, entry.embedding.model, entry.embedding.dimensions, entry.embedding.configurationVersion,
          entry.embedding.documentTask, entry.embedding.queryTask, `[${entry.embedding.vector.join(",")}]`,
          publicationId, meta.sourceId, meta.instrumentId, meta.jurisdiction, meta.language, meta.visibility,
          meta.workspaceId, meta.ownerUserId, meta.provisionKind, meta.isOperative, meta.citationLabel,
          meta.citationPath, meta.citationAliases, meta.tags, meta.effectiveFrom, meta.effectiveUntil,
          entry.chunk?.index ?? 0, entry.chunk?.count ?? 1, keywords, meta.dependencyProvisionIds,
          JSON.stringify(meta.dependencyReasons), JSON.stringify(meta.externalDependencies)]);
      }
      const stored = Number((await client.query<{ count: string }>(
        "SELECT count(*) AS count FROM kb_search_entries WHERE publication_id = $1", [publicationId])).rows[0]?.count);
      if (stored !== new Set(entries.map(entry => entry.id)).size) {
        throw new Error(`Index write is incomplete (${stored} of ${entries.length} entries)`);
      }
      await client.query(`UPDATE kb_publications SET lexical_status = 'ready', dense_status = 'ready',
        error_message = NULL WHERE id = $1`, [publicationId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      await this.pool.query("UPDATE kb_publications SET error_message = $2 WHERE id = $1",
        [publicationId, error instanceof Error ? error.message : String(error)]).catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }

  async loadPreflightFacts(publicationId: string): Promise<{ manifest: PublicationManifest;
    sources: SourceReadiness[]; records: ApprovedRecordState[]; index: IndexReadiness }> {
    const row = await this.publication(this.pool, publicationId);
    const manifest = composeManifest(row.manifest, row);
    const sources = (await this.pool.query<{ id: string; authority_status: string; locked: boolean; mapped: boolean }>(`
      SELECT v.id, s.authority_status,
        EXISTS (SELECT 1 FROM kb_baseline_locks l WHERE l.id = $2 AND l.source_version_id = v.id) AS locked,
        EXISTS (SELECT 1 FROM kb_review_sets rs WHERE rs.source_version_id = v.id) AS mapped
      FROM kb_source_versions v JOIN kb_sources s ON s.id = v.source_id WHERE v.id = ANY($1::text[])`,
    [manifest.sourceVersionIds, row.lock_id])).rows.map(source => ({ sourceVersionId: source.id,
      authorityVerified: source.authority_status === "verified", extractionMapped: source.mapped,
      structureReviewed: source.locked }));
    const ids = (kind: string) => manifest.approvedRecords.filter(entry => entry.kind === kind).map(entry => entry.record.id);
    const provisionStates = (await this.pool.query<{ id: string; revision: number; content_hash: string;
      source_version_id: string; review_id: string | null; decision: ApprovedRecordState["latestDecision"] }>(`
      SELECT p.id, p.revision, p.content_hash, p.source_version_id, r.id AS review_id, r.decision
      FROM kb_provisions p LEFT JOIN LATERAL (SELECT id, decision FROM kb_reviews
        WHERE provision_id = p.id AND provision_revision = p.revision ORDER BY reviewed_at DESC, id DESC LIMIT 1) r ON true
      WHERE p.id = ANY($1::text[])`, [ids("provision")])).rows;
    const relationStates = (await this.pool.query<{ id: string; revision: number; content_hash: string;
      source_version_id: string; review_id: string | null; decision: ApprovedRecordState["latestDecision"] }>(`
      SELECT x.id, x.revision, x.content_hash, x.source_version_id, r.id AS review_id, r.decision
      FROM kb_legal_relation_revisions x LEFT JOIN LATERAL (SELECT id, decision FROM kb_relation_reviews
        WHERE relation_id = x.id AND relation_revision = x.revision ORDER BY reviewed_at DESC, id DESC LIMIT 1) r ON true
      WHERE x.id = ANY($1::text[])`, [ids("relation")])).rows;
    const records: ApprovedRecordState[] = [
      ...provisionStates.map(state => ({ kind: "provision" as const, state })),
      ...relationStates.map(state => ({ kind: "relation" as const, state })),
    ].map(({ kind, state }) => ({ kind, id: state.id, revision: Number(state.revision), contentHash: state.content_hash,
      sourceVersionId: state.source_version_id, latestReviewId: state.review_id, latestDecision: state.decision }));
    const indexed = (await this.pool.query<{ provision_id: string; provision_revision: number; complete: boolean }>(`
      SELECT provision_id, provision_revision,
        bool_and(search_tsv IS NOT NULL AND vector_dims(embedding) = embedding_dimensions) AS complete
      FROM kb_search_entries WHERE publication_id = $1 GROUP BY provision_id, provision_revision`, [publicationId])).rows;
    const verified = indexed.length > 0 && indexed.every(item => item.complete);
    return { manifest, sources, records, index: { indexVersion: row.index_version, lexicalBackend: "pg_fts",
      lexicalVerified: verified && row.lexical_status === "ready", denseVerified: verified && row.dense_status === "ready",
      indexedRecordKeys: indexed.map(item => `provision:${item.provision_id}:${item.provision_revision}`) } };
  }

  async activateIfUnchanged(input: { publicationId: string; manifestHash: string; approvedScopeHash: string;
    jobId: string; leaseOwner: string }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const job = await client.query(`SELECT 1 FROM kb_ingestion_jobs WHERE id = $1 AND publication_id = $2
        AND status = 'running' AND lease_owner = $3 AND lease_until > now() AND cancel_requested_at IS NULL FOR UPDATE`,
      [input.jobId, input.publicationId, input.leaseOwner]);
      if (!job.rows.length) throw new Error("Publication job lease is no longer valid");
      const row = (await client.query<{ id: string; manifest: unknown; lexical_status: string; dense_status: string;
        state: string; source_id: string | null; lock_id: string | null }>(
        "SELECT * FROM kb_publications WHERE id = $1 FOR UPDATE", [input.publicationId])).rows[0];
      if (!row || row.state !== "building") throw new Error("Publication is no longer building");
      if (composeManifest(row.manifest, row).manifestHash !== input.manifestHash) {
        throw new Error("Publication manifest changed before activation");
      }
      const manifest = row.manifest as PublicationManifest;
      for (const entry of manifest.approvedRecords) {
        if (entry.kind === "provision") {
          await client.query(`INSERT INTO kb_publication_reviews (publication_id, review_id) VALUES ($1,$2)
            ON CONFLICT DO NOTHING`, [input.publicationId, entry.reviewDecisionId]);
        } else if (entry.kind === "relation") {
          await client.query(`INSERT INTO kb_publication_relations
            (publication_id, relation_id, relation_revision, revision_hash, review_id) VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT DO NOTHING`, [input.publicationId, entry.record.id, entry.record.revision, entry.revisionHash,
            entry.reviewDecisionId]);
        }
      }
      // One live publication per source: a new version or re-index supersedes the old one; nothing is deleted.
      await client.query(`UPDATE kb_publications SET state = 'superseded'
        WHERE source_id = $1 AND state = 'active' AND id <> $2`, [row.source_id, input.publicationId]);
      await client.query(`UPDATE kb_publications SET state = 'active', activated_at = now(), error_message = NULL
        WHERE id = $1`, [input.publicationId]);
      await client.query(`INSERT INTO kb_audit_events (event_type, entity_id, details)
        VALUES ('publication_activated',$1,$2)`, [input.publicationId,
        JSON.stringify({ lockId: row.lock_id, approvedScopeHash: input.approvedScopeHash })]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
}

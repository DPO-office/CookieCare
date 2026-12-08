import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { Pool } from "pg";
import { runMigrations } from "../storage/migrate.js";
import { buildReviewCandidates, persistReviewCandidates } from "../storage/review-candidates.js";
import { KbReviewQueries } from "../storage/review-queries.js";
import { KbReviewService } from "../storage/review-service.js";
import { KbBaselineLockService } from "../storage/baseline-lock.js";
import { KbRelationCorrectionService } from "../storage/relation-corrections.js";
import { persistedRelationKind } from "../storage/review-relations.js";
import { KbJobStore } from "../storage/job-store.js";
import { KbArtifactStore, type ArtifactObjectStore } from "../storage/artifact-store.js";
import { KbPublicationService, PostgresPublicationGateway } from "../storage/publication-store.js";
import { createPublishApprovedWorkflow } from "../workflows/publish-approved-workflow.js";
import { KbIngestionWorker } from "../worker.js";
import { DigitalOceanEmbeddingProvider, formatKbQuery, KB_EMBEDDING } from "../publication/do-embedding-adapter.js";
import type { SourceMap } from "../extraction/source-map.js";
import type { DraftRelationship, ReconstructionDraft } from "../extraction/reconstruct.js";
import type { SourceValidationReport } from "../extraction/validate-reconstruction.js";

const parts = ["Section 1 Scope", "This Act applies to processing.", "(a) Section 1 does not apply to research."];
const text = parts.join("\n");
const at = (index: number) => ({ start: text.indexOf(parts[index]!), end: text.indexOf(parts[index]!) + parts[index]!.length });

function relationship(value: Partial<DraftRelationship>): DraftRelationship {
  return { id: "r", occurrenceId: "o", sourceProvisionId: null, targetProvisionId: null, targetProvisionIds: [],
    exactMention: "", start: 0, end: 0, status: "proposed", relationType: "refers_to", detectedBy: ["model"],
    targetHint: null, externalTarget: null, rangeTarget: null, ...value };
}

function fixture(relationships: DraftRelationship[]) {
  const span = (index: number) => ({ ...at(index), itemRef: `#/texts/${index}`, page: 1, provenance: [],
    kind: "text" as const, blockType: "text" });
  const location = (index: number) => ({ itemRef: `#/texts/${index}`, physicalPage: 1, ...at(index), provenance: [],
    kind: "text" as const, blockType: "text", extractionWarnings: [] });
  const map = { schemaVersion: 1, text, textHash: "t".repeat(64), spans: [span(0), span(1), span(2)], pages: [],
    warnings: [], status: "mapped" } as SourceMap;
  const provision = (value: Partial<ReconstructionDraft["provisions"][number]>) => ({
    candidateSegmentId: "seg", childIds: [], structuralPath: [], inheritedParentIds: [], boundaryStatus: "complete",
    status: "candidate", label: null, sourceSpans: [], parentId: null, kind: "section", text: "", id: "",
    ownRanges: [], attachments: [], ...value }) as ReconstructionDraft["provisions"][number];
  const sectionText = text.slice(0, at(1).end);
  const draft = { schemaVersion: 1, sourceVersionId: "v1", textHash: map.textHash, relationships,
    provisions: [
      provision({ id: "d-s1", label: "Section 1", canonicalCitation: "Section 1", structuralPath: ["Section 1"],
        text: sectionText, start: 0, end: sectionText.length, sourceSpans: [location(0), location(1)] }),
      provision({ id: "d-a", parentId: "d-s1", kind: "subsection", label: "(a)", canonicalCitation: "Section 1(a)",
        structuralPath: ["Section 1", "(a)"], text: parts[2], ...at(2), sourceSpans: [location(2)] }),
    ] } as unknown as ReconstructionDraft;
  const validation: SourceValidationReport = { schemaVersion: 1, sourceVersionId: "v1", textHash: map.textHash,
    status: "candidate_ready", issues: [] };
  return { map, draft, validation };
}

const links = () => [
  relationship({ id: "r-plain", sourceProvisionId: "d-s1", targetProvisionIds: ["d-a"], exactMention: "This Act",
    start: text.indexOf("This Act"), end: text.indexOf("This Act") + 8, relationType: "explicit_reference" }),
  relationship({ id: "r-effect", occurrenceId: "o2", sourceProvisionId: "d-a", targetProvisionIds: ["d-s1"],
    exactMention: "Section 1", start: at(2).start + 4, end: at(2).start + 13, relationType: "exempts_from",
    semanticEffect: { limitedRule: "Section 1", limitedRuleIds: ["d-s1"], limitedFor: "research", direction: "agrees" } }),
  relationship({ id: "r-external", occurrenceId: "o3", sourceProvisionId: "d-a", exactMention: "research",
    start: text.indexOf("research"), end: text.indexOf("research") + 8, status: "external_unavailable",
    externalTarget: { instrumentHint: "Research Act", provisionHint: null, versionStatus: "unresolved", availability: "unavailable" } }),
];

async function database() {
  const db = new PGlite({ extensions: { vector } });
  await db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, name TEXT)");
  await db.exec("INSERT INTO users VALUES ('alice','ADMIN','APPROVED','Alice Admin')");
  const query = async (sql: string, params?: unknown[]) => {
    if (["-- Versioned KB schema", "CREATE TABLE kb_upload_intents", "-- Legal identity", "-- One durable queue",
      "-- Additive relation vocabulary", "-- Keep the persisted relation vocabulary", "-- Review candidate sets",
      "-- Baseline locks", "-- Provision kinds", "-- Review flags", "-- Persisted graph edges", "-- Search index metadata"]
      .some(prefix => sql.startsWith(prefix))) { await db.exec(sql); return { rows: [], rowCount: 0 }; }
    const result = await db.query(sql, params);
    return { ...result, rowCount: result.rows.length || result.affectedRows };
  };
  const client = { query, release() {} };
  await runMigrations(client);
  await db.exec(`
    INSERT INTO kb_sources (id,instrument_id,title,visibility,owner_user_id,authority_status)
    VALUES ('source','in-dpdpa-2023','DPDPA','private','alice','unverified');
    INSERT INTO kb_source_versions
      (id,source_id,upload_revision,object_key,checksum,original_file_name,mime_type,byte_size,uploaded_at,support_status)
    VALUES ('v1','source',1,'pdf',repeat('a',64),'law.pdf','application/pdf',1,now(),'pilot_supported');
    INSERT INTO kb_ingestion_jobs (id,job_type,source_version_id,status,input_hash,dedupe_key,created_at)
    VALUES ('prep-1','prepare_source','v1','completed',repeat('2',64),'prep:1',now());
  `);
  const pool = { connect: async () => client, query } as unknown as Pool;
  return { db, client, pool };
}

test("syntactic reference readings are stored as refers_to and keep their reading", () => {
  assert.deepEqual(persistedRelationKind("range_reference"), { kind: "refers_to", referenceType: "range_reference" });
  assert.deepEqual(persistedRelationKind("exempts_from"), { kind: "exempts_from", referenceType: null });
  assert.deepEqual(persistedRelationKind("external_defined_term_reference"),
    { kind: "external_reference", referenceType: "external_defined_term_reference" });
});

test("every extracted link becomes an edge row; a range is one edge per target; an unresolved one keeps no target", () => {
  const range = relationship({ id: "r-range", sourceProvisionId: "d-a", targetProvisionIds: ["d-s1", "d-a", "d-s1"],
    exactMention: "Section 1", start: at(2).start + 4, end: at(2).start + 13, relationType: "range_reference" });
  const { map, draft, validation } = fixture([...links(), range]);
  const candidates = buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "in-dpdpa-2023", map, draft, validation });
  const byDraft = (id: string) => candidates.relations.filter(relation => relation.draftRelationshipId === id);
  assert.equal(byDraft("r-range").length, 2, "duplicate targets collapse; each distinct target is its own edge");
  assert.equal(byDraft("r-plain")[0]?.kind, "refers_to");
  assert.equal(byDraft("r-plain")[0]?.referenceType, "explicit_reference");
  const external = byDraft("r-external")[0]!;
  assert.equal(external.targetProvisionId, null);
  assert.equal(external.status, "external_unavailable");
  assert.equal(external.externalTarget?.instrumentHint, "Research Act");
  const occurrence = candidates.occurrences.find(item => item.id === byDraft("r-effect")[0]?.occurrenceId)!;
  assert.equal(parts[2]!.slice(occurrence.startOffset, occurrence.endOffset), "Section 1",
    "occurrence offsets are within the article's own wording");
  const again = buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "in-dpdpa-2023", map, draft, validation });
  assert.deepEqual(again.relations.map(r => [r.id, r.contentHash]), candidates.relations.map(r => [r.id, r.contentHash]),
    "edge ids and hashes are content-addressed, so a replay keeps earlier link reviews");
});

test("links persist with the review set, legal-effect links gate the lock, clean links lock with their article", async () => {
  const { db, client, pool } = await database();
  try {
    const { map, draft, validation } = fixture(links());
    const candidates = buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "in-dpdpa-2023", map, draft, validation });
    const persist = () => persistReviewCandidates(client as never, { jobId: "prep-1", sourceVersionId: "v1",
      reconstructionArtifactId: "recon", validationArtifactId: "valid", candidates });
    await persist();
    await persist();
    const count = async (table: string) => Number((await db.query<{ count: string }>(`SELECT count(*) FROM ${table}`)).rows[0]?.count);
    assert.equal(await count("kb_legal_relation_revisions"), 3);
    assert.equal(await count("kb_reference_occurrences"), 3);
    assert.equal(await count("kb_review_set_relations"), 3);

    const queries = new KbReviewQueries(pool);
    const reviews = new KbReviewService(pool);
    const locks = new KbBaselineLockService(pool);
    const state = await queries.reviewSet("alice", "source", "v1");
    const reason = Object.fromEntries(state.relations.map(row => [row.draft_relationship_id, row.decision_reason]));
    assert.deepEqual(reason, { "r-plain": null, "r-effect": "legal_effect", "r-external": null });
    await reviews.submitProvisions("alice", { decision: "approve", reason: "Matches PDF",
      items: state.provisions.map(p => ({ targetId: p.id, revision: p.revision, revisionHash: p.content_hash })) });
    await assert.rejects(locks.lock("alice", "source", "v1"), /link needs a decision before locking \(1 left\)/,
      "an exemption is never accepted without a person looking at it");

    const effect = state.relations.find(row => row.draft_relationship_id === "r-effect")!;
    const corrections = new KbRelationCorrectionService(pool);
    await assert.rejects(corrections.revise("alice", effect.id, { revision: 1, revisionHash: "f".repeat(64),
      kind: "exception_to", reason: "x" }), /stale/);
    await assert.rejects(corrections.revise("alice", effect.id, { revision: 1, revisionHash: effect.content_hash,
      targetProvisionId: effect.source_provision_id, reason: "x" }), /own article/);
    const revised = await corrections.revise("alice", effect.id, { revision: 1, revisionHash: effect.content_hash,
      kind: "exception_to", reason: "The subsection carves out an exception" });
    assert.equal(revised.revision, 2);
    const corrected = (await queries.reviewSet("alice", "source", "v1")).relations
      .find(row => row.id === effect.id)!;
    assert.equal(corrected.kind, "exception_to");
    assert.equal(corrected.decision_reason, "corrected");
    await reviews.submitRelations("alice", { decision: "approve", reason: "Checked against the PDF",
      items: [{ targetId: effect.id, revision: 2, revisionHash: revised.contentHash }] });
    const external = state.relations.find(row => row.draft_relationship_id === "r-external")!;
    await reviews.submitRelations("alice", { decision: "reject", reason: "Not a citation",
      items: [{ targetId: external.id, revision: 1, revisionHash: external.content_hash }] });

    const lock = await locks.lock("alice", "source", "v1", { confirmOfficialText: true });
    assert.equal(lock.relationCount, 2, "the rejected link stays out of the baseline");
    const saved = (await db.query<{ relation_manifest: Array<{ relationId: string; revision: number; reviewId: string }> }>(
      "SELECT relation_manifest FROM kb_baseline_locks WHERE id = $1", [lock.id])).rows[0]!.relation_manifest;
    assert.deepEqual(saved.map(entry => entry.revision).sort(), [1, 2]);
    const plain = state.relations.find(row => row.draft_relationship_id === "r-plain")!;
    const auto = (await db.query<{ reason: string; reviewer_user_id: string }>(
      "SELECT reason, reviewer_user_id FROM kb_relation_reviews WHERE relation_id = $1", [plain.id])).rows;
    assert.deepEqual(auto, [{ reason: "Accepted with its approved article at lock (no flags)", reviewer_user_id: "alice" }],
      "the clean link's acceptance is recorded against the person who locked");
    assert.equal(saved.find(entry => entry.relationId === plain.id)?.reviewId !== undefined, true);
    assert.equal((await db.query<{ authority_status: string }>("SELECT authority_status FROM kb_sources")).rows[0]?.authority_status,
      "verified", "confirming the official text at lock verifies the source");
    await assert.rejects(corrections.revise("alice", effect.id, { revision: 2, revisionHash: revised.contentHash,
      kind: "refers_to", reason: "late" }), /locked/);
  } finally { await db.close(); }
});

test("a blocking flag on a link needs a decision even when its kind is plain", async () => {
  const { db, client, pool } = await database();
  try {
    const flagged = links().slice(0, 1).map(link => ({ ...link, reviewFlags: [{ code: "broken_reference",
      severity: "blocking" as const, message: "Target not found", relationshipId: link.id }] }));
    const { map, draft, validation } = fixture(flagged);
    await persistReviewCandidates(client as never, { jobId: "prep-1", sourceVersionId: "v1",
      reconstructionArtifactId: "recon", validationArtifactId: "valid",
      candidates: buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "in-dpdpa-2023", map, draft, validation }) });
    const [row] = (await new KbReviewQueries(pool).reviewSet("alice", "source", "v1")).relations;
    assert.equal(row?.decision_reason, "flagged");
    assert.equal(row?.has_blocking_flag, true);
    assert.deepEqual(row?.review_flags.map(flag => flag.code), ["broken_reference"]);
  } finally { await db.close(); }
});

class MemoryArtifacts implements ArtifactObjectStore {
  readonly values = new Map<string, { bytes: Uint8Array; contentType: string }>();
  async read(key: string) { return this.values.get(key) ?? null; }
  async putImmutable(key: string, bytes: Uint8Array) {
    if (this.values.has(key)) throw new Error("Duplicate artifact");
    this.values.set(key, { bytes, contentType: "application/json" });
  }
}

test("locking queues publication; the job indexes passages with filters, keywords, vectors and context packs", async () => {
  const { db, client, pool } = await database();
  try {
    const { map, draft, validation } = fixture(links());
    await persistReviewCandidates(client as never, { jobId: "prep-1", sourceVersionId: "v1",
      reconstructionArtifactId: "recon", validationArtifactId: "valid",
      candidates: buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "in-dpdpa-2023", map, draft, validation }) });
    const queries = new KbReviewQueries(pool);
    const reviews = new KbReviewService(pool);
    const state = await queries.reviewSet("alice", "source", "v1");
    await reviews.submitProvisions("alice", { decision: "approve", reason: "Matches PDF",
      items: state.provisions.map(p => ({ targetId: p.id, revision: p.revision, revisionHash: p.content_hash })) });
    const effect = state.relations.find(row => row.draft_relationship_id === "r-effect")!;
    await reviews.submitRelations("alice", { decision: "approve", reason: "Checked",
      items: [{ targetId: effect.id, revision: 1, revisionHash: effect.content_hash }] });

    const jobs = new KbJobStore(pool);
    const vectors = async (_model: string, texts: string[], dimensions: number) =>
      texts.map((_, i) => Array.from({ length: dimensions }, (_, d) => (d === i % dimensions ? 3 : 1)));
    const embedding = new DigitalOceanEmbeddingProvider(vectors);
    const publications = new KbPublicationService(pool, jobs, embedding);
    await new KbBaselineLockService(pool).lock("alice", "source", "v1");
    await assert.rejects(publications.request("alice", "source", "v1"), /official published text/,
      "nothing is indexed until someone confirms the PDF is the official text");
    const requested = await publications.request("alice", "source", "v1", { confirmOfficialText: true });
    assert.equal(requested.state, "building");

    const artifacts = new KbArtifactStore(pool, new MemoryArtifacts(), jobs);
    const workflow = createPublishApprovedWorkflow(() => ({ pool, jobs, artifacts, embedding,
      gateway: new PostgresPublicationGateway(pool) }));
    assert.equal(await new KbIngestionWorker(jobs, { publish_approved: workflow }).runOnce(), true);
    const job = (await db.query<{ status: string; error_message: string | null }>(
      "SELECT status, error_message FROM kb_ingestion_jobs WHERE id = $1", [requested.jobId])).rows[0];
    assert.deepEqual(job, { status: "completed", error_message: null });
    const status = await publications.status("v1");
    assert.equal(status?.state, "active");
    assert.equal(status?.entryCount, 2, "the section's lead-in and its subsection are both passages");

    const rows = (await db.query<{ citation_label: string; citation_aliases: string[]; provision_kind: string;
      is_operative: boolean; instrument_id: string; visibility: string; search_text: string;
      dependency_reasons: Array<{ reason: string }>; external_dependencies: Array<{ instrumentHint: string }>;
      query_task: string }>(`SELECT citation_label, citation_aliases, provision_kind, is_operative, instrument_id,
      visibility, search_text, dependency_reasons, external_dependencies, query_task
      FROM kb_search_entries ORDER BY citation_label`)).rows;
    const [section, subsection] = rows;
    assert.equal(subsection?.citation_label, "Section 1(a)");
    for (const alias of ["section1(a)", "sec1(a)", "s.1(a)", "§1(a)", "1(a)"]) {
      assert.ok(subsection?.citation_aliases.includes(alias), `alias ${alias}`);
    }
    assert.match(subsection!.search_text, /^DPDPA › Section 1 › \(a\)\n\[Context: Section 1 Scope/u,
      "a clause is searched with where it sits and the rule it hangs under");
    assert.deepEqual(subsection?.dependency_reasons.map(item => item.reason), ["parent"]);
    assert.deepEqual(subsection?.external_dependencies.map(item => item.instrumentHint), ["Research Act"],
      "an external citation is kept as a caveat");
    assert.deepEqual(section?.dependency_reasons.map(item => item.reason), ["exception"],
      "the carve-out aimed at Section 1 travels with it, listed once though it is also cited");
    assert.equal(section?.instrument_id, "in-dpdpa-2023");
    assert.equal(subsection?.query_task, KB_EMBEDDING.queryTask, "the row records how questions must be embedded");
    const norm = (await db.query<{ norm: number }>("SELECT vector_norm(embedding) AS norm FROM kb_search_entries LIMIT 1")).rows[0]?.norm;
    assert.ok(Math.abs(Number(norm) - 1) < 1e-6, "stored vectors are normalised");

    const keyword = await db.query<{ citation_label: string }>(`SELECT e.citation_label FROM kb_search_entries e
      JOIN kb_publications p ON p.id = e.publication_id AND p.state = 'active'
      WHERE e.instrument_id = 'in-dpdpa-2023' AND e.is_operative AND e.search_tsv @@ plainto_tsquery('english', 'research')`);
    assert.deepEqual(keyword.rows.map(row => row.citation_label), ["Section 1(a)"]);
    const alias = await db.query<{ citation_label: string }>(
      "SELECT citation_label FROM kb_search_entries WHERE citation_aliases @> ARRAY['s.1(a)']");
    assert.deepEqual(alias.rows.map(row => row.citation_label), ["Section 1(a)"]);
    assert.equal(Number((await db.query<{ count: string }>("SELECT count(*) FROM kb_publication_relations")).rows[0]?.count), 3);

    const again = await publications.request("alice", "source", "v1");
    assert.deepEqual([again.publicationId, again.jobId], [requested.publicationId, requested.jobId],
      "asking again for an active publication does not index twice");
  } finally { await db.close(); }
});

test("the embedding adapter normalises vectors, wraps only queries, and refuses gaps or wrong shapes", async () => {
  const seen: string[][] = [];
  const ok = new DigitalOceanEmbeddingProvider(async (_model, texts, dimensions) => {
    seen.push(texts);
    return texts.map(() => Array.from({ length: dimensions }, () => 2));
  });
  const [document] = await ok.embed(["Section 8(6) text"], KB_EMBEDDING.documentTask);
  assert.ok(Math.abs(Math.hypot(...document!) - 1) < 1e-9);
  await ok.embed(["when must a breach be reported?"], KB_EMBEDDING.queryTask);
  assert.deepEqual(seen, [["Section 8(6) text"], [formatKbQuery("when must a breach be reported?")]]);
  assert.match(seen[1]![0]!, /^Instruct: .+\nQuery: when must/u);
  const gap = new DigitalOceanEmbeddingProvider(async (_m, texts, d) => texts.map((_, i) => i === 1 ? null as never : new Array(d).fill(0.1)));
  await assert.rejects(gap.embed(["a", "b"], KB_EMBEDDING.documentTask), /item 2 of 2/);
  const short = new DigitalOceanEmbeddingProvider(async (_model, texts) => texts.map(() => [0.1]));
  await assert.rejects(short.embed(["a"], KB_EMBEDDING.documentTask), /wrong shape/);
  await assert.rejects(short.embed(["a"], "RETRIEVAL_DOCUMENT"), /Unsupported embedding task/);
});

test("reviewers can add missing links and fix unresolved links with one-click approval into the locked baseline", async () => {
  const { db, client, pool } = await database();
  try {
    const unresolved = relationship({ id: "r-missing", sourceProvisionId: "d-a", targetProvisionIds: [],
      exactMention: "Article 55", start: at(2).start, end: at(2).start + 10, status: "unresolved",
      relationType: "explicit_reference",
      reviewFlags: [{ code: "unresolved_reference", severity: "blocking", message: "Reference target not found",
        relationshipId: "r-missing" }] });
    const { map, draft, validation } = fixture([unresolved]);
    await persistReviewCandidates(client as never, { jobId: "prep-1", sourceVersionId: "v1",
      reconstructionArtifactId: "recon", validationArtifactId: "valid",
      candidates: buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "in-dpdpa-2023", map, draft, validation }) });

    const queries = new KbReviewQueries(pool);
    const reviews = new KbReviewService(pool);
    const corrections = new KbRelationCorrectionService(pool);
    const locks = new KbBaselineLockService(pool);

    const before = await queries.reviewSet("alice", "source", "v1");
    const s1 = before.provisions.find(p => p.draft_provision_id === "d-s1")!;
    const subA = before.provisions.find(p => p.draft_provision_id === "d-a")!;
    const missing = before.relations[0]!;
    assert.equal(missing.target_provision_id, null);
    assert.equal(missing.decision_reason, "flagged");

    // Fixing the unresolved link with approve: true updates mention, target, condition, clears stale status, and approves atomically.
    const fixed = await corrections.revise("alice", missing.id, {
      revision: missing.revision, revisionHash: missing.content_hash,
      targetProvisionId: s1.id, kind: "exception_to", exactMention: "Section 1 (resolved)",
      conditionText: "for research only", approve: true, reason: "Resolved target to Section 1",
    });
    assert.equal(fixed.revision, 2);

    // Manually add a missing internal link and an external link; self-links are rejected.
    await assert.rejects(corrections.create("alice", "source", "v1", {
      sourceProvisionId: s1.id, targetProvisionId: s1.id, kind: "refers_to",
      exactMention: "self", reason: "invalid",
    }), /own article/);

    const createdInternal = await corrections.create("alice", "source", "v1", {
      sourceProvisionId: s1.id, targetProvisionIds: [subA.id], kind: "depends_on",
      exactMention: "subsection (a)", reason: "Missed by extraction",
    });
    assert.equal(createdInternal.revision, 1);
    assert.equal(createdInternal.created.length, 1);

    // Adding a second target to an existing link group attaches under the same draft_relationship_id.
    const extraTarget = await corrections.create("alice", "source", "v1", {
      sourceProvisionId: subA.id, targetProvisionIds: [s1.id], draftRelationshipId: "r-missing",
      kind: "exception_to", exactMention: "Section 1 (resolved)", reason: "Added second target to group",
    });
    assert.equal(extraTarget.created.length, 1);

    const createdExternal = await corrections.create("alice", "source", "v1", {
      sourceProvisionId: subA.id, targetProvisionId: null, kind: "external_reference",
      exactMention: "Article 55 GDPR", externalTarget: { instrumentHint: "GDPR", provisionHint: "Article 55" },
      reason: "External cross-reference",
    });
    assert.equal(createdExternal.revision, 1);

    const after = await queries.reviewSet("alice", "source", "v1");
    assert.equal(after.relations.length, 4);
    assert.equal(after.relations.filter(r => r.draft_relationship_id === "r-missing").length, 2);
    const fixedRow = after.relations.find(r => r.id === missing.id)!;
    assert.equal(fixedRow.target_provision_id, s1.id);
    assert.equal(fixedRow.exact_mention, "Section 1 (resolved)");
    assert.equal(fixedRow.condition_text, "for research only");
    assert.equal(fixedRow.status, "proposed");
    assert.equal(fixedRow.decision_reason, "corrected");
    assert.equal(fixedRow.latest_review?.decision, "approve");

    const manualInternal = after.relations.find(r => r.id === createdInternal.id)!;
    assert.equal(manualInternal.target_provision_id, subA.id);
    assert.deepEqual(manualInternal.detected_by, ["reviewer"]);
    assert.equal(manualInternal.latest_review?.decision, "approve");

    const manualExternal = after.relations.find(r => r.id === createdExternal.id)!;
    assert.equal(manualExternal.target_provision_id, null);
    assert.equal(manualExternal.status, "external_unavailable");
    assert.equal((manualExternal.external_target as { instrumentHint: string }).instrumentHint, "GDPR");

    // Approve provisions and lock: all 4 approved edges lock cleanly, and no new links can be created after lock.
    await reviews.submitProvisions("alice", { decision: "approve", reason: "Matches PDF",
      items: after.provisions.map(p => ({ targetId: p.id, revision: p.revision, revisionHash: p.content_hash })) });
    const lock = await locks.lock("alice", "source", "v1");
    assert.equal(lock.relationCount, 4);
    await assert.rejects(corrections.create("alice", "source", "v1", {
      sourceProvisionId: s1.id, targetProvisionId: subA.id, kind: "refers_to",
      exactMention: "late", reason: "too late",
    }), /locked/);
  } finally { await db.close(); }
});

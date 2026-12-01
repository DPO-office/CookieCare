import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import type { Pool } from "pg";
import { runMigrations } from "../storage/migrate.js";
import { buildReviewCandidates, persistReviewCandidates } from "../storage/review-candidates.js";
import { KbReviewQueries } from "../storage/review-queries.js";
import { KbReviewService } from "../storage/review-service.js";
import { KbProvisionCorrectionService } from "../storage/provision-corrections.js";
import { deriveIngestionProgress, type ProgressJob } from "../storage/ingestion-progress.js";
import { KbBaselineLockService } from "../storage/baseline-lock.js";
import type { SourceMap } from "../extraction/source-map.js";
import type { ReconstructionDraft } from "../extraction/reconstruct.js";
import type { SourceValidationReport } from "../extraction/validate-reconstruction.js";

const parts = ["Article 1 Scope", "This Regulation applies.", "(a) to processing."];
const text = parts.join("\n");
const offsets = parts.map(part => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length }));

function fixture(): { map: SourceMap; draft: ReconstructionDraft; validation: SourceValidationReport } {
  const span = (index: number, page: number | null) => ({ ...offsets[index]!, itemRef: `#/texts/${index}`,
    page, provenance: [], kind: "text" as const, blockType: "text" });
  const location = (index: number, page: number) => ({ itemRef: `#/texts/${index}`, physicalPage: page,
    ...offsets[index]!, provenance: [], kind: "text" as const, blockType: "text", extractionWarnings: [] });
  const map = { schemaVersion: 1, text, textHash: "t".repeat(64),
    spans: [span(0, 1), span(1, 1), span(2, 2)], pages: [], warnings: [], status: "mapped" } as SourceMap;
  const provision = (value: Partial<ReconstructionDraft["provisions"][number]>) => ({
    candidateSegmentId: "seg", childIds: [], structuralPath: [], inheritedParentIds: [],
    boundaryStatus: "complete", status: "candidate", label: null, sourceSpans: [], start: 0, end: 0,
    parentId: null, kind: "article", text: "", id: "", ...value }) as ReconstructionDraft["provisions"][number];
  const draft = { schemaVersion: 1, sourceVersionId: "v1", textHash: map.textHash, relationships: [],
    provisions: [
      provision({ id: "d-point", parentId: "d-empty", kind: "weird_kind", text: parts[2],
        ...offsets[2], sourceSpans: [location(2, 2)] }),
      provision({ id: "d-art1", kind: "article", label: "Article 1", canonicalCitation: "Article 1",
        structuralPath: ["Article 1"], text: text.slice(0, offsets[1]!.end), start: 0, end: offsets[1]!.end,
        sourceSpans: [location(0, 1), location(1, 1)] }),
      provision({ id: "d-empty", parentId: "d-art1", kind: "paragraph", text: "  " }),
    ] } as unknown as ReconstructionDraft;
  const validation: SourceValidationReport = { schemaVersion: 1, sourceVersionId: "v1", textHash: map.textHash,
    status: "needs_review", issues: [{ code: "duplicate_citation", detail: "Article 1: d-art1, other", provisionId: "d-art1" }] };
  return { map, draft, validation };
}

test("review candidates keep wording, order parents first and flag validated issues", () => {
  const { map, draft, validation } = fixture();
  const result = buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "eu-2016-679", map, draft, validation });
  assert.equal(result.blocks.length, 3);
  assert.deepEqual(result.skippedDraftIds, ["d-empty"]);
  const [article, point] = result.provisions;
  assert.equal(article?.draftProvisionId, "d-art1");
  assert.equal(point?.draftProvisionId, "d-point");
  assert.equal(point?.parentId, article?.id, "children of a skipped provision attach to its kept ancestor");
  assert.equal(point?.kind, "unknown");
  assert.equal(point?.text, parts[2]);
  assert.equal(article?.reconstructionStatus, "needs_review");
  assert.deepEqual(article?.reviewFlags.map(flag => [flag.code, flag.severity]), [["duplicate_citation", "blocking"]],
    "a validation finding about one provision is shown on it, with its reason");
  assert.equal(point?.reconstructionStatus, "complete");
  assert.deepEqual(article?.citation, { instrumentId: "eu-2016-679", sourceVersionId: "v1",
    path: ["Article 1"], label: "Article 1" });
  assert.deepEqual(point?.fragments, [{ blockId: result.blocks[2]!.id, startOffset: 0, endOffset: parts[2]!.length }]);
  const again = buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "eu-2016-679", map, draft, validation });
  assert.deepEqual(again.provisions.map(p => p.id), result.provisions.map(p => p.id), "ids are content-addressed");
});

async function database() {
  const db = new PGlite({ extensions: { vector } });
  await db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, status TEXT, name TEXT)");
  await db.exec("INSERT INTO users VALUES ('alice','ADMIN','APPROVED','Alice Admin'),('bob','USER','APPROVED','Bob')");
  const query = async (sql: string, params?: unknown[]) => {
    if (["-- Versioned KB schema", "CREATE TABLE kb_upload_intents", "-- Legal identity", "-- One durable queue",
      "-- Additive relation vocabulary", "-- Keep the persisted relation vocabulary", "-- Review candidate sets", "-- Baseline locks", "-- Provision kinds", "-- Review flags", "-- Persisted graph edges", "-- Search index metadata"]
      .some(prefix => sql.startsWith(prefix))) { await db.exec(sql); return { rows: [], rowCount: 0 }; }
    const result = await db.query(sql, params);
    return { ...result, rowCount: result.rows.length || result.affectedRows };
  };
  const client = { query, release() {} };
  await runMigrations(client);
  await db.exec(`
    INSERT INTO kb_sources (id,instrument_id,title,visibility,owner_user_id,authority_status)
    VALUES ('source','eu-2016-679','GDPR','private','alice','verified');
    INSERT INTO kb_source_versions
      (id,source_id,upload_revision,object_key,checksum,original_file_name,mime_type,byte_size,uploaded_at,support_status)
    VALUES ('v1','source',1,'pdf',repeat('a',64),'law.pdf','application/pdf',1,now(),'pilot_supported');
    INSERT INTO kb_ingestion_jobs (id,job_type,source_version_id,status,input_hash,dedupe_key,created_at)
    VALUES ('intake-1','intake','v1','completed',repeat('1',64),'intake:1',now() - interval '2 minutes'),
           ('prep-1','prepare_source','v1','completed',repeat('2',64),'prep:1',now() - interval '1 minute');
  `);
  const pool = { connect: async () => client, query } as unknown as Pool;
  return { db, client, pool };
}

test("persisted review sets expose latest revisions, pages and review counts", async () => {
  const { db, client, pool } = await database();
  try {
    const { map, draft, validation } = fixture();
    for (const provision of draft.provisions) {
      provision.ownRanges = provision.sourceSpans.map((span, i) => ({ sourceId: `src:${i}`, start: span.start, end: span.end }));
      provision.attachments = [];
    }
    const candidates = buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "eu-2016-679", map, draft, validation });
    const persist = () => persistReviewCandidates(client as never, { jobId: "prep-1", sourceVersionId: "v1",
      reconstructionArtifactId: "recon", validationArtifactId: "valid", candidates });
    const first = await persist();
    const second = await persist();
    assert.equal(second.reviewSetId, first.reviewSetId);
    assert.equal(Number((await db.query<{ count: string }>("SELECT count(*) FROM kb_provisions")).rows[0]?.count), 2);
    assert.equal(Number((await db.query<{ count: string }>("SELECT count(*) FROM kb_provision_fragments")).rows[0]?.count), 3);

    const queries = new KbReviewQueries(pool);
    await assert.rejects(queries.reviewSet("bob", "source", "v1"), /denied/);
    const state = await queries.reviewSet("alice", "source", "v1");
    assert.equal(state.reviewSet?.id, first.reviewSetId);
    assert.equal(state.reviewSet?.skippedCount, 1);
    assert.deepEqual(state.provisions.map(p => p.pages), [[1], [2]]);
    assert.deepEqual(state.counts, { total: 2, approved: 0, rejected: 0, changesRequested: 0,
      unreviewed: 2, needsReview: 1, edited: 0 });

    const point = state.provisions[1]!;
    await new KbReviewService(pool).submit("alice", { targetKind: "provision", targetId: point.id,
      revision: point.revision, revisionHash: point.content_hash, decision: "approve", reason: "Matches PDF" });
    const article = state.provisions[0]!;
    await new KbProvisionCorrectionService(pool).correctKind("alice", { provisionId: article.id,
      basedOnRevision: 1, expectedHash: article.content_hash, kind: "chapter", reason: "Heading is a chapter" });
    const updated = await queries.reviewSet("alice", "source", "v1");
    assert.equal(updated.provisions[0]?.revision, 2);
    assert.equal(updated.provisions[0]?.original_kind, "article");
    assert.equal(updated.provisions[1]?.latest_review?.decision, "approve");
    assert.equal(updated.counts.approved, 1);
    assert.equal(updated.counts.edited, 1);

    const listed = await queries.listSources("alice");
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.phase, "review");
    assert.equal(listed[0]?.reviewCounts?.approved, 1);
    assert.deepEqual(await queries.listSources("bob"), [], "private sources stay hidden from other users");
  } finally { await db.close(); }
});

test("a later run over the same text shows its own flags, not the first run's", async () => {
  const { db, client, pool } = await database();
  try {
    const { map, draft } = fixture();
    for (const provision of draft.provisions) {
      provision.ownRanges = provision.sourceSpans.map((span, i) => ({ sourceId: `src:${i}`, start: span.start, end: span.end }));
      provision.attachments = [];
    }
    const clean = { ...fixture().validation, status: "candidate_ready" as const, issues: [] };
    const persist = (jobId: string, validation: SourceValidationReport) => persistReviewCandidates(client as never, {
      jobId, sourceVersionId: "v1", reconstructionArtifactId: `recon-${jobId}`, validationArtifactId: `valid-${jobId}`,
      candidates: buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "eu-2016-679", map, draft, validation }) });
    await persist("prep-1", clean);
    await db.exec(`INSERT INTO kb_ingestion_jobs (id,job_type,source_version_id,status,input_hash,dedupe_key,created_at)
      VALUES ('prep-2','prepare_source','v1','completed',repeat('3',64),'prep:2',now())`);
    await persist("prep-2", fixture().validation);
    assert.equal(Number((await db.query<{ count: string }>("SELECT count(*) FROM kb_provisions")).rows[0]?.count), 2,
      "the same text maps to the same provision rows");

    const later = (await new KbReviewQueries(pool).reviewSet("alice", "source", "v1")).provisions[0]!;
    assert.deepEqual(later.review_flags.map(flag => flag.code), ["duplicate_citation"]);
    assert.equal(later.reconstruction_status, "needs_review", "the later run's blocking flag is not lost");
    const first = (await db.query<{ review_flags: unknown[]; reconstruction_status: string }>(`SELECT m.review_flags,
      m.reconstruction_status FROM kb_review_set_members m JOIN kb_review_sets s ON s.id = m.review_set_id
      WHERE s.job_id = 'prep-1' AND m.provision_id = $1`, [later.id])).rows[0];
    assert.deepEqual(first, { review_flags: [], reconstruction_status: "complete" }, "the earlier set keeps what it found");
  } finally { await db.close(); }
});

test("an approval reopens when a later run finds a new blocking problem, and stands when the problem was seen", async () => {
  const { db, client, pool } = await database();
  try {
    const { map, draft, validation: flagged } = fixture();
    for (const provision of draft.provisions) {
      provision.ownRanges = provision.sourceSpans.map((span, i) => ({ sourceId: `src:${i}`, start: span.start, end: span.end }));
      provision.attachments = [];
    }
    const clean = { ...flagged, status: "candidate_ready" as const, issues: [] };
    const tick = () => new Promise(resolve => setTimeout(resolve, 5));
    const run = async (jobId: string, validation: SourceValidationReport) => {
      await tick();
      await db.query(`INSERT INTO kb_ingestion_jobs (id,job_type,source_version_id,status,input_hash,dedupe_key,created_at)
        VALUES ($1,'prepare_source','v1','completed',repeat('9',64),$1,now()) ON CONFLICT DO NOTHING`, [jobId]);
      await persistReviewCandidates(client as never, { jobId, sourceVersionId: "v1", reconstructionArtifactId: `r-${jobId}`,
        validationArtifactId: `v-${jobId}`, candidates: buildReviewCandidates({ sourceVersionId: "v1",
          instrumentId: "eu-2016-679", map, draft, validation }) });
      await tick();
      return (await new KbReviewQueries(pool).reviewSet("alice", "source", "v1")).provisions[0]!;
    };
    const approve = (article: { id: string; revision: number; content_hash: string }) => new KbReviewService(pool).submit("alice",
      { targetKind: "provision", targetId: article.id, revision: article.revision, revisionHash: article.content_hash,
        decision: "approve", reason: "Matches PDF" });

    await approve(await run("prep-1", clean));
    const reopened = await run("prep-2", flagged);
    assert.equal(reopened.latest_review, null, "the approval predates the duplicate_citation problem");
    assert.equal(reopened.reopened, true);

    await approve(reopened);
    const rerun = await run("prep-3", flagged);
    assert.equal(rerun.latest_review?.decision, "approve", "the reviewer already saw this problem");
    assert.equal(rerun.reopened, false);
  } finally { await db.close(); }
});

test("text corrections, bulk approval and baseline locks", async () => {
  const { db, client, pool } = await database();
  try {
    const { map, draft, validation } = fixture();
    for (const provision of draft.provisions) {
      provision.ownRanges = provision.sourceSpans.map((span, i) => ({ sourceId: `src:${i}`, start: span.start, end: span.end }));
      provision.attachments = [];
    }
    const candidates = buildReviewCandidates({ sourceVersionId: "v1", instrumentId: "eu-2016-679", map, draft, validation });
    await persistReviewCandidates(client as never, { jobId: "prep-1", sourceVersionId: "v1",
      reconstructionArtifactId: "recon", validationArtifactId: "valid", candidates });
    const queries = new KbReviewQueries(pool);
    const corrections = new KbProvisionCorrectionService(pool);
    const reviews = new KbReviewService(pool);
    const locks = new KbBaselineLockService(pool);
    const [article, point] = (await queries.reviewSet("alice", "source", "v1")).provisions;

    await assert.rejects(corrections.revise("alice", { provisionId: point!.id, basedOnRevision: 1,
      expectedHash: "f".repeat(64), changes: { text: "x" }, reason: "typo" }), /stale/);
    await assert.rejects(corrections.revise("alice", { provisionId: point!.id, basedOnRevision: 1,
      expectedHash: point!.content_hash, changes: { kind: "chapeau" }, reason: "x" }), /Unsupported provision kind/);
    const revised = await corrections.revise("alice", { provisionId: point!.id, basedOnRevision: 1,
      expectedHash: point!.content_hash, changes: { text: "(a) to the processing.", originalLabel: "(a)" },
      reason: "Docling dropped a word" });
    assert.equal(revised.revision, 2);
    const assembly = (await db.query<{ source_assembly: any }>("SELECT source_assembly FROM kb_provisions WHERE id=$1 AND revision=2", [point!.id])).rows[0]!.source_assembly;
    assert.equal(assembly.requiresRealignment, true);
    assert.equal(assembly.textPieces, null);
    assert.ok(assembly.ownRanges.length > 0);
    const saved = (await db.query<{ text: string; original_label: string; normalization: Array<{ type: string }> }>(
      "SELECT text, original_label, normalization FROM kb_provisions WHERE id = $1 AND revision = 2", [point!.id])).rows[0];
    assert.equal(saved?.text, "(a) to the processing.");
    assert.equal(saved?.original_label, "(a)");
    assert.equal(saved?.normalization.at(-1)?.type, "human_edit");
    assert.equal(Number((await db.query<{ count: string }>(
      "SELECT count(*) FROM kb_provision_fragments WHERE provision_id = $1 AND provision_revision = 2",
      [point!.id])).rows[0]?.count), 1, "a text edit keeps the source pointers");

    await reviews.submitProvisions("alice", { decision: "approve", reason: "Checked", items: [
      { targetId: article!.id, revision: 1, revisionHash: article!.content_hash }] });
    await assert.rejects(locks.lock("alice", "source", "v1"), /1 not approved/);
    await assert.rejects(reviews.submitProvisions("alice", { decision: "approve", reason: "Checked", items: [
      { targetId: point!.id, revision: 1, revisionHash: point!.content_hash }] }), /stale/,
    "an edited provision must be approved at its new revision");
    await reviews.submitProvisions("alice", { decision: "approve", reason: "Checked", items: [
      { targetId: point!.id, revision: 2, revisionHash: revised.contentHash }] });
    await assert.rejects(locks.lock("bob", "source", "v1"), /denied/);
    const lock = await locks.lock("alice", "source", "v1", { note: "Pilot baseline" });
    assert.equal(lock.provisionCount, 2);
    const manifest = (await db.query<{ manifest: Array<{ provisionId: string; revision: number }> }>(
      "SELECT manifest FROM kb_baseline_locks WHERE id = $1", [lock.id])).rows[0]?.manifest;
    assert.deepEqual(manifest?.map(entry => entry.revision), [1, 2]);
    await assert.rejects(locks.lock("alice", "source", "v1"), /locked/);
    await assert.rejects(reviews.submit("alice", { targetKind: "provision", targetId: point!.id, revision: 2,
      revisionHash: revised.contentHash, decision: "reject", reason: "late" }), /locked/);
    await assert.rejects(corrections.revise("alice", { provisionId: point!.id, basedOnRevision: 2,
      expectedHash: revised.contentHash, changes: { text: "changed" }, reason: "late" }), /locked/);
    const state = await queries.reviewSet("alice", "source", "v1");
    assert.equal(state.lock?.manifestHash, lock.manifestHash);
    assert.equal(state.lock?.lockedBy, "Alice Admin");
    assert.equal((await queries.listSources("alice"))[0]?.phase, "locked");
  } finally { await db.close(); }
});

const job = (id: string, status: string, extra: Partial<ProgressJob> = {}): ProgressJob => ({
  id, status, attempts: 1, maxAttempts: 3, errorMessage: null, waitingReason: null, ...extra });

test("progress marks the first unfinished stage as running and counts structure sections", () => {
  const progress = deriveIngestionProgress({ supportStatus: "pilot_supported",
    intake: job("i", "completed"), preparation: job("p", "running"), sectionTotal: 4, hasReviewSet: false,
    steps: [
      { jobId: "p", stage: "extract_docling", status: "completed", errorMessage: null },
      { jobId: "p", stage: "source_map", status: "completed", errorMessage: null },
      { jobId: "p", stage: "record_extraction", status: "completed", errorMessage: null },
      { jobId: "p", stage: "structure_outline", status: "completed", errorMessage: null },
      { jobId: "p", stage: "structure_plan", status: "completed", errorMessage: null },
      { jobId: "p", stage: "structure_section_001", status: "completed", errorMessage: null },
      { jobId: "p", stage: "structure_section_002", status: "failed", errorMessage: "timeout" },
    ] });
  assert.equal(progress.phase, "processing");
  assert.deepEqual(progress.stages.map(stage => stage.status), ["done", "done", "done", "done", "running",
    "pending", "pending", "pending", "pending", "pending"]);
  assert.deepEqual(progress.sections, { done: 1, total: 4 });
  assert.equal(progress.percent, 43);
});

test("progress reports failures, replays and unsupported documents", () => {
  const failed = deriveIngestionProgress({ supportStatus: "pilot_supported", intake: job("i", "completed"),
    preparation: job("p", "failed", { errorMessage: "Docling timed out" }), sectionTotal: null, hasReviewSet: false,
    steps: [{ jobId: "p", stage: "extract_docling", status: "failed", errorMessage: "Docling unreachable" }] });
  assert.equal(failed.phase, "failed");
  assert.equal(failed.stages[2]?.status, "failed");
  assert.equal(failed.stages[2]?.errorMessage, "Docling unreachable");

  const replay = deriveIngestionProgress({ supportStatus: "pilot_supported", intake: job("i", "completed"),
    preparation: job("p", "running"), sectionTotal: null, hasReviewSet: false,
    steps: [{ jobId: "p", stage: "structure_candidate", status: "completed", errorMessage: null }] });
  assert.deepEqual(replay.stages.slice(0, 6).map(stage => stage.status),
    ["done", "done", "done", "done", "done", "running"], "replays skip extraction without step rows");

  const unsupported = deriveIngestionProgress({ supportStatus: "unreadable", intake: job("i", "completed"),
    preparation: null, sectionTotal: null, hasReviewSet: false, steps: [] });
  assert.equal(unsupported.phase, "unsupported");
  assert.match(unsupported.message ?? "", /readable text layer/);
});

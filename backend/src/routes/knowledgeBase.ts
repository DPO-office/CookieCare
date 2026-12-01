import { createHash } from "node:crypto";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import { z, ZodError } from "zod";
import { pool } from "../config/database.js";
import { authenticateToken, isAdmin } from "../middleware/auth.js";
import { KbAccessDeniedError } from "../mastra/knowledge-base/ingestion/storage/source-store.js";
import { KbJobStore } from "../mastra/knowledge-base/ingestion/storage/job-store.js";
import { KbArtifactStore, S3ArtifactObjectStore, type ArtifactReference } from "../mastra/knowledge-base/ingestion/storage/artifact-store.js";
import { S3ObjectStore } from "../mastra/knowledge-base/ingestion/storage/object-store.js";
import { KbUploadService } from "../mastra/knowledge-base/ingestion/storage/upload-service.js";
import { KbReviewService } from "../mastra/knowledge-base/ingestion/storage/review-service.js";
import { KbProvisionCorrectionService } from "../mastra/knowledge-base/ingestion/storage/provision-corrections.js";
import { KbSourceStore } from "../mastra/knowledge-base/ingestion/storage/source-store.js";
import { KbReviewQueries, type PlannedSection } from "../mastra/knowledge-base/ingestion/storage/review-queries.js";
import { KbBaselineLockService, KbLinksPendingError, KbVersionLockedError } from "../mastra/knowledge-base/ingestion/storage/baseline-lock.js";
import { KbRelationCorrectionService } from "../mastra/knowledge-base/ingestion/storage/relation-corrections.js";
import { KbPublicationBlockedError, KbPublicationService } from "../mastra/knowledge-base/ingestion/storage/publication-store.js";
import { KB_EMBEDDING } from "../mastra/knowledge-base/ingestion/publication/do-embedding-adapter.js";
import { docxToPdf } from "../utils/docxToPdf.js";
import { DOCLING_CONFIG, DOCLING_VERSION } from "../mastra/knowledge-base/ingestion/extraction/docling-pdf.js";
import { resolveStructureProviderConfig } from "../mastra/knowledge-base/ingestion/extraction/structure-provider.js";
import { hashRevision } from "../mastra/knowledge-base/ingestion/schemas/common.js";

const router = Router();
router.use((_req, res, next) => {
  if (process.env.KB_INGESTION_ENABLED?.trim().toLowerCase() !== "true") {
    res.status(503).json({ error: "Knowledge Base ingestion is not enabled" });
    return;
  }
  next();
});
let uploads: KbUploadService | undefined;
const jobs = new KbJobStore(pool);
const reviews = new KbReviewService(pool);
const corrections = new KbProvisionCorrectionService(pool);
const relationCorrections = new KbRelationCorrectionService(pool);
const sources = new KbSourceStore(pool);
const reviewQueries = new KbReviewQueries(pool);
const locks = new KbBaselineLockService(pool);
const publications = new KbPublicationService(pool, jobs, KB_EMBEDDING);
const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const fileUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
let artifacts: KbArtifactStore | undefined;
/** Structure plans are immutable artifacts, so their size is safe to cache across progress polls. */
const sectionPlans = new Map<string, PlannedSection[] | null>();

/** The sections the outline planned to read, in order; plans are immutable artifacts, so they are cached. */
async function plannedSections(_jobId: string, checkpoint: unknown): Promise<PlannedSection[] | null> {
  const reference = checkpoint as ArtifactReference | null;
  if (!reference?.id || !reference.objectKey) return null;
  if (sectionPlans.has(reference.id)) return sectionPlans.get(reference.id) ?? null;
  const plan = await artifactService().readVerified(reference) as { sections?: Array<{ step?: unknown; address?: unknown }> };
  const sections = Array.isArray(plan.sections) ? plan.sections.flatMap(section =>
    typeof section.step === "string" && Array.isArray(section.address)
      ? [{ step: section.step, address: section.address.map(String) }] : []) : null;
  if (sectionPlans.size > 500) sectionPlans.clear();
  sectionPlans.set(reference.id, sections);
  return sections;
}

function uploadService(): KbUploadService {
  uploads ??= new KbUploadService(pool, S3ObjectStore.fromEnvironment());
  return uploads;
}

function artifactService(): KbArtifactStore {
  artifacts ??= new KbArtifactStore(pool, S3ArtifactObjectStore.fromEnvironment(), jobs);
  return artifacts;
}

function userId(req: Request): string {
  if (!req.user?.id) throw new KbAccessDeniedError();
  return req.user.id;
}

function respondError(res: Response, error: unknown): void {
  if (error instanceof ZodError) { res.status(400).json({ error: "Invalid request details", issues: error.issues }); return; }
  if (error instanceof KbAccessDeniedError) { res.status(403).json({ error: error.message }); return; }
  if (error instanceof KbVersionLockedError) { res.status(409).json({ error: error.message }); return; }
  if (error instanceof KbPublicationBlockedError) { res.status(409).json({ error: error.message }); return; }
  if (error instanceof KbLinksPendingError) { res.status(409).json({ error: error.message, pendingLinks: error.pending }); return; }
  if (error instanceof Error && /stale|must be approved|no extracted provisions|must change|cannot be empty|cannot point|not an article|no longer exists/i.test(error.message)) {
    res.status(409).json({ error: error.message }); return;
  }
  if ((error as { code?: string })?.code === "23505") { res.status(409).json({ error: "Knowledge-base record already exists" }); return; }
  if ((error as { code?: string })?.code === "23503") { res.status(400).json({ error: "Related knowledge-base record does not exist" }); return; }
  if (error instanceof Error && /missing|expired|checksum|mismatch|not a PDF|page limit|size limit/i.test(error.message)) {
    res.status(409).json({ error: error.message }); return;
  }
  console.error("KB request failed:", error);
  res.status(500).json({ error: "Knowledge-base request failed" });
}

router.post("/uploads", authenticateToken, async (req, res) => {
  try { res.status(201).json(await uploadService().prepare(userId(req), req.body)); }
  catch (error) { respondError(res, error); }
});

const DocxPayload = z.strictObject({
  sourceId: z.string().min(1), source: z.unknown().optional(), language: z.string().nullable(),
  enactedOn: z.string().nullable(), effectiveFrom: z.string().nullable(), effectiveUntil: z.string().nullable(),
});

/** DOCX is converted to PDF here, then follows the same verified intake as a PDF upload. */
router.post("/uploads/docx", authenticateToken, isAdmin, fileUpload.single("file"), async (req, res) => {
  try {
    const file = req.file;
    if (!file || !(file.mimetype === DOCX_MIME || /\.docx$/i.test(file.originalname))) {
      res.status(400).json({ error: "Attach a .docx file" }); return;
    }
    const payload = DocxPayload.parse(JSON.parse(String(req.body?.payload ?? "{}")));
    const pdf = await docxToPdf(file.buffer, file.originalname);
    const baseName = file.originalname.replace(/[\\/]/g, "_").replace(/\.docx$/i, "");
    const result = await uploadService().ingestPdfBytes(userId(req), {
      ...payload, source: payload.source as never, originalFileName: `${baseName}.pdf`,
    }, new Uint8Array(pdf), { originalFileName: file.originalname, converter: "mammoth+playwright",
      originalChecksum: createHash("sha256").update(file.buffer).digest("hex") });
    res.status(201).json(result);
  } catch (error) {
    if (error instanceof SyntaxError) { res.status(400).json({ error: "Upload details are not valid JSON" }); return; }
    if (error instanceof Error && error.message.startsWith("[docxToPdf]")) {
      res.status(422).json({ error: "The Word document could not be converted to PDF" }); return;
    }
    respondError(res, error);
  }
});

const PdfPayload = DocxPayload.extend({ checksum: z.string().regex(/^[0-9a-f]{64}$/u) });

/**
 * A PDF sent through the API, for when the browser cannot write to document storage directly (e.g. the bucket
 * has no CORS rule). The browser's own checksum must match the bytes received, so nothing changes in transit.
 */
router.post("/uploads/pdf", authenticateToken, isAdmin, fileUpload.single("file"), async (req, res) => {
  try {
    const file = req.file;
    if (!file || file.buffer.subarray(0, 5).toString("latin1") !== "%PDF-") {
      res.status(400).json({ error: "Attach a PDF file" }); return;
    }
    const { checksum, ...payload } = PdfPayload.parse(JSON.parse(String(req.body?.payload ?? "{}")));
    if (createHash("sha256").update(file.buffer).digest("hex") !== checksum) {
      res.status(400).json({ error: "The file changed in transit; upload it again" }); return;
    }
    const result = await uploadService().ingestPdfBytes(userId(req), {
      ...payload, source: payload.source as never, originalFileName: file.originalname.replace(/[\\/]/g, "_"),
    }, new Uint8Array(file.buffer));
    res.status(201).json(result);
  } catch (error) {
    if (error instanceof SyntaxError) { res.status(400).json({ error: "Upload details are not valid JSON" }); return; }
    respondError(res, error);
  }
});

router.post("/uploads/:intentId/complete", authenticateToken, async (req, res) => {
  try { res.status(201).json(await uploadService().complete(userId(req), req.params.intentId)); }
  catch (error) { respondError(res, error); }
});

router.get("/sources/:sourceId/versions/:versionId/read-url", authenticateToken, async (req, res) => {
  try { res.json({ url: await uploadService().signedReadUrl(userId(req), req.params.sourceId, req.params.versionId) }); }
  catch (error) { respondError(res, error); }
});

router.get("/sources/:sourceId/versions/:versionId/pdf", authenticateToken, async (req, res) => {
  try {
    const { bytes, contentType } = await uploadService().readOriginalPdf(userId(req), req.params.sourceId, req.params.versionId);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.send(Buffer.from(bytes));
  } catch (error) {
    respondError(res, error);
  }
});

router.get("/sources", authenticateToken, async (req, res) => {
  try { res.json({ sources: await reviewQueries.listSources(userId(req)) }); }
  catch (error) { respondError(res, error); }
});

router.get("/sources/:sourceId/versions/:versionId/progress", authenticateToken, async (req, res) => {
  try {
    res.json(await reviewQueries.progress(userId(req), req.params.sourceId, req.params.versionId,
      plannedSections));
  } catch (error) { respondError(res, error); }
});

router.get("/sources/:sourceId/versions/:versionId/review-bundle", authenticateToken, async (req, res) => {
  try {
    const actor = userId(req);
    const [pdfUrl, reviewState, preparation, structureRuns] = await Promise.all([
      uploadService().signedReadUrl(actor, req.params.sourceId, req.params.versionId),
      reviewQueries.reviewSet(actor, req.params.sourceId, req.params.versionId),
      pool.query<{ id: string; status: string; result: unknown }>(`
        SELECT id, status, result FROM kb_ingestion_jobs
        WHERE source_version_id = $1 AND job_type = 'prepare_source'
        ORDER BY created_at DESC LIMIT 1`, [req.params.versionId]),
      pool.query(`
        SELECT id, job_id AS "jobId", provider, model, prompt_version AS "promptVersion",
          processing_strategy AS "processingStrategy", source_text_hash AS "sourceTextHash",
          provider_configuration_hash AS "providerConfigurationHash",
          replayed_from_job_id AS "replayedFromJobId", duration_ms AS "durationMs", usage, created_at AS "createdAt"
        FROM kb_structure_provider_runs WHERE source_version_id = $1
        ORDER BY created_at DESC`, [req.params.versionId]),
    ]);
    // Versions prepared before review sets existed still show any provisions saved directly.
    const provisions = reviewState.reviewSet ? reviewState.provisions : (await pool.query(`
      SELECT p.id, p.revision, p.kind, p.original_label, p.text, p.citation, p.parent_id,
        p.reconstruction_status, p.content_hash,
        (SELECT json_build_object('id', r.id, 'decision', r.decision, 'reason', r.reason,
          'reviewedAt', r.reviewed_at) FROM kb_reviews r
          WHERE r.provision_id = p.id AND r.provision_revision = p.revision
          ORDER BY r.reviewed_at DESC, r.id DESC LIMIT 1) AS latest_review
      FROM kb_provisions p WHERE p.source_version_id = $1
        AND p.revision = (SELECT max(revision) FROM kb_provisions WHERE id = p.id)
      ORDER BY p.id`, [req.params.versionId])).rows;
    res.json({ sourceVersionId: req.params.versionId, pdfUrl,
      preparation: preparation.rows[0] ?? null, structureRuns: structureRuns.rows,
      reviewSet: reviewState.reviewSet, lock: reviewState.lock, counts: reviewState.counts, provisions,
      relations: reviewState.relations,
      publication: reviewState.lock ? await publications.status(req.params.versionId) : null });
  } catch (error) { respondError(res, error); }
});

async function rejectIfLocked(res: Response, versionId: string): Promise<boolean> {
  const locked = await pool.query("SELECT 1 FROM kb_baseline_locks WHERE source_version_id = $1", [versionId]);
  if (!locked.rows.length) return false;
  res.status(409).json({ error: new KbVersionLockedError().message });
  return true;
}

/** Manual retry after the worker exhausted its automatic attempts: same input, new job. */
router.post("/sources/:sourceId/versions/:versionId/retry", authenticateToken, isAdmin, async (req, res) => {
  try {
    await sources.assertSourcePermission(userId(req), req.params.sourceId, "upload");
    if (await rejectIfLocked(res, req.params.versionId)) return;
    const latest = await pool.query<{ id: string; status: string; input_descriptor: Record<string, unknown> }>(`
      SELECT j.id, j.status, j.input_descriptor FROM kb_ingestion_jobs j
      JOIN kb_source_versions v ON v.id = j.source_version_id
      WHERE j.source_version_id = $1 AND v.source_id = $2 AND j.job_type = 'prepare_source'
      ORDER BY j.created_at DESC, j.id DESC LIMIT 1`, [req.params.versionId, req.params.sourceId]);
    const failed = latest.rows[0];
    if (!failed) { res.status(409).json({ error: "This version has no preparation run to retry" }); return; }
    if (!["failed", "cancelled"].includes(failed.status)) {
      res.status(409).json({ error: "The latest preparation run has not failed" }); return;
    }
    // A retry runs the current structure configuration; saved Docling output is reused by stage hash.
    const { retryOf: _previous, ...descriptor } = failed.input_descriptor;
    const job = await jobs.enqueue({ type: "prepare_source", sourceVersionIds: [req.params.versionId],
      inputDescriptor: { ...descriptor, structureProvider: resolveStructureProviderConfig(), retryOf: failed.id } });
    res.status(202).json({ jobId: job.id, status: job.status });
  } catch (error) { respondError(res, error); }
});

const ReplayInput = z.strictObject({
  fromJobId: z.string().min(1).optional(),
  model: z.string().trim().min(1).optional(),
});

router.post("/sources/:sourceId/versions/:versionId/structure-runs/replay",
  authenticateToken, async (req, res) => {
    try {
      await sources.assertSourcePermission(userId(req), req.params.sourceId, "upload");
      if (await rejectIfLocked(res, req.params.versionId)) return;
      const input = ReplayInput.parse(req.body ?? {});
      if (!process.env.DO_MODEL_ACCESS_KEY?.trim()) {
        res.status(409).json({ error:
          "DO_MODEL_ACCESS_KEY is required for DigitalOcean structure extraction" });
        return;
      }
      const version = await pool.query<{ checksum: string; original_page_count: number | null }>(`
        SELECT checksum, original_page_count FROM kb_source_versions
        WHERE id = $1 AND source_id = $2`, [req.params.versionId, req.params.sourceId]);
      const sourceVersion = version.rows[0];
      if (!sourceVersion?.original_page_count) {
        res.status(409).json({ error: "Source version or original page count is missing" }); return;
      }
      const replay = await pool.query<{ id: string; result: Record<string, unknown> }>(`
        SELECT id, result FROM kb_ingestion_jobs
        WHERE source_version_id = $1 AND job_type = 'prepare_source' AND status = 'completed'
          AND result IS NOT NULL AND result ? 'rawArtifact' AND result ? 'mapArtifact'
          AND ($2::text IS NULL OR id = $2)
        ORDER BY created_at DESC LIMIT 1`, [req.params.versionId, input.fromJobId ?? null]);
      const prior = replay.rows[0];
      if (!prior) { res.status(409).json({ error: "No completed source map is available to replay" }); return; }
      const result = prior.result as { rawArtifact?: ArtifactReference; mapArtifact?: ArtifactReference;
        extractionRunId?: string; textHash?: string; originalPageCount?: number };
      if (!result.rawArtifact || !result.mapArtifact || !result.extractionRunId || !result.textHash) {
        res.status(409).json({ error: "The selected job does not contain replayable source artifacts" }); return;
      }
      const structureProvider = resolveStructureProviderConfig(process.env, input.model);
      const job = await jobs.enqueue({ type: "prepare_source", sourceVersionIds: [req.params.versionId],
        inputDescriptor: { sourceVersionId: req.params.versionId, checksum: sourceVersion.checksum,
          parser: "docling.rs", parserVersion: DOCLING_VERSION,
          configurationHash: hashRevision(DOCLING_CONFIG), structureProvider,
          replay: { sourceJobId: prior.id, originalPageCount: sourceVersion.original_page_count,
            extractionRunId: result.extractionRunId, rawArtifact: result.rawArtifact,
            mapArtifact: result.mapArtifact, textHash: result.textHash } } });
      res.status(202).json({ jobId: job.id, status: job.status,
        model: structureProvider.model, replayedFromJobId: prior.id });
    } catch (error) { respondError(res, error); }
  });

router.get("/jobs/:jobId", authenticateToken, async (req, res) => {
  try {
    const job = await jobs.getAuthorized(userId(req), req.params.jobId);
    const followup = job.job_type === "intake" ? await pool.query<{ id: string }>(`
      SELECT child.id FROM kb_job_dependencies dependency
      JOIN kb_ingestion_jobs child ON child.id = dependency.job_id
      WHERE dependency.required_job_id = $1 AND child.job_type = 'prepare_source'
        AND child.source_version_id = $2`, [job.id, job.source_version_id]) : null;
    res.json({ id: job.id, type: job.job_type, sourceVersionId: job.source_version_id,
      publicationId: job.publication_id, status: job.status, waitingReason: job.waiting_reason,
      attempts: job.attempts, maxAttempts: job.max_attempts,
      nextAttemptAt: job.next_attempt_at, errorCode: job.error_code, errorMessage: job.error_message,
      result: job.result, prepareJobId: followup?.rows[0]?.id ?? null });
  } catch (error) { respondError(res, error); }
});

router.get("/jobs/:jobId/artifacts/:artifactId", authenticateToken, async (req, res) => {
  try {
    await jobs.getAuthorized(userId(req), req.params.jobId);
    const found = await pool.query<{
      id: string; job_id: string; stage: string; stage_version: string; input_hash: string;
      kind: string; object_key: string; content_hash: string; byte_size: string | number;
      content_type: string;
    }>("SELECT * FROM kb_job_artifacts WHERE id = $1 AND job_id = $2",
    [req.params.artifactId, req.params.jobId]);
    const row = found.rows[0];
    if (!row) { res.status(404).json({ error: "Artifact not found" }); return; }
    const reference: ArtifactReference = { id: row.id, jobId: row.job_id, stage: row.stage,
      stageVersion: row.stage_version, inputHash: row.input_hash, kind: row.kind,
      objectKey: row.object_key, contentHash: row.content_hash, byteSize: Number(row.byte_size),
      contentType: "application/json" };
    const content = await artifactService().readVerified(reference);
    res.json(content);
  } catch (error) { respondError(res, error); }
});

router.post("/jobs/:jobId/cancel", authenticateToken, async (req, res) => {
  try { await jobs.cancel(userId(req), req.params.jobId); res.status(204).end(); }
  catch (error) { respondError(res, error); }
});

router.post("/reviews", authenticateToken, async (req, res) => {
  try { res.status(201).json(await reviews.submit(userId(req), req.body)); }
  catch (error) { respondError(res, error); }
});

router.post("/reviews/bulk", authenticateToken, isAdmin, async (req, res) => {
  try { res.status(201).json(await reviews.submitProvisions(userId(req), req.body)); }
  catch (error) { respondError(res, error); }
});

router.post("/relations/reviews/bulk", authenticateToken, isAdmin, async (req, res) => {
  try { res.status(201).json(await reviews.submitRelations(userId(req), req.body)); }
  catch (error) { respondError(res, error); }
});

router.post("/sources/:sourceId/versions/:versionId/relations", authenticateToken, isAdmin, async (req, res) => {
  try {
    res.status(201).json(await relationCorrections.create(
      userId(req), req.params.sourceId, req.params.versionId, req.body,
    ));
  } catch (error) { respondError(res, error); }
});

router.post("/relations/:relationId/revise", authenticateToken, isAdmin, async (req, res) => {
  try { res.status(201).json(await relationCorrections.revise(userId(req), req.params.relationId, req.body)); }
  catch (error) { respondError(res, error); }
});

router.post("/provisions/:provisionId/revise", authenticateToken, isAdmin, async (req, res) => {
  try { res.status(201).json(await corrections.revise(userId(req),
    { ...req.body, provisionId: req.params.provisionId })); }
  catch (error) { respondError(res, error); }
});

router.post("/sources/:sourceId/versions/:versionId/lock", authenticateToken, isAdmin, async (req, res) => {
  try {
    const actor = userId(req);
    const lock = await locks.lock(actor, req.params.sourceId, req.params.versionId, req.body);
    // Indexing follows the lock; a failure to queue it leaves the lock intact and is retried from the banner.
    let publication: { publicationId: string; jobId: string; state: string } | null = null;
    let publicationError: string | null = null;
    if (lock.authorityVerified) {
      publication = await publications.request(actor, req.params.sourceId, req.params.versionId)
        .catch((error: unknown) => { publicationError = error instanceof Error ? error.message : String(error); return null; });
    }
    res.status(201).json({ ...lock, publication, publicationError });
  } catch (error) { respondError(res, error); }
});

/** Index (or re-index) a locked version for search; also confirms the official text when asked. */
router.post("/sources/:sourceId/versions/:versionId/publish", authenticateToken, isAdmin, async (req, res) => {
  try { res.status(202).json(await publications.request(userId(req), req.params.sourceId, req.params.versionId, req.body)); }
  catch (error) { respondError(res, error); }
});

router.get("/sources/:sourceId/versions/:versionId/publication", authenticateToken, async (req, res) => {
  try {
    await reviewQueries.reviewSet(userId(req), req.params.sourceId, req.params.versionId);
    res.json(await publications.status(req.params.versionId));
  } catch (error) { respondError(res, error); }
});

router.get("/sources/:sourceId/versions/:versionId/lock", authenticateToken, async (req, res) => {
  try {
    const actor = userId(req);
    const state = await reviewQueries.reviewSet(actor, req.params.sourceId, req.params.versionId);
    if (!state.lock) { res.status(404).json({ error: "This version is not locked" }); return; }
    const manifest = await pool.query<{ manifest: unknown }>(
      "SELECT manifest FROM kb_baseline_locks WHERE id = $1", [state.lock.id]);
    res.json({ ...state.lock, sourceVersionId: req.params.versionId, manifest: manifest.rows[0]?.manifest ?? [] });
  } catch (error) { respondError(res, error); }
});

router.post("/provisions/:provisionId/correct-kind", authenticateToken, async (req, res) => {
  try { res.status(201).json(await corrections.correctKind(userId(req),
    { ...req.body, provisionId: req.params.provisionId })); }
  catch (error) { respondError(res, error); }
});

export default router;

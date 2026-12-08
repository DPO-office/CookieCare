import { apiUrl } from "../../../config";
import type {
  BaselineLock, IngestionProgress, KbSourceSummary, ProvisionChanges, RelationCreateInput, RelationFixChanges,
  ReviewBundle, ReviewDecision, ReviewRelation,
} from "../types";

const BASE = "/api/knowledge-base";

async function request<T>(authToken: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(apiUrl(`${BASE}${path}`), {
    ...init,
    headers: {
      Authorization: `Bearer ${authToken}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Request failed (${response.status})`);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

const enc = encodeURIComponent;

export async function listSources(authToken: string, signal?: AbortSignal): Promise<KbSourceSummary[]> {
  const result = await request<{ sources: KbSourceSummary[] }>(authToken, "/sources", { signal });
  return result.sources;
}

export function fetchProgress(authToken: string, sourceId: string, versionId: string,
  signal?: AbortSignal): Promise<IngestionProgress> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/progress`, { signal });
}

export interface NewSourcePayload {
  schemaVersion: "1.0.0";
  id: string;
  instrumentId: string;
  title: string;
  issuer: string | null;
  jurisdiction: string | null;
  access: { visibility: "curated_shared"; curatorUserId: string };
  authorityStatus: "unverified";
}

export interface PrepareUploadPayload {
  sourceId: string;
  source?: NewSourcePayload;
  originalFileName: string;
  byteSize: number;
  checksum: string;
  language: string | null;
  enactedOn: string | null;
  effectiveFrom: string | null;
  effectiveUntil: string | null;
}

export function prepareUpload(authToken: string, payload: PrepareUploadPayload): Promise<{
  intentId: string; sourceVersionId: string; uploadRevision: number;
  url: string; headers: Record<string, string>; expiresAt: string;
}> {
  return request(authToken, "/uploads", { method: "POST", body: JSON.stringify(payload) });
}

export function completeUpload(authToken: string, intentId: string): Promise<{
  jobId: string; sourceVersionId: string; originalPageCount: number | null; supportStatus: string;
}> {
  return request(authToken, `/uploads/${enc(intentId)}/complete`, { method: "POST" });
}

export function cancelJob(authToken: string, jobId: string): Promise<void> {
  return request(authToken, `/jobs/${enc(jobId)}/cancel`, { method: "POST" });
}

/** Queues a fresh preparation run after the latest one failed or was cancelled. */
export function retryPreparation(authToken: string, sourceId: string, versionId: string): Promise<{
  jobId: string; status: string;
}> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/retry`, { method: "POST" });
}

export function fetchReviewBundle(authToken: string, sourceId: string, versionId: string,
  signal?: AbortSignal): Promise<ReviewBundle> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/review-bundle`, { signal });
}

export function fetchArtifact<T>(authToken: string, jobId: string, artifactId: string, signal?: AbortSignal): Promise<T> {
  return request(authToken, `/jobs/${enc(jobId)}/artifacts/${enc(artifactId)}`, { signal });
}

export function reviseProvision(authToken: string, provisionId: string, body: {
  basedOnRevision: number; expectedHash: string; changes: ProvisionChanges; reason: string;
}): Promise<{ id: string; revision: number; contentHash: string }> {
  return request(authToken, `/provisions/${enc(provisionId)}/revise`, { method: "POST", body: JSON.stringify(body) });
}

export function submitProvisionReviews(authToken: string, body: {
  decision: ReviewDecision; reason: string;
  items: Array<{ targetId: string; revision: number; revisionHash: string }>;
}): Promise<{ count: number; reviewedAt: string }> {
  return request(authToken, "/reviews/bulk", { method: "POST", body: JSON.stringify(body) });
}

export function lockVersion(authToken: string, sourceId: string, versionId: string, note: string,
  confirmOfficialText: boolean): Promise<{
  id: string; manifestHash: string; provisionCount: number; relationCount: number; lockedAt: string;
  publicationError: string | null;
}> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/lock`, {
    method: "POST", body: JSON.stringify({ ...(note.trim() ? { note: note.trim() } : {}),
      ...(confirmOfficialText ? { confirmOfficialText: true } : {}) }),
  });
}

/** One decision for every stored edge read from one mention. */
export function submitRelationReviews(authToken: string, body: {
  decision: ReviewDecision; reason: string;
  items: Array<{ targetId: string; revision: number; revisionHash: string }>;
}): Promise<{ count: number; reviewedAt: string; reviews?: Array<{ id: string; targetId: string; reviewedAt: string }> }> {
  return request(authToken, "/relations/reviews/bulk", { method: "POST", body: JSON.stringify(body) });
}

/** Correct a link's type, target, mention, condition, or external hint; the extracted revision is kept. */
export function reviseRelation(authToken: string, relationId: string, body: RelationFixChanges & {
  revision: number; revisionHash: string; reason: string;
}): Promise<{ id: string; revision: number; contentHash: string; relation?: ReviewRelation | null }> {
  return request(authToken, `/relations/${enc(relationId)}/revise`, { method: "POST", body: JSON.stringify(body) });
}

/** Manually add one or more missing relations (grouped under one mention) to the version's active review set. */
export function createRelation(authToken: string, sourceId: string, versionId: string,
  body: RelationCreateInput): Promise<{
  id: string; revision: number; contentHash: string;
  created?: Array<{ id: string; revision: number; contentHash: string }>;
  relations?: ReviewRelation[];
}> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/relations`, {
    method: "POST", body: JSON.stringify(body),
  });
}

/** Index a locked version for search (again, after a failure); can confirm the official text at the same time. */
export function publishVersion(authToken: string, sourceId: string, versionId: string,
  confirmOfficialText: boolean): Promise<{ publicationId: string; jobId: string; state: string }> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/publish`, {
    method: "POST", body: JSON.stringify(confirmOfficialText ? { confirmOfficialText: true } : {}),
  });
}

export function fetchLock(authToken: string, sourceId: string, versionId: string): Promise<BaselineLock & {
  sourceVersionId: string;
  manifest: Array<{ provisionId: string; revision: number; contentHash: string; kind: string; label: string | null }>;
}> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/lock`);
}

/** Re-runs structure extraction from the version's last completed source map. */
export function replayStructure(authToken: string, sourceId: string, versionId: string): Promise<{
  jobId: string; status: string;
}> {
  return request(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/structure-runs/replay`, {
    method: "POST", body: JSON.stringify({}),
  });
}

type ServerUploadResult = { jobId: string; sourceVersionId: string; originalPageCount: number | null; supportStatus: string };

/** DOCX is converted to PDF on the server, then follows the normal verified intake. */
export function uploadDocx(authToken: string, file: File,
  payload: Omit<PrepareUploadPayload, "originalFileName" | "byteSize" | "checksum">): Promise<ServerUploadResult> {
  return uploadThroughServer(authToken, "docx", file, payload);
}

/** A PDF sent through the API when direct storage upload is unavailable; the server checks the checksum. */
export function uploadPdfThroughServer(authToken: string, file: File,
  payload: Omit<PrepareUploadPayload, "originalFileName" | "byteSize">): Promise<ServerUploadResult> {
  return uploadThroughServer(authToken, "pdf", file, payload);
}

async function uploadThroughServer(authToken: string, kind: "docx" | "pdf", file: File, payload: object): Promise<ServerUploadResult> {
  const form = new FormData();
  form.append("file", file);
  form.append("payload", JSON.stringify(payload));
  const response = await fetch(apiUrl(`${BASE}/uploads/${kind}`), {
    method: "POST", headers: { Authorization: `Bearer ${authToken}` }, body: form,
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Upload failed (${response.status})`);
  }
  return response.json();
}

/** Signed link to the original PDF; it expires after a few minutes. */
export async function fetchReadUrl(authToken: string, sourceId: string, versionId: string): Promise<string> {
  return (await request<{ url: string }>(authToken, `/sources/${enc(sourceId)}/versions/${enc(versionId)}/read-url`)).url;
}

/** Same-origin authenticated PDF bytes for persistent pdf.js rendering (avoids S3/Spaces CORS blocks). */
export async function fetchPdfBytes(
  authToken: string,
  sourceId: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetch(
    apiUrl(`${BASE}/sources/${enc(sourceId)}/versions/${enc(versionId)}/pdf`),
    { headers: { Authorization: `Bearer ${authToken}` }, signal },
  );
  if (!response.ok) throw new Error(`Could not load PDF (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

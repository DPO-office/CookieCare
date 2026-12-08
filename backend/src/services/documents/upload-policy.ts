import { fileTypeFromBuffer } from "file-type";

/**
 * What the app accepts as a document, wherever it comes from (browser upload, Google Drive import, later other
 * connectors). One definition so every entry point enforces the same limits and the same content-signature check.
 */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Types a client may declare. octet-stream is tolerated because some browsers send it for .md/.docx. */
export const DECLARED_UPLOAD_MIME_TYPES: readonly string[] = [
  "application/pdf", DOCX, "text/plain", "text/markdown", "application/msword", "application/octet-stream", "text/csv", "application/json",
];

/** Types the content itself must turn out to be (magic-byte detection, falling back to the declared type for text). */
export const STRICT_UPLOAD_MIME_TYPES: readonly string[] = [
  "application/pdf", DOCX, "text/plain", "text/markdown", "application/msword", "text/csv", "application/json",
];

// Both members declare both fields so callers compiled without strictNullChecks can still read `error`.
export type UploadCheck = { ok: true; detectedMime: string; error?: undefined } | { ok: false; error: string; detectedMime?: undefined };

export async function checkUploadBuffer(buffer: Buffer, declaredMime: string, sizeBytes = buffer.length): Promise<UploadCheck> {
  if (!DECLARED_UPLOAD_MIME_TYPES.includes(declaredMime)) {
    return { ok: false, error: "Unsupported file type. Only PDF, DOCX, TXT, CSV, JSON, and Markdown are permitted for legal indexing." };
  }
  if (sizeBytes > MAX_UPLOAD_BYTES) {
    return { ok: false, error: "File size exceeds 25MB security threshold." };
  }
  const detectedMime = (await fileTypeFromBuffer(buffer))?.mime || declaredMime;
  if (!STRICT_UPLOAD_MIME_TYPES.includes(detectedMime)) {
    return { ok: false, error: "File signature mismatch. Extension does not match content magic bytes." };
  }
  return { ok: true, detectedMime };
}

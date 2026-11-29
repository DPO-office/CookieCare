import { useCallback, useState } from "react";
import { completeUpload, prepareUpload, uploadDocx, uploadPdfThroughServer, type PrepareUploadPayload } from "../api/kbApi";
import { MAX_UPLOAD_BYTES } from "../constants";
import type { KbSourceSummary, UploadDetails, UploadStep } from "../types";

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Source ids must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/ on the backend. */
function newSourceId(instrumentId: string): string {
  const slug = instrumentId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return `${slug || "source"}-${crypto.randomUUID().slice(0, 8)}`;
}

export function deriveInstrumentId(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

export function isDocx(file: File): boolean {
  return file.type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    /\.docx$/i.test(file.name);
}

export function validateFile(file: File): string | null {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (!isPdf && !isDocx(file)) return "Upload a PDF or a Word (.docx) document.";
  if (file.size > MAX_UPLOAD_BYTES) return "The file is larger than 25 MB.";
  if (file.size === 0) return "The file is empty.";
  return null;
}

/**
 * Three-call upload: prepare a signed URL (creating the shared source when new),
 * PUT the exact bytes to storage, then complete so the server verifies and queues intake.
 */
export function useKbUpload(authToken: string, curatorUserId: string | undefined) {
  const [step, setStep] = useState<UploadStep>("idle");
  const [error, setError] = useState<string | null>(null);

  const reset = useCallback(() => { setStep("idle"); setError(null); }, []);

  const upload = useCallback(async (file: File, details: UploadDetails,
    existing: KbSourceSummary | null): Promise<{ sourceId: string; versionId: string } | null> => {
    setError(null);
    const invalid = validateFile(file);
    if (invalid) { setError(invalid); return null; }
    if (!existing && !curatorUserId) { setError("Your session has no user id; sign in again."); return null; }
    try {
      const sourceId = existing?.sourceId ?? newSourceId(details.instrumentId || details.title);
      const docx = isDocx(file);
      // A DOCX is hashed on the server after conversion; only PDFs are hashed here.
      setStep(docx ? "preparing" : "hashing");
      const checksum = docx ? "" : await sha256Hex(file);
      setStep("preparing");
      const payload: PrepareUploadPayload = {
        sourceId,
        originalFileName: file.name.replace(/[\\/]/g, "_"),
        byteSize: file.size,
        checksum,
        language: details.language.trim() || null,
        enactedOn: details.enactedOn || null,
        effectiveFrom: details.effectiveFrom || null,
        effectiveUntil: details.effectiveUntil || null,
        ...(existing ? {} : {
          source: {
            schemaVersion: "1.0.0" as const,
            id: sourceId,
            instrumentId: details.instrumentId.trim() || deriveInstrumentId(details.title),
            title: details.title.trim(),
            issuer: details.issuer.trim() || null,
            jurisdiction: details.jurisdiction.trim() || null,
            access: { visibility: "curated_shared" as const, curatorUserId: curatorUserId! },
            authorityStatus: "unverified" as const,
          },
        }),
      };
      if (docx) {
        // The server converts to PDF and runs the same verified intake.
        setStep("uploading");
        const { originalFileName: _name, byteSize: _size, checksum: _sum, ...rest } = payload;
        const completed = await uploadDocx(authToken, file, rest);
        setStep("done");
        return { sourceId, versionId: completed.sourceVersionId };
      }
      const intent = await prepareUpload(authToken, payload);
      setStep("uploading");
      const stored = await fetch(intent.url, { method: "PUT", headers: intent.headers, body: file })
        .catch(() => null);
      if (!stored?.ok) {
        // Storage refused the browser (often a missing CORS rule): send the same bytes through the API instead.
        // The unused upload intent expires and is cleaned up by the server.
        // The source was created by the prepare call above; sending it again would create it twice.
        const { originalFileName: _name, byteSize: _size, source: _created, ...rest } = payload;
        const completed = await uploadPdfThroughServer(authToken, file, rest);
        setStep("done");
        return { sourceId, versionId: completed.sourceVersionId };
      }
      setStep("finalizing");
      const completed = await completeUpload(authToken, intent.intentId);
      setStep("done");
      return { sourceId, versionId: completed.sourceVersionId };
    } catch (cause) {
      setStep("idle");
      setError(cause instanceof Error ? cause.message : "Upload failed");
      return null;
    }
  }, [authToken, curatorUserId]);

  return { step, error, busy: step !== "idle" && step !== "done", upload, reset };
}

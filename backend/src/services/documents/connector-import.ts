import { connectors, isConnectorError } from "../../platform/connectors/index.js";
import type { ConnectorErrorCode, RemoteFileMeta } from "../../platform/connectors/index.js";
import { logger } from "../../utils/logger.js";
import { withTransaction } from "../../utils/dbUtils.js";
import { EmptyDocumentError, findImportedCopy, storeEphemeralDocument } from "./ephemeral-documents.js";
import { checkUploadBuffer, MAX_UPLOAD_BYTES, STRICT_UPLOAD_MIME_TYPES } from "./upload-policy.js";

/** Failures that concern the whole connection, not one file: callers surface them as "reconnect" / "not connected". */
export const CONNECTION_LEVEL_ERRORS: ReadonlySet<ConnectorErrorCode> =
  new Set(["reauth_required", "not_connected", "connectors_disabled", "connector_unavailable"]);

export interface ImportUser { id: string; role?: string; email?: string }
export interface ImportedFile { ref: string; fileId: string; title: string; reused: boolean }
export interface FailedFile { ref: string; code: string; message: string }

export interface ImportRequest {
  user: ImportUser;
  connectionId: string;
  refs: string[];
  /** The module asking, recorded in the connector audit log. */
  module: string;
  correlationId?: string | null;
}

/**
 * Imports files from a connected account as analysis documents. Each file is fetched through the connector layer
 * (token-managed, audited), checked by the same upload policy as a browser upload, and stored with its provenance
 * (provider file id, revision, SHA-256). The same revision imported again reuses the earlier copy. Files are processed
 * one at a time so memory stays bounded at one file (≤ 25 MB).
 *
 * Connection-level failures (see CONNECTION_LEVEL_ERRORS) are thrown; per-file failures are returned in `errors`.
 */
export async function importConnectorFiles(request: ImportRequest): Promise<{ files: ImportedFile[]; errors: FailedFile[] }> {
  const user = await completeUser(request.user);
  const actor = (await connectors()).forActor({ userId: user.id, module: request.module, correlationId: request.correlationId ?? null });
  const connection = await actor.connection(request.connectionId);
  const source = await actor.documentSource(connection.id);

  const files: ImportedFile[] = [];
  const errors: FailedFile[] = [];
  for (const ref of [...new Set(request.refs)]) {
    try {
      const meta: RemoteFileMeta = await source.getMeta(ref);
      const existing = await findImportedCopy(user.id, user.role, { connector: connection.connectorId, ref: meta.ref, revision: meta.revision });
      if (existing) {
        files.push({ ref, fileId: existing.fileId, title: existing.title, reused: true });
        continue;
      }
      const file = await source.fetch(meta.ref, { knownMeta: meta, maxBytes: MAX_UPLOAD_BYTES, acceptMimeTypes: STRICT_UPLOAD_MIME_TYPES });
      const check = await checkUploadBuffer(file.bytes, file.mimeType);
      if (!check.ok) {
        errors.push({ ref, code: "file_rejected", message: `"${meta.name}": ${check.error}` });
        continue;
      }
      const title = file.fileName.slice(0, 255);
      const stored = await storeEphemeralDocument({
        userId: user.id, userRole: user.role, userEmail: user.email, title, buffer: file.bytes, mimeType: file.mimeType,
        provenance: {
          connector: connection.connectorId, connectionId: connection.id, ref: meta.ref, revision: meta.revision,
          modifiedAt: meta.modifiedAt, url: meta.webUrl, exportedFrom: file.exportedFrom, sha256: file.sha256, fetchedAt: file.fetchedAt,
        },
      });
      files.push({ ref, fileId: stored.fileId, title, reused: false });
    } catch (error) {
      if (isConnectorError(error) && CONNECTION_LEVEL_ERRORS.has(error.code)) throw error;
      if (isConnectorError(error)) {
        errors.push({ ref, code: error.code, message: error.message });
      } else if (error instanceof EmptyDocumentError) {
        errors.push({ ref, code: "empty_document", message: error.message });
      } else {
        logger.error({ ref, connectionId: connection.id, err: error instanceof Error ? error.message : String(error) },
          "[documents] connector import failed");
        errors.push({ ref, code: "internal", message: "This file could not be imported. Please try again." });
      }
    }
  }
  return { files, errors };
}

/** Callers outside an HTTP request (the analysis agent) know only the user id; role and email come from the users table. */
async function completeUser(user: ImportUser): Promise<Required<ImportUser>> {
  if (user.role && user.email) return user as Required<ImportUser>;
  const row = await withTransaction(user.id, "USER", async client =>
    (await client.query("SELECT email, role FROM users WHERE id = $1", [user.id])).rows[0]);
  if (!row) throw new Error("User not found");
  return { id: user.id, role: user.role ?? String(row.role ?? "USER"), email: user.email ?? String(row.email ?? "") };
}

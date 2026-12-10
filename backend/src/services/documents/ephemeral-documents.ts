import crypto from "crypto";
import { encrypt } from "../../utils/crypto.js";
import { withTransaction } from "../../utils/dbUtils.js";
import { extractText } from "../../utils/extractText.js";

/** Where an imported document came from, recorded on the files row so reports can cite the exact revision read. */
export interface DocumentProvenance {
  connector: string;
  connectionId: string;
  ref: string;
  revision: string | null;
  modifiedAt: string | null;
  url: string | null;
  exportedFrom: string | null;
  sha256: string;
  fetchedAt: string;
}

export interface EphemeralDocumentInput {
  userId: string;
  userRole: string;
  userEmail: string;
  title: string;
  buffer: Buffer;
  mimeType: string;
  provenance?: DocumentProvenance;
}

export class EmptyDocumentError extends Error {
  constructor() {
    super("Could not extract readable text from the uploaded file.");
    this.name = "EmptyDocumentError";
  }
}

/**
 * Stores an analysis-only document ("ephemeral_upload": never listed in the Vault). Text is extracted in memory and
 * stored encrypted together with the original bytes in one transaction, exactly as a direct composer upload.
 */
export async function storeEphemeralDocument(input: EphemeralDocumentInput): Promise<{ fileId: string }> {
  const extracted = await extractText(input.buffer, input.mimeType);
  const content = (extracted.text || "").replace(/\0/g, "");
  if (!content.trim()) throw new EmptyDocumentError();

  const fileId = "doc_" + crypto.randomUUID();
  const encryptedContent = encrypt(content);
  const original = input.buffer.toString("base64");
  const p = input.provenance;
  await withTransaction(input.userId, input.userRole, async client => {
    if (!p) {
      await client.query(
        `INSERT INTO files (id, title, type, content, is_encrypted, creator_id, creator_email, mime_type, folder_id, original_file)
         VALUES ($1, $2, 'ephemeral_upload', $3, true, $4, $5, $6, NULL, $7)`,
        [fileId, input.title, encryptedContent, input.userId, input.userEmail, input.mimeType, original]);
      return;
    }
    await client.query(
      `INSERT INTO files (id, title, type, content, is_encrypted, creator_id, creator_email, mime_type, folder_id, original_file,
         source_connector, source_connection_id, source_ref, source_revision, source_modified_at, source_url,
         source_exported_from, content_sha256, source_fetched_at)
       VALUES ($1, $2, 'ephemeral_upload', $3, true, $4, $5, $6, NULL, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [fileId, input.title, encryptedContent, input.userId, input.userEmail, input.mimeType, original,
        p.connector, p.connectionId, p.ref, p.revision, p.modifiedAt, p.url, p.exportedFrom, p.sha256, p.fetchedAt]);
  });
  return { fileId };
}

/**
 * An analysis copy this user already imported of exactly this revision, so picking the same file twice reuses it
 * instead of downloading and storing it again. Revision null (provider gave none) never matches.
 */
export async function findImportedCopy(userId: string, userRole: string, source: { connector: string; ref: string; revision: string | null }):
  Promise<{ fileId: string; title: string } | null> {
  if (!source.revision) return null;
  return withTransaction(userId, userRole, async client => {
    const { rows } = await client.query(
      `SELECT id, title FROM files
       WHERE creator_id = $1 AND type = 'ephemeral_upload'
         AND source_connector = $2 AND source_ref = $3 AND source_revision = $4
       ORDER BY created_at DESC LIMIT 1`,
      [userId, source.connector, source.ref, source.revision]);
    return rows[0] ? { fileId: String(rows[0].id), title: String(rows[0].title) } : null;
  });
}

/** Where a stored document was imported from, or null for a direct upload. Only the owner's rows are visible (RLS). */
export async function findDocumentSource(userId: string, userRole: string, fileId: string):
  Promise<{ connector: string; connectionId: string; ref: string; revision: string | null; exportedFrom: string | null; title: string;
    mimeType: string | null } | null> {
  return withTransaction(userId, userRole, async client => {
    const { rows } = await client.query(
      `SELECT title, mime_type, source_connector, source_connection_id, source_ref, source_revision, source_exported_from
       FROM files WHERE id = $1 AND creator_id = $2 LIMIT 1`, [fileId, userId]);
    const row = rows[0];
    if (!row?.source_connector || !row.source_connection_id || !row.source_ref) return null;
    return { connector: String(row.source_connector), connectionId: String(row.source_connection_id), ref: String(row.source_ref),
      revision: row.source_revision ?? null, exportedFrom: row.source_exported_from ?? null, title: String(row.title ?? ""),
      mimeType: row.mime_type ?? null };
  });
}

import { ConnectorError, isConnectorError } from "../../core/errors.js";
import type { AccessTokenProvider } from "../../core/provider.js";
import type { DocumentEditor, EditableFileState } from "../../core/types.js";
import type { FetchLike } from "../../runtime/http.js";
import { readBodyCapped } from "../../runtime/http.js";
import { GoogleApi } from "./google-api.js";
import { DEFAULT_MAX_BYTES, DRIVE_ID } from "./google-drive.js";

const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const STATE_FIELDS = "id,name,mimeType,size,modifiedTime,version,webViewLink,headRevisionId,trashed,capabilities(canEdit,canShare)";
const META_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 90_000;

interface DriveFileState {
  id?: string;
  name?: string;
  mimeType?: string;
  size?: string;
  modifiedTime?: string;
  version?: string;
  webViewLink?: string;
  headRevisionId?: string;
  trashed?: boolean;
  capabilities?: { canEdit?: boolean; canShare?: boolean };
}

interface DrivePermission { id?: string; emailAddress?: string; role?: string; type?: string }

/**
 * Changes existing Drive files with the user's own drive.file access: replace content as a new revision (guarded by
 * the head revision read just before), keep earlier revisions forever, read them back for undo, and share a file with
 * the platform's editor identity for the length of one edit.
 */
export class GoogleDriveEditor implements DocumentEditor {
  private readonly api: GoogleApi;

  constructor(options: { token: AccessTokenProvider; fetch: FetchLike; sleep?: (ms: number) => Promise<void> }) {
    this.api = new GoogleApi({ ...options, refusedMessage: "Google Drive refused this app's access. Please reconnect Google Drive." });
  }

  async current(ref: string, options: { signal?: AbortSignal } = {}): Promise<EditableFileState> {
    checkId(ref);
    const file = await this.api.json<DriveFileState>({ method: "GET", idempotent: true, timeoutMs: META_TIMEOUT_MS, signal: options.signal,
      url: `${FILES_URL}/${encodeURIComponent(ref)}?fields=${encodeURIComponent(STATE_FIELDS)}&supportsAllDrives=true` });
    if (file.trashed) throw new ConnectorError("file_not_found", `"${file.name ?? "This file"}" is in the Drive trash.`);
    return toState(file, ref);
  }

  async download(ref: string, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
    checkId(ref);
    return this.bytes(`${FILES_URL}/${encodeURIComponent(ref)}?alt=media&supportsAllDrives=true`, options);
  }

  async replaceContent(ref: string, input: { bytes: Buffer; mimeType: string; expectedHeadRevisionId: string; signal?: AbortSignal }):
    Promise<EditableFileState> {
    checkId(ref);
    if (!input.bytes.length) throw new ConnectorError("invalid_request", "Cannot save an empty file.");
    if (input.bytes.length > DEFAULT_MAX_BYTES) throw new ConnectorError("file_too_large", "The edited file is larger than the upload limit.");
    // Drive has no conditional write, so the head revision is checked immediately before the upload.
    const before = await this.current(ref, { signal: input.signal });
    if (!before.canEdit) throw new ConnectorError("file_not_accessible", `You can open "${before.meta.name}" but not edit it in Google Drive.`);
    if (before.headRevisionId !== input.expectedHeadRevisionId) {
      throw new ConnectorError("conflict", `"${before.meta.name}" was changed in Google Drive after LORA read it. Nothing was changed; please try again.`);
    }
    const params = new URLSearchParams({ uploadType: "media", supportsAllDrives: "true", fields: STATE_FIELDS });
    const file = await this.api.json<DriveFileState>({ method: "PATCH", idempotent: false, timeoutMs: TRANSFER_TIMEOUT_MS,
      signal: input.signal, fileName: before.meta.name, raw: { bytes: input.bytes, contentType: input.mimeType },
      url: `${UPLOAD_URL}/${encodeURIComponent(ref)}?${params.toString()}` });
    return toState(file, ref);
  }

  async keepRevision(ref: string, revisionId: string): Promise<void> {
    checkId(ref);
    checkId(revisionId, "revision");
    await this.api.json({ method: "PATCH", idempotent: true, timeoutMs: META_TIMEOUT_MS, json: { keepForever: true },
      url: `${FILES_URL}/${encodeURIComponent(ref)}/revisions/${encodeURIComponent(revisionId)}?fields=id,keepForever` });
  }

  async readRevision(ref: string, revisionId: string, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
    checkId(ref);
    checkId(revisionId, "revision");
    return this.bytes(`${FILES_URL}/${encodeURIComponent(ref)}/revisions/${encodeURIComponent(revisionId)}?alt=media`, options);
  }

  async grantWriter(ref: string, email: string): Promise<{ permissionId: string; created: boolean }> {
    checkId(ref);
    const existing = await this.api.json<{ permissions?: DrivePermission[] }>({ method: "GET", idempotent: true, timeoutMs: META_TIMEOUT_MS,
      url: `${FILES_URL}/${encodeURIComponent(ref)}/permissions?supportsAllDrives=true&fields=${encodeURIComponent("permissions(id,emailAddress,role,type)")}` })
      .catch(error => {
        // Listing can be refused where sharing is allowed; fall through to creating the permission.
        if (isConnectorError(error) && error.code === "file_not_accessible") return { permissions: [] as DrivePermission[] };
        throw error;
      });
    const match = existing.permissions?.find(p => p.emailAddress?.toLowerCase() === email.toLowerCase()
      && ["owner", "organizer", "fileOrganizer", "writer"].includes(p.role ?? ""));
    if (match?.id) return { permissionId: match.id, created: false };
    const params = new URLSearchParams({ sendNotificationEmail: "false", supportsAllDrives: "true", fields: "id" });
    const created = await this.api.json<DrivePermission>({ method: "POST", idempotent: false, timeoutMs: META_TIMEOUT_MS,
      json: { type: "user", role: "writer", emailAddress: email },
      url: `${FILES_URL}/${encodeURIComponent(ref)}/permissions?${params.toString()}` });
    if (!created.id) throw new ConnectorError("upstream_error", "Google Drive did not confirm the sharing change.");
    return { permissionId: created.id, created: true };
  }

  async removePermission(ref: string, permissionId: string): Promise<void> {
    checkId(ref);
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(permissionId)) throw new ConnectorError("invalid_request", "That is not a valid permission id.");
    try {
      await this.api.empty({ method: "DELETE", idempotent: true, timeoutMs: META_TIMEOUT_MS,
        url: `${FILES_URL}/${encodeURIComponent(ref)}/permissions/${encodeURIComponent(permissionId)}?supportsAllDrives=true` });
    } catch (error) {
      if (isConnectorError(error) && error.code === "file_not_found") return; // already gone
      throw error;
    }
  }

  private bytes(url: string, options: { maxBytes?: number; signal?: AbortSignal }): Promise<Buffer> {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const tooLarge = () => new ConnectorError("file_too_large", `The file is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MB limit.`);
    return this.api.call({ method: "GET", idempotent: true, timeoutMs: TRANSFER_TIMEOUT_MS, signal: options.signal, url },
      (response, signal) => readBodyCapped(response, maxBytes, tooLarge, { callerSignal: options.signal, signal }));
  }
}

function checkId(id: string, what: "file" | "revision" = "file"): void {
  const pattern = what === "file" ? DRIVE_ID : /^[A-Za-z0-9_-]{1,256}$/;
  if (!pattern.test(id)) throw new ConnectorError("invalid_request", `That is not a valid Google Drive ${what} id.`);
}

function toState(file: DriveFileState, ref: string): EditableFileState {
  return {
    meta: {
      ref: file.id ?? ref,
      name: file.name ?? "Untitled",
      mimeType: file.mimeType ?? "application/octet-stream",
      sizeBytes: file.size !== undefined && Number.isFinite(Number(file.size)) ? Number(file.size) : null,
      modifiedAt: file.modifiedTime ?? null,
      revision: file.version ?? null,
      webUrl: file.webViewLink ?? null,
    },
    headRevisionId: file.headRevisionId ?? null,
    canEdit: file.capabilities?.canEdit === true,
    canShare: file.capabilities?.canShare === true,
  };
}

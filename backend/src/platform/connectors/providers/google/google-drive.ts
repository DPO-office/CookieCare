import { createHash, randomBytes } from "node:crypto";
import { ConnectorError } from "../../core/errors.js";
import type { AccessTokenProvider } from "../../core/provider.js";
import type { DocumentSink, DocumentSource, FetchedFile, FetchOptions, RemoteFileMeta, UploadFileInput } from "../../core/types.js";
import type { FetchLike } from "../../runtime/http.js";
import { fetchWithDeadline, readBodyCapped, readJson, retryAfterMs, withRetry } from "../../runtime/http.js";

const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const UPLOAD_FIELDS = "id,name,mimeType,size,modifiedTime,version,webViewLink";
const META_FIELDS = "id,name,mimeType,size,modifiedTime,version,webViewLink,trashed,shortcutDetails(targetId,targetMimeType)";

export const GOOGLE_DOC = "application/vnd.google-apps.document";
const GOOGLE_FOLDER = "application/vnd.google-apps.folder";
const GOOGLE_SHORTCUT = "application/vnd.google-apps.shortcut";
const GOOGLE_NATIVE_PREFIX = "application/vnd.google-apps.";
export const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Google-native formats we can export, and what to. Docs → .docx keeps headings, numbering and tables. */
const EXPORTS: Record<string, { mimeType: string; extension: string }> = {
  [GOOGLE_DOC]: { mimeType: DOCX, extension: ".docx" },
};

const EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  [DOCX]: ".docx",
  "application/msword": ".doc",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
};

/** Google refuses to export Docs larger than 10 MB; downloads of ordinary files are capped by the caller. */
export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const META_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 90_000;
export const DRIVE_ID = /^[A-Za-z0-9_-]{8,256}$/;

/** Types a search returns: what an import can read. Shortcuts and folders are left out. */
const SEARCHABLE_TYPES = [GOOGLE_DOC, "application/pdf", DOCX, "application/msword", "text/plain", "text/markdown"];
const SEARCH_FIELDS = "files(id,name,mimeType,size,modifiedTime,version,webViewLink)";

interface DriveFile {
  id?: string;
  name?: string;
  mimeType?: string;
  size?: string;
  modifiedTime?: string;
  version?: string;
  webViewLink?: string;
  trashed?: boolean;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
}

interface DriveErrorBody {
  error?: { code?: number; message?: string; errors?: Array<{ reason?: string }> };
}

export interface GoogleDriveSourceOptions {
  token: AccessTokenProvider;
  fetch: FetchLike;
  now?: () => number;
  /** Test hook for retry backoff. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Reads files the user has granted to this app (drive.file). Every call carries a deadline, retries idempotent
 * reads on rate limits and outages, and refreshes the access token once when Google answers 401.
 */
export class GoogleDriveSource implements DocumentSource {
  constructor(private readonly options: GoogleDriveSourceOptions) {}

  async getMeta(ref: string, options: { signal?: AbortSignal } = {}): Promise<RemoteFileMeta> {
    let file = await this.getFile(ref, options.signal);
    if (file.mimeType === GOOGLE_SHORTCUT) {
      const target = file.shortcutDetails?.targetId;
      if (!target) throw new ConnectorError("file_not_found", "This shortcut points to a file that no longer exists.");
      file = await this.getFile(target, options.signal);
    }
    if (file.mimeType === GOOGLE_FOLDER) {
      throw new ConnectorError("file_unsupported", `"${file.name ?? "This item"}" is a folder. Choose the files inside it instead.`);
    }
    return {
      ref: file.id ?? ref,
      name: file.name ?? "Untitled",
      mimeType: file.mimeType ?? "application/octet-stream",
      sizeBytes: file.size !== undefined && Number.isFinite(Number(file.size)) ? Number(file.size) : null,
      modifiedAt: file.modifiedTime ?? null,
      revision: file.version ?? null,
      webUrl: file.webViewLink ?? null,
    };
  }

  async search(query: string, options: { limit?: number; signal?: AbortSignal } = {}): Promise<RemoteFileMeta[]> {
    const words = searchWords(query);
    if (!words.length) return [];
    // Drive query strings escape backslashes and single quotes with a backslash.
    const escape = (word: string) => word.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const q = [...words.map(word => `name contains '${escape(word)}'`), "trashed = false",
      `(${SEARCHABLE_TYPES.map(type => `mimeType = '${type}'`).join(" or ")})`].join(" and ");
    const params = new URLSearchParams({
      q, fields: SEARCH_FIELDS, pageSize: String(Math.min(Math.max(options.limit ?? 10, 1), 25)), orderBy: "modifiedTime desc",
      spaces: "drive", supportsAllDrives: "true", includeItemsFromAllDrives: "true",
    });
    const body = await this.request(`${FILES_URL}?${params.toString()}`, META_TIMEOUT_MS, options.signal, null,
      (response, deadline) => readJson<{ files?: DriveFile[] }>(response, deadline));
    return (body.files ?? []).filter(file => file.id).map(file => ({
      ref: file.id!,
      name: file.name ?? "Untitled",
      mimeType: file.mimeType ?? "application/octet-stream",
      sizeBytes: file.size !== undefined && Number.isFinite(Number(file.size)) ? Number(file.size) : null,
      modifiedAt: file.modifiedTime ?? null,
      revision: file.version ?? null,
      webUrl: file.webViewLink ?? null,
    }));
  }

  async fetch(ref: string, options: FetchOptions = {}): Promise<FetchedFile> {
    const meta = options.knownMeta ?? await this.getMeta(ref, { signal: options.signal });
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const exportAs = EXPORTS[meta.mimeType];
    if (!exportAs && meta.mimeType.startsWith(GOOGLE_NATIVE_PREFIX)) {
      throw new ConnectorError("file_unsupported", `"${meta.name}" is a Google file type that cannot be imported yet. Google Docs, PDF and Word files are supported.`);
    }
    const deliveredType = exportAs?.mimeType ?? meta.mimeType;
    if (options.acceptMimeTypes && !options.acceptMimeTypes.includes(deliveredType)) {
      throw new ConnectorError("file_unsupported", `"${meta.name}" is not a supported file type. Google Docs, PDF, Word and text files are supported.`);
    }
    const tooLarge = () => new ConnectorError("file_too_large",
      `"${meta.name}" is larger than the ${Math.floor(maxBytes / (1024 * 1024))} MB limit.`);
    if (meta.sizeBytes !== null && meta.sizeBytes > maxBytes) throw tooLarge();

    const url = exportAs
      ? `${FILES_URL}/${encodeURIComponent(meta.ref)}/export?mimeType=${encodeURIComponent(exportAs.mimeType)}`
      : `${FILES_URL}/${encodeURIComponent(meta.ref)}?alt=media&supportsAllDrives=true`;
    const bytes = await this.request(url, DOWNLOAD_TIMEOUT_MS, options.signal, meta.name,
      (response, signal) => readBodyCapped(response, maxBytes, tooLarge, { callerSignal: options.signal, signal }));

    return {
      meta,
      bytes,
      mimeType: deliveredType,
      fileName: withExtension(meta.name, exportAs?.extension ?? EXTENSIONS[deliveredType] ?? ""),
      sha256: createHash("sha256").update(bytes).digest("hex"),
      exportedFrom: exportAs ? meta.mimeType : null,
      fetchedAt: new Date((this.options.now ?? Date.now)()).toISOString(),
    };
  }

  private async getFile(ref: string, signal?: AbortSignal): Promise<DriveFile> {
    if (!DRIVE_ID.test(ref)) throw new ConnectorError("invalid_request", "That is not a valid Google Drive file id.");
    const url = `${FILES_URL}/${encodeURIComponent(ref)}?fields=${encodeURIComponent(META_FIELDS)}&supportsAllDrives=true`;
    return this.request(url, META_TIMEOUT_MS, signal, null, (response, deadline) => readJson<DriveFile>(response, deadline));
  }

  /** One authorised GET with retry, a single token refresh on 401 and Drive error translation. */
  private async request<T>(url: string, timeoutMs: number, callerSignal: AbortSignal | undefined, fileName: string | null,
    read: (response: Response, signal: AbortSignal) => Promise<T>): Promise<T> {
    return withRetry(async () => {
      let token = await this.options.token();
      let { response, signal } = await this.send(url, token, timeoutMs, callerSignal);
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        token = await this.options.token({ rejected: token });
        ({ response, signal } = await this.send(url, token, timeoutMs, callerSignal));
        if (response.status === 401) {
          await response.body?.cancel().catch(() => undefined);
          throw new ConnectorError("reauth_required", "Google Drive refused this app's access. Please reconnect Google Drive.");
        }
      }
      if (!response.ok) throw await translateDriveError(response, signal, fileName);
      return read(response, signal);
    }, { attempts: 3, baseDelayMs: 500, signal: callerSignal, sleep: this.options.sleep });
  }

  private send(url: string, token: string, timeoutMs: number, signal?: AbortSignal) {
    return fetchWithDeadline(this.options.fetch, url, { method: "GET", headers: { authorization: `Bearer ${token}` } },
      { timeoutMs, signal });
  }
}

/**
 * Creates new files in the user's Google Drive (drive.file allows creating and converting files this app owns).
 * Never retries non-idempotent POSTs on 5xx; refreshes once on 401.
 */
export class GoogleDriveSink implements DocumentSink {
  constructor(private readonly options: GoogleDriveSourceOptions) {}

  async upload(input: UploadFileInput): Promise<RemoteFileMeta> {
    const cleanName = input.name.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, " ").trim() || "Untitled";
    if (!input.bytes || input.bytes.length === 0) {
      throw new ConnectorError("invalid_request", "Cannot upload an empty file to Google Drive.");
    }
    if (input.bytes.length > DEFAULT_MAX_BYTES) {
      throw new ConnectorError("file_too_large", `"${cleanName}" is larger than the ${Math.floor(DEFAULT_MAX_BYTES / (1024 * 1024))} MB upload limit.`);
    }
    if (input.folderId && !DRIVE_ID.test(input.folderId)) {
      throw new ConnectorError("invalid_request", "That is not a valid Google Drive folder id.");
    }

    const boundary = `lora_drive_${randomBytes(12).toString("hex")}`;
    const metadata: Record<string, unknown> = {
      name: cleanName,
      ...(input.convertToNative ? { mimeType: GOOGLE_DOC } : {}),
      ...(input.folderId ? { parents: [input.folderId] } : {}),
    };
    const head = Buffer.from(
      `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${input.mimeType}\r\n\r\n`,
      "utf8",
    );
    const tail = Buffer.from(`\r\n--${boundary}--`, "utf8");
    const body = Buffer.concat([head, input.bytes, tail]);

    const params = new URLSearchParams({
      uploadType: "multipart",
      supportsAllDrives: "true",
      fields: UPLOAD_FIELDS,
    });
    const url = `${UPLOAD_URL}?${params.toString()}`;

    const postOnce = (token: string) =>
      fetchWithDeadline(this.options.fetch, url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": `multipart/related; boundary=${boundary}`,
        },
        body,
      }, { timeoutMs: DOWNLOAD_TIMEOUT_MS, signal: input.signal });

    let token = await this.options.token();
    let { response, signal } = await postOnce(token);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      token = await this.options.token({ rejected: token });
      ({ response, signal } = await postOnce(token));
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectorError("reauth_required", "Google Drive refused this app's access. Please reconnect Google Drive.");
      }
    }
    if (!response.ok) throw await translateDriveError(response, signal, cleanName);
    const created = await readJson<DriveFile>(response, signal);
    if (!created.id) {
      throw new ConnectorError("upstream_error", "Google Drive did not return an id for the uploaded file.");
    }
    return {
      ref: created.id,
      name: created.name ?? cleanName,
      mimeType: created.mimeType ?? (input.convertToNative ? GOOGLE_DOC : input.mimeType),
      sizeBytes: created.size !== undefined && Number.isFinite(Number(created.size)) ? Number(created.size) : input.bytes.length,
      modifiedAt: created.modifiedTime ?? null,
      revision: created.version ?? null,
      webUrl: created.webViewLink ?? `https://drive.google.com/file/d/${encodeURIComponent(created.id)}/view`,
    };
  }
}

export async function translateDriveError(response: Response, signal: AbortSignal, fileName: string | null): Promise<ConnectorError> {
  let reason = "";
  try {
    const body = await readJson<DriveErrorBody>(response, signal);
    reason = body.error?.errors?.[0]?.reason ?? "";
  } catch {
    // An unreadable error body still maps by status below.
  }
  const subject = fileName ? `"${fileName}"` : "This file";
  const status = response.status;
  if (status === 404) {
    return new ConnectorError("file_not_found",
      `${subject} was not found, or this app has not been given access to it. Choose it again from the Google Drive picker.`);
  }
  if (status === 429 || reason === "userRateLimitExceeded" || reason === "rateLimitExceeded") {
    return new ConnectorError("upstream_rate_limited", "Google Drive is limiting requests right now. Please try again shortly.",
      { details: { retryAfterMs: retryAfterMs(response) } });
  }
  if (reason === "exportSizeLimitExceeded") {
    return new ConnectorError("file_too_large", `${subject} is too large for Google to export (the limit is 10 MB).`);
  }
  if (reason === "fileNotDownloadable" || reason === "cannotExportFile") {
    return new ConnectorError("file_unsupported", `${subject} cannot be downloaded from Google Drive.`);
  }
  if (status === 403) {
    return new ConnectorError("file_not_accessible",
      `${subject} cannot be read with the access you gave this app. Choose it again from the Google Drive picker.`,
      { details: reason ? { reason } : undefined });
  }
  if (status >= 500) return new ConnectorError("upstream_unavailable", "Google Drive is unavailable right now. Please try again.");
  return new ConnectorError("upstream_error", "Google Drive returned an unexpected error.",
    { cause: new Error(`drive: HTTP ${status} ${reason}`.trim()) });
}

/** The words of a file name as a user writes it ("the Vendor_MSA 2026.docx" → vendor, msa, 2026). */
export function searchWords(query: string): string[] {
  const cleaned = query.toLowerCase().replace(/\.(pdf|docx?|txt|md)\b/g, " ");
  const words = cleaned.split(/[^\p{L}\p{N}]+/u).filter(word => word.length >= 2);
  return [...new Set(words)].slice(0, 6);
}

function withExtension(name: string, extension: string): string {
  const clean = name.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, " ").trim() || "Untitled";
  if (!extension || clean.toLowerCase().endsWith(extension)) return clean;
  return `${clean}${extension}`;
}

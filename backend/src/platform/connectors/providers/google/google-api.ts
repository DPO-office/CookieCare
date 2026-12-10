import { ConnectorError } from "../../core/errors.js";
import type { AccessTokenProvider } from "../../core/provider.js";
import type { FetchLike } from "../../runtime/http.js";
import { fetchWithDeadline, readJson, retryAfterMs, withRetry } from "../../runtime/http.js";

export interface GoogleCall {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  url: string;
  /** JSON body (sent as application/json). */
  json?: unknown;
  /** Raw body with its content type. */
  raw?: { bytes: Buffer; contentType: string };
  timeoutMs: number;
  signal?: AbortSignal;
  /** Safe to repeat: rate limits and outages are retried. Writes are never retried. */
  idempotent: boolean;
  /** The file's name for error messages, when known. */
  fileName?: string | null;
}

export interface GoogleApiOptions {
  token: AccessTokenProvider;
  fetch: FetchLike;
  /** Shown when Google still answers 401 after a token refresh. */
  refusedMessage: string;
  sleep?: (ms: number) => Promise<void>;
}

interface GoogleErrorBody {
  error?: { code?: number; message?: string; status?: string; errors?: Array<{ reason?: string; message?: string }> };
}

/**
 * One authorised Google API exchange: a deadline over the whole call, one token refresh on 401, retries only for
 * idempotent calls, and Google's error body translated into a ConnectorError whose details carry Google's reason code.
 */
export class GoogleApi {
  constructor(private readonly options: GoogleApiOptions) {}

  async call<T>(call: GoogleCall, read: (response: Response, signal: AbortSignal) => Promise<T>): Promise<T> {
    const once = async () => {
      let token = await this.options.token();
      let { response, signal } = await this.send(call, token);
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        token = await this.options.token({ rejected: token });
        ({ response, signal } = await this.send(call, token));
        if (response.status === 401) {
          await response.body?.cancel().catch(() => undefined);
          throw new ConnectorError("reauth_required", this.options.refusedMessage);
        }
      }
      if (!response.ok) throw await translateGoogleError(response, signal, call.fileName ?? null);
      return read(response, signal);
    };
    if (!call.idempotent) return once();
    return withRetry(once, { attempts: 3, baseDelayMs: 500, signal: call.signal, sleep: this.options.sleep });
  }

  json<T>(call: GoogleCall): Promise<T> {
    return this.call(call, (response, signal) => readJson<T>(response, signal));
  }

  /** For calls whose answer has no body worth reading (DELETE). */
  async empty(call: GoogleCall): Promise<void> {
    await this.call(call, async response => { await response.body?.cancel().catch(() => undefined); });
  }

  private send(call: GoogleCall, token: string) {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    let body: RequestInit["body"] | undefined;
    if (call.json !== undefined) {
      headers["content-type"] = "application/json; charset=UTF-8";
      body = JSON.stringify(call.json);
    } else if (call.raw) {
      headers["content-type"] = call.raw.contentType;
      body = new Uint8Array(call.raw.bytes);
    }
    return fetchWithDeadline(this.options.fetch, call.url, { method: call.method, headers, body },
      { timeoutMs: call.timeoutMs, signal: call.signal });
  }
}

/** Google's reasons for "you may look but not change this". */
const NO_EDIT_REASONS = new Set(["insufficientFilePermissions", "insufficientPermissions", "appNotAuthorizedToFile"]);
/** Google's reasons for "your organisation does not allow sharing this file with that account". */
export const SHARING_BLOCKED_REASONS = new Set(["shareOutNotPermitted", "shareInNotPermitted", "cannotShareTeamDriveWithNonGoogleAccounts",
  "publishOutNotPermitted", "invalidSharingRequest", "teamDrivesSharingRestrictionNotAllowed", "sharingRateLimitExceeded"]);

export async function translateGoogleError(response: Response, signal: AbortSignal, fileName: string | null): Promise<ConnectorError> {
  let body: GoogleErrorBody = {};
  try {
    body = await readJson<GoogleErrorBody>(response, signal);
  } catch {
    // An unreadable error body still maps by status below.
  }
  const status = response.status;
  const reason = body.error?.errors?.[0]?.reason ?? "";
  const googleStatus = body.error?.status ?? "";
  const message = body.error?.message ?? "";
  const details = { reason: reason || null, googleStatus: googleStatus || null, httpStatus: status };
  const subject = fileName ? `"${fileName}"` : "This file";
  const object = fileName ? `"${fileName}"` : "this file";

  if (status === 404) {
    return new ConnectorError("file_not_found",
      `${subject} was not found, or this app has not been given access to it. Choose it again from the Google Drive picker.`, { details });
  }
  if (status === 429 || reason === "userRateLimitExceeded" || reason === "rateLimitExceeded" || googleStatus === "RESOURCE_EXHAUSTED") {
    return new ConnectorError("upstream_rate_limited", "Google is limiting requests right now. Please try again shortly.",
      { details: { ...details, retryAfterMs: retryAfterMs(response) } });
  }
  // Docs: writeControl.requiredRevisionId no longer matches. Drive: a precondition on the revision failed.
  if (status === 412 || googleStatus === "FAILED_PRECONDITION" || (status === 400 && /revision/i.test(message))) {
    return new ConnectorError("conflict", `${subject} was changed in Google Drive while LORA was working on it. Nothing was changed; please try again.`,
      { details });
  }
  if (status === 403 && SHARING_BLOCKED_REASONS.has(reason)) {
    return new ConnectorError("policy_denied", `Your Google Workspace settings do not allow sharing ${object} with LORA's account. Ask your administrator to allow it.`,
      { details });
  }
  if (status === 403 && NO_EDIT_REASONS.has(reason)) {
    return new ConnectorError("file_not_accessible", `You can open ${object} but not edit it in Google Drive.`,
      { details });
  }
  if (status === 403) {
    return new ConnectorError("file_not_accessible", `${subject} cannot be changed with the access this app has.`, { details });
  }
  if (status >= 500) return new ConnectorError("upstream_unavailable", "Google is unavailable right now. Please try again.", { details });
  return new ConnectorError("upstream_error", "Google returned an unexpected error.",
    { details, cause: new Error(`google: HTTP ${status} ${googleStatus} ${reason}`.trim()) });
}

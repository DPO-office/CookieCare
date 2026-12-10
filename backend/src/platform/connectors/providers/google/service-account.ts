import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { ConnectorError } from "../../core/errors.js";
import type { AccessTokenProvider } from "../../core/provider.js";
import type { FetchLike } from "../../runtime/http.js";
import { fetchWithDeadline, readJson } from "../../runtime/http.js";

/** Google's token endpoint. Fixed here: a signed assertion is never sent anywhere a key file names. */
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_TIMEOUT_MS = 15_000;
/** Refresh this long before Google's expiry. */
const EARLY_REFRESH_MS = 2 * 60_000;

export interface ServiceAccountKey {
  clientEmail: string;
  privateKeyId: string | null;
  privateKey: KeyObject;
}

/**
 * Parses a Google service-account JSON key, given as the JSON itself or base64 of it. Throws an Error whose message
 * never contains any part of the key.
 */
export function parseServiceAccountKey(value: string): ServiceAccountKey {
  const trimmed = value.trim();
  let json: unknown;
  try {
    json = JSON.parse(trimmed.startsWith("{") ? trimmed : Buffer.from(trimmed, "base64").toString("utf8"));
  } catch {
    throw new Error("is not a service-account JSON key (or base64 of one)");
  }
  const key = json as { type?: unknown; client_email?: unknown; private_key?: unknown; private_key_id?: unknown };
  if (key.type !== "service_account") throw new Error("is not a service-account key (type must be service_account)");
  if (typeof key.client_email !== "string" || !/^[^@\s]+@[^@\s]+\.iam\.gserviceaccount\.com$/.test(key.client_email)) {
    throw new Error("has no valid client_email");
  }
  if (typeof key.private_key !== "string") throw new Error("has no private_key");
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(key.private_key);
  } catch {
    throw new Error("has a private_key that cannot be read");
  }
  if (privateKey.asymmetricKeyType !== "rsa") throw new Error("has a private_key that is not an RSA key");
  return { clientEmail: key.client_email, privateKeyId: typeof key.private_key_id === "string" ? key.private_key_id : null, privateKey };
}

const base64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

/**
 * Access tokens for a service account (OAuth 2.0 JWT bearer grant, RFC 7523), cached until shortly before expiry with
 * one refresh in flight at a time. The account acts as itself: it can only reach files shared with it.
 */
export class ServiceAccountTokens {
  private cached: { token: string; expiresAt: number } | null = null;
  private inFlight: Promise<string> | null = null;

  constructor(private readonly options: { key: ServiceAccountKey; scopes: readonly string[]; fetch: FetchLike; now?: () => number }) {}

  get email(): string {
    return this.options.key.clientEmail;
  }

  readonly provider: AccessTokenProvider = async (request = {}) => {
    const now = this.now();
    const usable = this.cached && this.cached.expiresAt - EARLY_REFRESH_MS > now && this.cached.token !== request.rejected;
    if (usable) return this.cached!.token;
    this.inFlight ??= this.fetchToken().finally(() => { this.inFlight = null; });
    return this.inFlight;
  };

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private assertion(): string {
    const issuedAt = Math.floor(this.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", ...(this.options.key.privateKeyId ? { kid: this.options.key.privateKeyId } : {}) };
    const claims = { iss: this.options.key.clientEmail, scope: this.options.scopes.join(" "), aud: TOKEN_URL, iat: issuedAt, exp: issuedAt + 3600 };
    const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(this.options.key.privateKey);
    return `${unsigned}.${base64url(signature)}`;
  }

  private async fetchToken(): Promise<string> {
    const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: this.assertion() });
    const { response, signal } = await fetchWithDeadline(this.options.fetch, TOKEN_URL,
      { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() }, { timeoutMs: TOKEN_TIMEOUT_MS });
    const json = await readJson<{ access_token?: string; expires_in?: number; error?: string }>(response, signal);
    if (!response.ok || !json.access_token) {
      // invalid_grant here means the key was deleted or disabled in Google Cloud: an operator problem, not the user's.
      throw new ConnectorError("connector_unavailable", "LORA's Google account could not sign in. An administrator needs to check its key.",
        { details: { reason: json.error ?? null, httpStatus: response.status } });
    }
    const lifetime = Number.isFinite(json.expires_in) ? json.expires_in! * 1000 : 3600_000;
    this.cached = { token: json.access_token, expiresAt: this.now() + lifetime };
    return json.access_token;
  }
}

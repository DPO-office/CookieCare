import { ConnectorError } from "../../core/errors.js";
import type { AuthorizationRequest, OAuthAccount, OAuthProvider } from "../../core/provider.js";
import type { TokenSet } from "../../core/types.js";
import type { FetchLike } from "../../runtime/http.js";
import { fetchWithDeadline, readJson, retryAfterMs } from "../../runtime/http.js";

export const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const DRIVE_FULL_SCOPE = "https://www.googleapis.com/auth/drive";

/**
 * How much of a user's Drive the app may use:
 * - "picked" (drive.file): only files the user picks in the Google Picker, or files the app created. Non-sensitive:
 *   no Google security assessment needed.
 * - "full" (drive): every file the user can open, found by name and editable. A RESTRICTED scope: fine for an
 *   Internal Workspace app or a Testing-mode app with test users; a public app needs Google verification and a
 *   yearly third-party security assessment first.
 */
export type DriveAccess = "picked" | "full";

export const driveScope = (access: DriveAccess) => access === "full" ? DRIVE_FULL_SCOPE : DRIVE_FILE_SCOPE;

/** Kept for callers of the default ("picked") scope set. */
export const GOOGLE_DRIVE_SCOPES = ["openid", "email", DRIVE_FILE_SCOPE] as const;

const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const TIMEOUT_MS = 15_000;
const CLOCK_SKEW_MS = 5 * 60_000;

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

export interface GoogleOAuthOptions {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetch: FetchLike;
  now?: () => number;
  /** Default "picked". */
  access?: DriveAccess;
}

export class GoogleOAuth implements OAuthProvider {
  readonly requiredScopes: readonly string[];
  private readonly scopes: readonly string[];
  private readonly now: () => number;

  constructor(private readonly options: GoogleOAuthOptions) {
    this.now = options.now ?? Date.now;
    const scope = driveScope(options.access ?? "picked");
    this.requiredScopes = [scope];
    this.scopes = ["openid", "email", scope];
  }

  authorizationUrl(request: AuthorizationRequest): string {
    const params = new URLSearchParams({
      client_id: this.options.clientId,
      redirect_uri: this.options.redirectUri,
      response_type: "code",
      scope: this.scopes.join(" "),
      // offline + consent: Google issues a refresh token only on a consent screen, so ask for it every time.
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state: request.state,
      code_challenge: request.codeChallenge,
      code_challenge_method: "S256",
    });
    if (request.loginHint) params.set("login_hint", request.loginHint);
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<{ tokens: TokenSet; account: OAuthAccount }> {
    const body = await this.tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
      redirect_uri: this.options.redirectUri,
    }, "exchange");
    if (!body.refresh_token) {
      throw new ConnectorError("upstream_error", "Google did not grant offline access. Please try connecting again.");
    }
    const tokens = this.toTokenSet(body, body.refresh_token);
    return { tokens, account: this.accountFromIdToken(body.id_token) };
  }

  async refresh(refreshToken: string): Promise<TokenSet> {
    const body = await this.tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken }, "refresh");
    return this.toTokenSet(body, body.refresh_token ?? null);
  }

  async revoke(token: string): Promise<void> {
    const { response } = await fetchWithDeadline(this.options.fetch, GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    }, { timeoutMs: TIMEOUT_MS });
    await response.body?.cancel().catch(() => undefined);
    // 400 invalid_token = already revoked or expired: the goal is reached either way.
    if (!response.ok && response.status !== 400) {
      throw new ConnectorError("upstream_error", "Google did not confirm that access was revoked.");
    }
  }

  private async tokenRequest(params: Record<string, string>, purpose: "exchange" | "refresh"): Promise<GoogleTokenResponse> {
    const { response, signal } = await fetchWithDeadline(this.options.fetch, GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...params, client_id: this.options.clientId, client_secret: this.options.clientSecret }).toString(),
    }, { timeoutMs: TIMEOUT_MS });
    const body = await readJson<GoogleTokenResponse>(response, signal);
    if (response.ok && body.access_token) return body;

    if (response.status === 429) {
      throw new ConnectorError("upstream_rate_limited", "Google is limiting requests right now. Please try again shortly.",
        { details: { retryAfterMs: retryAfterMs(response) } });
    }
    if (response.status >= 500) throw new ConnectorError("upstream_unavailable", "Google sign-in is unavailable right now.");
    if (body.error === "invalid_grant") {
      throw purpose === "refresh"
        ? new ConnectorError("reauth_required", "Google Drive access has expired or was removed. Please reconnect.")
        : new ConnectorError("oauth_state_invalid", "This Google sign-in has expired. Please start connecting again.");
    }
    if (body.error === "invalid_client" || body.error === "unauthorized_client") {
      // A deployment problem (wrong client id/secret), not something the user can fix.
      throw new ConnectorError("connector_unavailable", "Google Drive is not set up correctly on this server.",
        { cause: new Error(`google token endpoint: ${body.error}`) });
    }
    throw new ConnectorError("upstream_error", "Google sign-in failed. Please try again.",
      { cause: new Error(`google token endpoint: HTTP ${response.status} ${body.error ?? ""}`.trim()) });
  }

  private toTokenSet(body: GoogleTokenResponse, refreshToken: string | null): TokenSet {
    const expiresIn = Number(body.expires_in);
    return {
      accessToken: body.access_token!,
      refreshToken,
      expiresAt: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
      scopes: (body.scope ?? "").split(/\s+/).filter(Boolean),
      tokenType: body.token_type ?? "Bearer",
    };
  }

  /**
   * Reads the account from the ID token. The token came straight from Google's token endpoint over TLS in this
   * back-channel exchange, so per OpenID Connect Core §3.1.3.7 (6) TLS server validation stands in for checking the
   * signature; the issuer, audience and expiry are still checked.
   */
  private accountFromIdToken(idToken: string | undefined): OAuthAccount {
    const invalid = () => new ConnectorError("upstream_error", "Google sign-in returned an unexpected identity. Please try again.");
    if (!idToken) throw invalid();
    const segments = idToken.split(".");
    if (segments.length !== 3) throw invalid();
    let claims: { iss?: string; aud?: string | string[]; exp?: number; sub?: string; email?: string; email_verified?: boolean | string };
    try {
      claims = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
    } catch {
      throw invalid();
    }
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!claims.iss || !GOOGLE_ISSUERS.has(claims.iss)) throw invalid();
    if (!audiences.includes(this.options.clientId)) throw invalid();
    if (typeof claims.exp !== "number" || claims.exp * 1000 + CLOCK_SKEW_MS < this.now()) throw invalid();
    if (!claims.sub || typeof claims.sub !== "string") throw invalid();
    const verified = claims.email_verified === true || claims.email_verified === "true";
    return { id: claims.sub, label: verified && typeof claims.email === "string" ? claims.email : null };
  }
}

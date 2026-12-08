import { ConnectorError } from "../core/errors.js";
import type { AuthorizationRequest, OAuthAccount, OAuthProvider } from "../core/provider.js";
import type { TokenSet } from "../core/types.js";
import type { SecretBox } from "../crypto/secret-box.js";
import type { FetchLike } from "../runtime/http.js";
import { fetchWithDeadline, readJson, retryAfterMs } from "../runtime/http.js";
import type { McpServerRecord, McpServerStore } from "./server-store.js";

/** The parts of RFC 8414 authorization server metadata the flow uses. */
export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
}

export interface McpAuthInfo {
  /** The RFC 8707 resource indicator sent with every authorization and token request. */
  resource: string;
  metadata: AuthServerMetadata;
  scopes: string[];
}

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

const TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 60 * 60_000;

/**
 * Finds where to sign in for an MCP server, as the MCP authorization spec describes:
 *  1. Protected resource metadata (RFC 9728) at the server's well-known URL, or via the WWW-Authenticate header of an
 *     unauthenticated request; it names the authorization server.
 *  2. That server's metadata (RFC 8414, then OpenID discovery), with path-aware well-known URLs.
 *  3. Servers from before protected resource metadata: the MCP server's own origin is the authorization server.
 * PKCE with S256 must be supported.
 */
export async function discoverMcpAuth(serverUrl: string, fetchImpl: FetchLike, configuredScopes: string[] = []): Promise<McpAuthInfo> {
  const server = new URL(serverUrl);
  const prm = await findProtectedResourceMetadata(server, fetchImpl);
  const issuer = prm?.authorization_servers?.[0] ?? server.origin;
  const metadata = await findAuthServerMetadata(new URL(issuer), fetchImpl)
    ?? (prm ? null : legacyEndpoints(server));
  if (!metadata) {
    throw new ConnectorError("connector_unavailable", "This app's sign-in server could not be found. Ask your administrator to check its address.");
  }
  if (metadata.code_challenge_methods_supported && !metadata.code_challenge_methods_supported.includes("S256")) {
    throw new ConnectorError("connector_unavailable", "This app's sign-in server does not support secure (PKCE S256) sign-in.");
  }
  return { resource: prm?.resource ?? canonicalResource(server), metadata,
    scopes: configuredScopes.length ? configuredScopes : prm?.scopes_supported ?? [] };
}

function canonicalResource(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = "";
  return copy.href.replace(/\/$/, "");
}

async function getJson<T>(fetchImpl: FetchLike, url: string): Promise<T | null> {
  try {
    const { response, signal } = await fetchWithDeadline(fetchImpl, url, { method: "GET", headers: { accept: "application/json" } },
      { timeoutMs: TIMEOUT_MS });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return await readJson<T>(response, signal);
  } catch {
    return null;
  }
}

async function findProtectedResourceMetadata(server: URL, fetchImpl: FetchLike): Promise<ProtectedResourceMetadata | null> {
  const path = server.pathname.replace(/\/$/, "");
  const candidates = [
    ...(path ? [`${server.origin}/.well-known/oauth-protected-resource${path}`] : []),
    `${server.origin}/.well-known/oauth-protected-resource`,
  ];
  for (const url of candidates) {
    const found = await getJson<ProtectedResourceMetadata>(fetchImpl, url);
    if (found?.authorization_servers?.length) return found;
  }
  // The header route: an unauthenticated MCP request answers 401 with resource_metadata="...".
  try {
    const { response } = await fetchWithDeadline(fetchImpl, server.href, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lora", version: "1.0.0" } } }),
    }, { timeoutMs: TIMEOUT_MS });
    await response.body?.cancel().catch(() => undefined);
    const header = response.headers.get("www-authenticate") ?? "";
    const match = /resource_metadata="([^"]+)"/i.exec(header);
    if (response.status === 401 && match) {
      const found = await getJson<ProtectedResourceMetadata>(fetchImpl, new URL(match[1]!, server).href);
      if (found?.authorization_servers?.length) return found;
    }
  } catch {
    // Unreachable here means unreachable for sign-in too; the next step reports it.
  }
  return null;
}

async function findAuthServerMetadata(issuer: URL, fetchImpl: FetchLike): Promise<AuthServerMetadata | null> {
  const path = issuer.pathname.replace(/\/$/, "");
  const candidates = path
    ? [`${issuer.origin}/.well-known/oauth-authorization-server${path}`, `${issuer.origin}/.well-known/openid-configuration${path}`,
      `${issuer.origin}${path}/.well-known/openid-configuration`]
    : [`${issuer.origin}/.well-known/oauth-authorization-server`, `${issuer.origin}/.well-known/openid-configuration`];
  for (const url of candidates) {
    const found = await getJson<AuthServerMetadata>(fetchImpl, url);
    if (found?.authorization_endpoint && found.token_endpoint) return { ...found, issuer: found.issuer ?? issuer.href };
  }
  return null;
}

function legacyEndpoints(server: URL): AuthServerMetadata {
  return { issuer: server.origin, authorization_endpoint: `${server.origin}/authorize`, token_endpoint: `${server.origin}/token`,
    registration_endpoint: `${server.origin}/register` };
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  id_token?: string;
  error?: string;
}

interface ClientCredentials {
  clientId: string;
  clientSecret: string | null;
  authMethod: "none" | "client_secret_post" | "client_secret_basic";
}

export interface McpOAuthOptions {
  server: McpServerRecord;
  redirectUri: string;
  fetch: FetchLike;
  store: McpServerStore;
  box: SecretBox;
  now?: () => number;
}

/**
 * OAuth 2.1 authorization code + PKCE against an MCP server's authorization server, with the RFC 8707 resource
 * indicator. The app registers itself once per server (RFC 7591) unless the administrator gave a client id.
 */
export class McpOAuth implements OAuthProvider {
  readonly requiredScopes: readonly string[] = [];
  private discovered: { at: number; info: McpAuthInfo } | null = null;
  private readonly now: () => number;

  constructor(private readonly options: McpOAuthOptions) {
    this.now = options.now ?? Date.now;
  }

  async authorizationUrl(request: AuthorizationRequest): Promise<string> {
    const info = await this.info();
    const client = await this.client(info);
    const url = new URL(info.metadata.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", this.options.redirectUri);
    url.searchParams.set("state", request.state);
    url.searchParams.set("code_challenge", request.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("resource", info.resource);
    if (info.scopes.length) url.searchParams.set("scope", info.scopes.join(" "));
    if (request.loginHint) url.searchParams.set("login_hint", request.loginHint);
    return url.href;
  }

  async exchangeCode(code: string, codeVerifier: string): Promise<{ tokens: TokenSet; account: OAuthAccount }> {
    const info = await this.info();
    const body = await this.tokenRequest(info, { grant_type: "authorization_code", code, code_verifier: codeVerifier,
      redirect_uri: this.options.redirectUri }, "exchange");
    return { tokens: this.toTokenSet(body, body.refresh_token ?? null), account: accountOf(body.id_token) };
  }

  async refresh(refreshToken: string): Promise<TokenSet> {
    const info = await this.info();
    const body = await this.tokenRequest(info, { grant_type: "refresh_token", refresh_token: refreshToken }, "refresh");
    return this.toTokenSet(body, body.refresh_token ?? null);
  }

  async revoke(token: string): Promise<void> {
    const info = await this.info().catch(() => null);
    const endpoint = info?.metadata.revocation_endpoint;
    if (!info || !endpoint) return; // Not every server offers revocation; the local credential is deleted regardless.
    const client = await this.client(info);
    const { headers, params } = clientAuth(client, { token });
    const { response } = await fetchWithDeadline(this.options.fetch, endpoint, { method: "POST", headers,
      body: new URLSearchParams(params).toString() }, { timeoutMs: TIMEOUT_MS });
    await response.body?.cancel().catch(() => undefined);
  }

  private async info(): Promise<McpAuthInfo> {
    if (this.discovered && this.now() - this.discovered.at < DISCOVERY_TTL_MS) return this.discovered.info;
    const info = await discoverMcpAuth(this.options.server.url, this.options.fetch, this.options.server.scopes);
    this.discovered = { at: this.now(), info };
    return info;
  }

  private async client(info: McpAuthInfo): Promise<ClientCredentials> {
    const { server, box, store, redirectUri } = this.options;
    if (server.oauthClientId) {
      const secret = server.sealedClientSecret ? box.open(server.sealedClientSecret, `mcp-server-secret:${server.id}`) : null;
      return { clientId: server.oauthClientId, clientSecret: secret, authMethod: pickAuthMethod(info.metadata, !!secret) };
    }
    const issuer = info.metadata.issuer;
    const saved = await store.getClient(server.id, issuer, redirectUri);
    if (saved) {
      return { clientId: saved.clientId, authMethod: saved.authMethod as ClientCredentials["authMethod"],
        clientSecret: saved.sealedClientSecret ? box.open(saved.sealedClientSecret, `mcp-client:${server.id}:${issuer}`) : null };
    }
    if (!info.metadata.registration_endpoint) {
      throw new ConnectorError("connector_unavailable",
        `${server.name} needs an OAuth client id. Ask your administrator to add one in the app's settings.`);
    }
    const { response, signal } = await fetchWithDeadline(this.options.fetch, info.metadata.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_name: "LORA", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"], token_endpoint_auth_method: "none" }),
    }, { timeoutMs: TIMEOUT_MS });
    const registered = await readJson<{ client_id?: string; client_secret?: string; token_endpoint_auth_method?: string }>(response, signal);
    if (!response.ok || !registered.client_id) {
      throw new ConnectorError("connector_unavailable", `${server.name} did not accept this app's registration. Ask your administrator.`,
        { cause: new Error(`registration: HTTP ${response.status}`) });
    }
    const method = (registered.token_endpoint_auth_method ?? (registered.client_secret ? "client_secret_basic" : "none")) as ClientCredentials["authMethod"];
    const credentials: ClientCredentials = { clientId: registered.client_id, clientSecret: registered.client_secret ?? null,
      authMethod: ["none", "client_secret_post", "client_secret_basic"].includes(method) ? method : "client_secret_basic" };
    await store.saveClient(server.id, issuer, redirectUri, { clientId: credentials.clientId, authMethod: credentials.authMethod,
      sealedClientSecret: credentials.clientSecret ? box.seal(credentials.clientSecret, `mcp-client:${server.id}:${issuer}`) : null });
    return credentials;
  }

  private async tokenRequest(info: McpAuthInfo, params: Record<string, string>, purpose: "exchange" | "refresh"): Promise<TokenResponse> {
    const client = await this.client(info);
    const auth = clientAuth(client, { ...params, resource: info.resource });
    const { response, signal } = await fetchWithDeadline(this.options.fetch, info.metadata.token_endpoint, {
      method: "POST", headers: { ...auth.headers, accept: "application/json" }, body: new URLSearchParams(auth.params).toString(),
    }, { timeoutMs: 15_000 });
    const body = await readJson<TokenResponse>(response, signal);
    if (response.ok && body.access_token) return body;
    const name = this.options.server.name;
    if (response.status === 429) {
      throw new ConnectorError("upstream_rate_limited", `${name} is limiting requests. Please try again shortly.`,
        { details: { retryAfterMs: retryAfterMs(response) } });
    }
    if (response.status >= 500) throw new ConnectorError("upstream_unavailable", `${name} sign-in is unavailable right now.`);
    if (body.error === "invalid_grant") {
      throw purpose === "refresh"
        ? new ConnectorError("reauth_required", `Access to ${name} has expired or was removed. Please reconnect.`)
        : new ConnectorError("oauth_state_invalid", `This ${name} sign-in has expired. Please start connecting again.`);
    }
    throw new ConnectorError("upstream_error", `${name} sign-in failed. Please try again.`,
      { cause: new Error(`mcp token endpoint: HTTP ${response.status} ${body.error ?? ""}`.trim()) });
  }

  private toTokenSet(body: TokenResponse, refreshToken: string | null): TokenSet {
    const expiresIn = Number(body.expires_in);
    return {
      accessToken: body.access_token!,
      refreshToken,
      expiresAt: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
      scopes: (body.scope ?? "").split(/\s+/).filter(Boolean),
      tokenType: body.token_type ?? "Bearer",
    };
  }
}

function pickAuthMethod(metadata: AuthServerMetadata, hasSecret: boolean): ClientCredentials["authMethod"] {
  if (!hasSecret) return "none";
  const supported = metadata.token_endpoint_auth_methods_supported;
  return supported?.includes("client_secret_post") && !supported.includes("client_secret_basic") ? "client_secret_post" : "client_secret_basic";
}

function clientAuth(client: ClientCredentials, params: Record<string, string>): { headers: Record<string, string>; params: Record<string, string> } {
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (client.authMethod === "client_secret_basic" && client.clientSecret) {
    const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
    headers.authorization = `Basic ${Buffer.from(`${encode(client.clientId)}:${encode(client.clientSecret)}`).toString("base64")}`;
    return { headers, params };
  }
  return { headers, params: { ...params, client_id: client.clientId,
    ...(client.authMethod === "client_secret_post" && client.clientSecret ? { client_secret: client.clientSecret } : {}) } };
}

/**
 * The account behind a sign-in. MCP servers rarely return an ID token; without one, each user has a single
 * connection per app ("default"), and reconnecting replaces it.
 */
function accountOf(idToken: string | undefined): OAuthAccount {
  if (idToken) {
    try {
      const claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: string; email?: string };
      if (typeof claims.sub === "string" && claims.sub) return { id: claims.sub, label: typeof claims.email === "string" ? claims.email : null };
    } catch {
      // Not a JWT: fall through.
    }
  }
  return { id: "default", label: null };
}

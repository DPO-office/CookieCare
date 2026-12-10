import type { AgentDocumentEditor, ConnectorId, DocumentEditor, DocumentSink, DocumentSource, TokenSet, ToolInfo, ToolSource }
  from "./types.js";

/** The provider account a sign-in resolved to. */
export interface OAuthAccount {
  /** Stable id at the provider (never an email, which can change). */
  id: string;
  label: string | null;
}

export interface AuthorizationRequest {
  state: string;
  codeChallenge: string;
  /** Pre-selects the account when reconnecting. */
  loginHint: string | null;
}

/**
 * One provider's OAuth 2.0 authorization-code flow with PKCE. Implementations translate provider failures into
 * ConnectorErrors; in particular a refresh token the provider no longer accepts MUST surface as `reauth_required`.
 */
export interface OAuthProvider {
  /** Scopes the connection cannot work without; a sign-in that did not grant all of them is refused. */
  readonly requiredScopes: readonly string[];
  /** May need network work first (MCP: discovery and client registration), hence the optional promise. */
  authorizationUrl(request: AuthorizationRequest): string | Promise<string>;
  exchangeCode(code: string, codeVerifier: string): Promise<{ tokens: TokenSet; account: OAuthAccount }>;
  refresh(refreshToken: string): Promise<TokenSet>;
  /** Best effort; resolves even when the token was already revoked. */
  revoke(token: string): Promise<void>;
}

/**
 * Returns a currently valid access token. Pass `rejected` with a token the provider just refused (HTTP 401) to force a
 * refresh, unless another caller has already replaced that token.
 */
export type AccessTokenProvider = (options?: { rejected?: string }) => Promise<string>;

export type ConnectorCapability = "document_source" | "document_sink" | "document_editor" | "tools";

export interface ConnectorDefinition {
  id: ConnectorId;
  name: string;
  description: string;
  /** "native": built against the provider's own API; "mcp": a remote MCP server an administrator added. */
  kind: "native" | "mcp";
  /** "oauth": each user signs in; "none": no sign-in, the connection only records that the user turned it on. */
  auth: "oauth" | "none";
  capabilities: readonly ConnectorCapability[];
  /** Plain words for the user on what the app can see and do in this account. */
  accessNote?: string;
  /** Required when auth is "oauth". */
  oauth?: OAuthProvider;
  documentSource?(token: AccessTokenProvider): DocumentSource;
  documentSink?(token: AccessTokenProvider): DocumentSink;
  /** Edits existing files with the user's access. */
  documentEditor?(token: AccessTokenProvider): DocumentEditor;
  /** Edits native documents as the platform's own identity; null when that identity is not configured. */
  agentEditor?: AgentDocumentEditor | null;
  /** The app's tools for one connection; `token` is null for apps without sign-in. */
  tools?(context: { connectionId: string; token: AccessTokenProvider | null }): AppTools;
  /**
   * Settings for the provider's own in-browser file chooser, given a short-lived access token. Never includes a
   * refresh token or client secret.
   */
  pickerConfig?(accessToken: string): Record<string, unknown>;
}

/** A connected app's tools for one connection. */
export interface AppTools extends ToolSource {
  /** Every tool with whether policy allows it, for administrators choosing which tools to allow. */
  listAll(options?: { signal?: AbortSignal }): Promise<Array<ToolInfo & { allowed: boolean }>>;
}

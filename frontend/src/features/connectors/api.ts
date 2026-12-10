/**
 * Connectors — API layer. Components and hooks must not call fetch() directly.
 * A connection links the user's own outside account (Google Drive today) so files can be brought into the app.
 */
import { apiUrl } from "../../config";

/** Built-in connectors by name; apps an administrator added are "mcp-<slug>". */
export type ConnectorId = "google-drive" | `mcp-${string}`;
export type ConnectionStatus = "active" | "reauth_required" | "revoked";

export interface ConnectorSummary {
  id: ConnectorId;
  name: string;
  description: string;
  /** "native": built in (Google Drive); "mcp": an app an administrator added. */
  kind: "native" | "mcp";
  /** "none": connects without a sign-in. */
  auth: "oauth" | "none";
  capabilities: string[];
  /** False when the server has not been set up for this connector. */
  available: boolean;
  /** What the app can see and do in this account, as the server is set up. */
  accessNote?: string | null;
}

export interface Connection {
  id: string;
  connectorId: ConnectorId;
  accountLabel: string | null;
  status: ConnectionStatus;
  grantedScopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  lastError: string | null;
}

export interface ConnectorsOverview {
  enabled: boolean;
  connectors: ConnectorSummary[];
  connections: Connection[];
}

export interface GooglePickerConfig {
  kind: "google-picker";
  accessToken: string;
  developerKey: string;
  appId: string;
  clientId: string;
}

export interface PickerSession {
  connectorId: ConnectorId;
  expiresAt: string;
  config: GooglePickerConfig;
}

export interface ImportResult {
  files: { ref: string; fileId: string; title: string; reused: boolean }[];
  errors: { ref: string; code: string; message: string }[];
}

/** An API failure with the server's stable error code (e.g. "reauth_required"). */
export class ConnectorApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number) {
    super(message);
    this.name = "ConnectorApiError";
  }
}

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(apiUrl(path), {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ConnectorApiError(body?.error || `Request failed (${response.status})`, body?.code || "unknown", response.status);
  }
  return body as T;
}

export const getConnectors = (token: string) => request<ConnectorsOverview>(token, "/api/connectors");

export type StartConnectResponse = { authorizationUrl: string; expiresAt: string } | { connected: true; connection: Connection };

export const startConnect = (token: string, connectorId: ConnectorId, loginHint?: string | null) =>
  request<StartConnectResponse>(token, `/api/connectors/${encodeURIComponent(connectorId)}/connect`, {
    method: "POST",
    body: JSON.stringify(loginHint ? { loginHint } : {}),
  });

export const disconnect = (token: string, connectionId: string) =>
  request<{ success: true }>(token, `/api/connectors/connections/${encodeURIComponent(connectionId)}`, { method: "DELETE" });

export const getPickerSession = (token: string, connectionId: string) =>
  request<PickerSession>(token, `/api/connectors/connections/${encodeURIComponent(connectionId)}/picker-session`);

export const importFromConnection = (token: string, connectionId: string, refs: string[]) =>
  request<ImportResult>(token, "/api/documents/import", {
    method: "POST",
    body: JSON.stringify({ connectionId, items: refs.map((ref) => ({ ref })) }),
  });

// ---- administrators: approved MCP apps ----

export interface McpServer {
  id: ConnectorId;
  name: string;
  description: string;
  url: string;
  auth: "oauth" | "none";
  scopes: string[];
  oauthClientId: string | null;
  hasClientSecret: boolean;
  allowedTools: string[];
  trustReadOnlyHints: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface McpServerInput {
  name: string;
  url: string;
  description?: string;
  auth: "oauth" | "none";
  scopes?: string[];
  clientId?: string | null;
  clientSecret?: string | null;
  trustReadOnlyHints?: boolean;
}

export interface ReviewedTool {
  name: string;
  title: string | null;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  allowed: boolean;
}

export const listMcpServers = (token: string) => request<{ servers: McpServer[] }>(token, "/api/connectors/admin/mcp-servers");

export const createMcpServer = (token: string, input: McpServerInput) =>
  request<{ server: McpServer }>(token, "/api/connectors/admin/mcp-servers", { method: "POST", body: JSON.stringify(input) });

export const updateMcpServer = (token: string, id: string,
  patch: Partial<Pick<McpServer, "name" | "description" | "scopes" | "allowedTools" | "trustReadOnlyHints" | "enabled">>) =>
  request<{ server: McpServer }>(token, `/api/connectors/admin/mcp-servers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) });

export const deleteMcpServer = (token: string, id: string) =>
  request<{ success: true }>(token, `/api/connectors/admin/mcp-servers/${encodeURIComponent(id)}`, { method: "DELETE" });

export const reviewMcpTools = (token: string, id: string) =>
  request<{ tools: ReviewedTool[] }>(token, `/api/connectors/admin/mcp-servers/${encodeURIComponent(id)}/tools`);

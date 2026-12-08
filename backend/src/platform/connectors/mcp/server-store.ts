import type { SqlRunner } from "../store/pg-connector-store.js";

/**
 * Remote MCP servers an administrator approved. Users can connect only to these: no user-supplied server URLs.
 * Applied by scripts/setupDb.ts as migration "003_mcp_connectors".
 */
export const MCP_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS connector_mcp_servers (
  id                    VARCHAR(64)  PRIMARY KEY,
  name                  VARCHAR(120) NOT NULL,
  description           TEXT         NOT NULL DEFAULT '',
  url                   TEXT         NOT NULL,
  auth                  VARCHAR(16)  NOT NULL CHECK (auth IN ('oauth', 'none')),
  scopes                TEXT[]       NOT NULL DEFAULT '{}',
  oauth_client_id       VARCHAR(512),
  sealed_client_secret  TEXT,
  allowed_tools         TEXT[]       NOT NULL DEFAULT '{}',
  trust_read_only_hints BOOLEAN      NOT NULL DEFAULT TRUE,
  enabled               BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by            VARCHAR(255) REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT now(),
  deleted_at            TIMESTAMPTZ
);

-- OAuth clients this app registered with an MCP server's authorization server (dynamic client registration).
CREATE TABLE IF NOT EXISTS connector_mcp_clients (
  server_id            VARCHAR(64)  NOT NULL REFERENCES connector_mcp_servers(id) ON DELETE CASCADE,
  issuer               TEXT         NOT NULL,
  redirect_uri         TEXT         NOT NULL,
  client_id            VARCHAR(512) NOT NULL,
  sealed_client_secret TEXT,
  auth_method          VARCHAR(32)  NOT NULL,
  created_at           TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, issuer, redirect_uri)
);
`;

export async function applyMcpSchema(client: { query(sql: string): Promise<unknown> }): Promise<void> {
  await client.query(MCP_SCHEMA_SQL);
}

export interface McpServerRecord {
  id: string;
  name: string;
  description: string;
  url: string;
  auth: "oauth" | "none";
  /** Scopes to request; empty = what the server advertises. */
  scopes: string[];
  /** Set when the authorization server does not support dynamic client registration. */
  oauthClientId: string | null;
  sealedClientSecret: string | null;
  /** Tools the administrator allowed by name. */
  allowedTools: string[];
  /** Also allow tools the server marks read-only (and not destructive). */
  trustReadOnlyHints: boolean;
  enabled: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface McpClientRecord {
  clientId: string;
  sealedClientSecret: string | null;
  authMethod: string;
}

export type McpServerPatch = Partial<Pick<McpServerRecord, "name" | "description" | "scopes" | "allowedTools" | "trustReadOnlyHints" | "enabled">>;

export interface McpServerStore {
  list(options?: { includeDisabled?: boolean }): Promise<McpServerRecord[]>;
  get(id: string): Promise<McpServerRecord | null>;
  create(record: Omit<McpServerRecord, "createdAt" | "updatedAt">, createdBy: string): Promise<McpServerRecord>;
  update(id: string, patch: McpServerPatch): Promise<McpServerRecord | null>;
  /** Hidden from everyone; existing user connections stop working (the connector is no longer available). */
  remove(id: string): Promise<boolean>;
  getClient(serverId: string, issuer: string, redirectUri: string): Promise<McpClientRecord | null>;
  saveClient(serverId: string, issuer: string, redirectUri: string, client: McpClientRecord): Promise<void>;
}

const toServer = (row: any): McpServerRecord => ({
  id: row.id, name: row.name, description: row.description ?? "", url: row.url, auth: row.auth,
  scopes: row.scopes ?? [], oauthClientId: row.oauth_client_id ?? null, sealedClientSecret: row.sealed_client_secret ?? null,
  allowedTools: row.allowed_tools ?? [], trustReadOnlyHints: !!row.trust_read_only_hints, enabled: !!row.enabled,
  createdAt: new Date(row.created_at), updatedAt: new Date(row.updated_at),
});

const COLUMNS = `id, name, description, url, auth, scopes, oauth_client_id, sealed_client_secret, allowed_tools,
  trust_read_only_hints, enabled, created_at, updated_at`;

/** Server rows are not user data: reads and writes run as system (writes only reach here through admin routes). */
export class PgMcpServerStore implements McpServerStore {
  constructor(private readonly sql: SqlRunner) {}

  async list(options: { includeDisabled?: boolean } = {}) {
    return this.sql.asSystem(async db => (await db.query(`SELECT ${COLUMNS} FROM connector_mcp_servers
      WHERE deleted_at IS NULL ${options.includeDisabled ? "" : "AND enabled"} ORDER BY name`)).rows.map(toServer));
  }

  async get(id: string) {
    return this.sql.asSystem(async db => {
      const { rows } = await db.query(`SELECT ${COLUMNS} FROM connector_mcp_servers WHERE id = $1 AND deleted_at IS NULL`, [id]);
      return rows[0] ? toServer(rows[0]) : null;
    });
  }

  async create(record: Omit<McpServerRecord, "createdAt" | "updatedAt">, createdBy: string) {
    return this.sql.asSystem(async db => {
      const { rows } = await db.query(`INSERT INTO connector_mcp_servers
          (id, name, description, url, auth, scopes, oauth_client_id, sealed_client_secret, allowed_tools, trust_read_only_hints,
           enabled, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, url = EXCLUDED.url,
          auth = EXCLUDED.auth, scopes = EXCLUDED.scopes, oauth_client_id = EXCLUDED.oauth_client_id,
          sealed_client_secret = EXCLUDED.sealed_client_secret, allowed_tools = EXCLUDED.allowed_tools,
          trust_read_only_hints = EXCLUDED.trust_read_only_hints, enabled = EXCLUDED.enabled, deleted_at = NULL, updated_at = now()
          WHERE connector_mcp_servers.deleted_at IS NOT NULL
        RETURNING ${COLUMNS}`,
      [record.id, record.name, record.description, record.url, record.auth, record.scopes, record.oauthClientId,
        record.sealedClientSecret, record.allowedTools, record.trustReadOnlyHints, record.enabled, createdBy]);
      if (!rows[0]) throw Object.assign(new Error("An app with this name already exists."), { code: "duplicate" });
      return toServer(rows[0]);
    });
  }

  async update(id: string, patch: McpServerPatch) {
    const columns: Record<keyof McpServerPatch, string> = { name: "name", description: "description", scopes: "scopes",
      allowedTools: "allowed_tools", trustReadOnlyHints: "trust_read_only_hints", enabled: "enabled" };
    const entries = (Object.keys(columns) as (keyof McpServerPatch)[]).filter(key => patch[key] !== undefined);
    if (!entries.length) return this.get(id);
    return this.sql.asSystem(async db => {
      const sets = entries.map((key, i) => `${columns[key]} = $${i + 2}`).join(", ");
      const { rows } = await db.query(`UPDATE connector_mcp_servers SET ${sets}, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL RETURNING ${COLUMNS}`, [id, ...entries.map(key => patch[key])]);
      return rows[0] ? toServer(rows[0]) : null;
    });
  }

  async remove(id: string) {
    return this.sql.asSystem(async db => ((await db.query(
      "UPDATE connector_mcp_servers SET deleted_at = now(), enabled = FALSE WHERE id = $1 AND deleted_at IS NULL", [id])).rowCount ?? 0) > 0);
  }

  async getClient(serverId: string, issuer: string, redirectUri: string) {
    return this.sql.asSystem(async db => {
      const { rows } = await db.query(`SELECT client_id, sealed_client_secret, auth_method FROM connector_mcp_clients
        WHERE server_id = $1 AND issuer = $2 AND redirect_uri = $3`, [serverId, issuer, redirectUri]);
      return rows[0] ? { clientId: rows[0].client_id, sealedClientSecret: rows[0].sealed_client_secret ?? null, authMethod: rows[0].auth_method } : null;
    });
  }

  async saveClient(serverId: string, issuer: string, redirectUri: string, client: McpClientRecord) {
    await this.sql.asSystem(db => db.query(`INSERT INTO connector_mcp_clients
        (server_id, issuer, redirect_uri, client_id, sealed_client_secret, auth_method) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (server_id, issuer, redirect_uri) DO UPDATE SET client_id = EXCLUDED.client_id,
        sealed_client_secret = EXCLUDED.sealed_client_secret, auth_method = EXCLUDED.auth_method, created_at = now()`,
    [serverId, issuer, redirectUri, client.clientId, client.sealedClientSecret, client.authMethod]));
  }
}

/** Same contract in memory, for tests. */
export class MemoryMcpServerStore implements McpServerStore {
  readonly servers = new Map<string, McpServerRecord & { deleted?: boolean }>();
  readonly clients = new Map<string, McpClientRecord>();

  async list(options: { includeDisabled?: boolean } = {}) {
    return [...this.servers.values()].filter(s => !s.deleted && (options.includeDisabled || s.enabled))
      .sort((a, b) => a.name.localeCompare(b.name)).map(({ deleted: _d, ...s }) => ({ ...s }));
  }
  async get(id: string) {
    const server = this.servers.get(id);
    if (!server || server.deleted) return null;
    const { deleted: _d, ...rest } = server;
    return { ...rest };
  }
  async create(record: Omit<McpServerRecord, "createdAt" | "updatedAt">) {
    if (this.servers.get(record.id) && !this.servers.get(record.id)!.deleted) {
      throw Object.assign(new Error("An app with this name already exists."), { code: "duplicate" });
    }
    const now = new Date();
    this.servers.set(record.id, { ...record, createdAt: now, updatedAt: now });
    return (await this.get(record.id))!;
  }
  async update(id: string, patch: McpServerPatch) {
    const server = this.servers.get(id);
    if (!server || server.deleted) return null;
    Object.assign(server, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), { updatedAt: new Date() });
    return this.get(id);
  }
  async remove(id: string) {
    const server = this.servers.get(id);
    if (!server || server.deleted) return false;
    server.deleted = true;
    server.enabled = false;
    return true;
  }
  async getClient(serverId: string, issuer: string, redirectUri: string) {
    return this.clients.get(`${serverId}|${issuer}|${redirectUri}`) ?? null;
  }
  async saveClient(serverId: string, issuer: string, redirectUri: string, client: McpClientRecord) {
    this.clients.set(`${serverId}|${issuer}|${redirectUri}`, { ...client });
  }
}

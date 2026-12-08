import { randomUUID } from "node:crypto";
import type { Connection, ConnectionStatus, ConnectorId, OwnerRef } from "../core/types.js";
import type {
  AuditEntry, ConnectorStore, CredentialRecord, NewConnection, OAuthStateRecord, RefreshOutcomeWrite, SealedCredential,
} from "./ports.js";

export interface SqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/**
 * How the store reaches Postgres. Both methods run `fn` inside one transaction.
 * - asUser: with the row-level-security identity of that user (app.current_user_id), for owner-scoped tables.
 * - asSystem: without a user identity, only for connector_oauth_states (read before the user is known).
 * Injected so tests can run the same SQL against PGlite.
 */
export interface SqlRunner {
  asUser<T>(userId: string, fn: (db: SqlClient) => Promise<T>): Promise<T>;
  asSystem<T>(fn: (db: SqlClient) => Promise<T>): Promise<T>;
}

const CONNECTION_COLUMNS = `c.id, c.owner_type, c.owner_id, c.connector_id, c.external_account_id, c.account_label, c.status,
  c.granted_scopes, c.created_at, c.updated_at, c.last_used_at, c.last_error`;

function toConnection(row: any): Connection {
  return {
    id: row.id,
    connectorId: row.connector_id as ConnectorId,
    owner: { type: "user", id: row.owner_id },
    externalAccountId: row.external_account_id,
    accountLabel: row.account_label ?? null,
    status: row.status as ConnectionStatus,
    grantedScopes: Array.isArray(row.granted_scopes) ? row.granted_scopes : [],
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
    lastUsedAt: row.last_used_at ? new Date(row.last_used_at) : null,
    lastError: row.last_error ?? null,
  };
}

function toCredential(row: any): SealedCredential | null {
  if (!row.sealed_tokens) return null;
  return {
    sealedTokens: row.sealed_tokens,
    keyId: row.key_id,
    accessExpiresAt: row.access_expires_at ? new Date(row.access_expires_at) : null,
  };
}

function toState(row: any): OAuthStateRecord {
  return {
    stateHash: row.state_hash,
    owner: { type: "user", id: row.owner_id },
    connectorId: row.connector_id as ConnectorId,
    sealedVerifier: row.sealed_verifier,
    bindingHash: row.binding_hash,
    loginHint: row.login_hint ?? null,
    expiresAt: new Date(row.expires_at),
  };
}

async function writeCredential(db: SqlClient, connectionId: string, ownerId: string, credential: SealedCredential): Promise<void> {
  await db.query(`INSERT INTO connector_credentials (connection_id, owner_id, sealed_tokens, key_id, access_expires_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, now())
    ON CONFLICT (connection_id) DO UPDATE SET sealed_tokens = EXCLUDED.sealed_tokens, key_id = EXCLUDED.key_id,
      access_expires_at = EXCLUDED.access_expires_at, updated_at = now()`,
  [connectionId, ownerId, credential.sealedTokens, credential.keyId, credential.accessExpiresAt]);
}

async function writeStatus(db: SqlClient, owner: OwnerRef, connectionId: string, status: ConnectionStatus, lastError: string | null) {
  await db.query(`UPDATE connector_connections SET status = $3, last_error = $4, updated_at = now()
    WHERE id = $1 AND owner_type = 'user' AND owner_id = $2`, [connectionId, owner.id, status, lastError]);
}

export class PgConnectorStore implements ConnectorStore {
  constructor(private readonly sql: SqlRunner) {}

  async saveOAuthState(record: OAuthStateRecord): Promise<void> {
    await this.sql.asSystem(db => db.query(`INSERT INTO connector_oauth_states
      (state_hash, owner_type, owner_id, connector_id, sealed_verifier, binding_hash, login_hint, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [record.stateHash, record.owner.type, record.owner.id, record.connectorId, record.sealedVerifier, record.bindingHash,
      record.loginHint, record.expiresAt]));
  }

  async consumeOAuthState(stateHash: string, now: Date): Promise<OAuthStateRecord | null> {
    return this.sql.asSystem(async db => {
      const { rows } = await db.query(`UPDATE connector_oauth_states SET consumed_at = $2
        WHERE state_hash = $1 AND consumed_at IS NULL AND expires_at > $2
        RETURNING state_hash, owner_id, connector_id, sealed_verifier, binding_hash, login_hint, expires_at`, [stateHash, now]);
      return rows[0] ? toState(rows[0]) : null;
    });
  }

  async purgeOAuthStates(olderThan: Date): Promise<number> {
    return this.sql.asSystem(async db => {
      const result = await db.query("DELETE FROM connector_oauth_states WHERE expires_at < $1", [olderThan]);
      return result.rowCount ?? 0;
    });
  }

  async upsertConnection(input: NewConnection, seal: (connectionId: string) => SealedCredential | null): Promise<Connection> {
    return this.sql.asUser(input.owner.id, async db => {
      const { rows } = await db.query(`INSERT INTO connector_connections AS c
          (id, owner_type, owner_id, connector_id, external_account_id, account_label, status, granted_scopes, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $8)
        ON CONFLICT ON CONSTRAINT connector_connections_account_unique DO UPDATE SET
          status = 'active', account_label = EXCLUDED.account_label, granted_scopes = EXCLUDED.granted_scopes,
          last_error = NULL, updated_at = now()
        RETURNING ${CONNECTION_COLUMNS}`,
      [`conn_${randomUUID()}`, input.owner.type, input.owner.id, input.connectorId, input.externalAccountId,
        input.accountLabel, input.grantedScopes, input.createdBy]);
      const connection = toConnection(rows[0]);
      const credential = seal(connection.id);
      if (credential) await writeCredential(db, connection.id, input.owner.id, credential);
      return connection;
    });
  }

  async listConnections(owner: OwnerRef): Promise<Connection[]> {
    return this.sql.asUser(owner.id, async db => {
      const { rows } = await db.query(`SELECT ${CONNECTION_COLUMNS} FROM connector_connections c
        WHERE c.owner_type = 'user' AND c.owner_id = $1 ORDER BY c.created_at`, [owner.id]);
      return rows.map(toConnection);
    });
  }

  async getConnection(owner: OwnerRef, connectionId: string): Promise<Connection | null> {
    return this.sql.asUser(owner.id, async db => {
      const { rows } = await db.query(`SELECT ${CONNECTION_COLUMNS} FROM connector_connections c
        WHERE c.id = $1 AND c.owner_type = 'user' AND c.owner_id = $2`, [connectionId, owner.id]);
      return rows[0] ? toConnection(rows[0]) : null;
    });
  }

  async readCredential(owner: OwnerRef, connectionId: string): Promise<CredentialRecord | null> {
    return this.sql.asUser(owner.id, db => this.selectCredential(db, owner, connectionId));
  }

  async claimRefresh(owner: OwnerRef, connectionId: string, leaseId: string, leaseMs: number) {
    return this.sql.asUser(owner.id, async db => {
      const claim = await db.query(`UPDATE connector_credentials
        SET refresh_lease_id = $3, refresh_lease_until = now() + make_interval(secs => $4::double precision / 1000)
        WHERE connection_id = $1 AND owner_id = $2 AND (refresh_lease_until IS NULL OR refresh_lease_until < now())
        RETURNING connection_id`, [connectionId, owner.id, leaseId, leaseMs]);
      return { claimed: (claim.rowCount ?? 0) > 0, record: await this.selectCredential(db, owner, connectionId) };
    });
  }

  async finishRefresh(owner: OwnerRef, connectionId: string, leaseId: string, outcome: RefreshOutcomeWrite) {
    return this.sql.asUser(owner.id, async db => {
      const c = outcome.credential;
      const result = await db.query(`UPDATE connector_credentials SET
          sealed_tokens = COALESCE($4, sealed_tokens), key_id = COALESCE($5, key_id),
          access_expires_at = CASE WHEN $4::text IS NULL THEN access_expires_at ELSE $6 END,
          refresh_lease_id = NULL, refresh_lease_until = NULL, updated_at = now()
        WHERE connection_id = $1 AND owner_id = $2 AND refresh_lease_id = $3`,
      [connectionId, owner.id, leaseId, c?.sealedTokens ?? null, c?.keyId ?? null, c?.accessExpiresAt ?? null]);
      const wrote = (result.rowCount ?? 0) > 0;
      if (wrote && outcome.status) await writeStatus(db, owner, connectionId, outcome.status.status, outcome.status.lastError);
      return wrote;
    });
  }

  async setStatus(owner: OwnerRef, connectionId: string, status: ConnectionStatus, lastError: string | null): Promise<void> {
    await this.sql.asUser(owner.id, db => writeStatus(db, owner, connectionId, status, lastError));
  }

  async revoke(owner: OwnerRef, connectionId: string): Promise<void> {
    await this.sql.asUser(owner.id, async db => {
      await db.query("DELETE FROM connector_credentials WHERE connection_id = $1 AND owner_id = $2", [connectionId, owner.id]);
      await writeStatus(db, owner, connectionId, "revoked", null);
    });
  }

  async touch(owner: OwnerRef, connectionId: string, at: Date): Promise<void> {
    await this.sql.asUser(owner.id, db => db.query(`UPDATE connector_connections SET last_used_at = $3
      WHERE id = $1 AND owner_type = 'user' AND owner_id = $2`, [connectionId, owner.id, at]));
  }

  async appendAudit(entry: AuditEntry): Promise<void> {
    await this.sql.asUser(entry.ownerId, db => db.query(`INSERT INTO connector_audit_log
      (owner_id, actor_id, connection_id, connector_id, action, target, outcome, error_code, bytes, duration_ms, module,
       correlation_id, metadata)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [entry.ownerId, entry.actorId, entry.connectionId, entry.connectorId, entry.action, entry.target?.slice(0, 512) ?? null,
      entry.outcome, entry.errorCode ?? null, entry.bytes ?? null, entry.durationMs ?? null, entry.module ?? null,
      entry.correlationId ?? null, JSON.stringify(entry.metadata ?? {})]));
  }

  private async selectCredential(db: SqlClient, owner: OwnerRef, connectionId: string): Promise<CredentialRecord | null> {
    const { rows } = await db.query(`SELECT ${CONNECTION_COLUMNS}, cr.sealed_tokens, cr.key_id, cr.access_expires_at
      FROM connector_connections c LEFT JOIN connector_credentials cr ON cr.connection_id = c.id
      WHERE c.id = $1 AND c.owner_type = 'user' AND c.owner_id = $2`, [connectionId, owner.id]);
    if (!rows[0]) return null;
    return { connection: toConnection(rows[0]), credential: toCredential(rows[0]) };
  }
}

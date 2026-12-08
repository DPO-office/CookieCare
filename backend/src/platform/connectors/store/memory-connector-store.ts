import { randomUUID } from "node:crypto";
import type { Connection, ConnectionStatus, OwnerRef } from "../core/types.js";
import type {
  AuditEntry, ConnectorStore, CredentialRecord, NewConnection, OAuthStateRecord, RefreshOutcomeWrite, SealedCredential,
} from "./ports.js";

/**
 * In-memory ConnectorStore with the same contract as the Postgres one (owner isolation, single-use states, refresh
 * leases). Used by tests.
 */
export class MemoryConnectorStore implements ConnectorStore {
  readonly states = new Map<string, OAuthStateRecord & { consumedAt: Date | null }>();
  readonly connections = new Map<string, Connection>();
  readonly credentials = new Map<string, SealedCredential>();
  readonly audit: AuditEntry[] = [];
  /** connection id → refresh lease. `now` is replaceable so tests can expire leases. */
  readonly leases = new Map<string, { id: string; until: number }>();
  now: () => number = Date.now;

  async saveOAuthState(record: OAuthStateRecord): Promise<void> {
    if (this.states.has(record.stateHash)) throw new Error("duplicate state");
    this.states.set(record.stateHash, { ...record, consumedAt: null });
  }

  async consumeOAuthState(stateHash: string, now: Date): Promise<OAuthStateRecord | null> {
    const state = this.states.get(stateHash);
    if (!state || state.consumedAt || state.expiresAt <= now) return null;
    state.consumedAt = now;
    const { consumedAt: _consumed, ...record } = state;
    return record;
  }

  async purgeOAuthStates(olderThan: Date): Promise<number> {
    let removed = 0;
    for (const [hash, state] of this.states) if (state.expiresAt < olderThan) { this.states.delete(hash); removed++; }
    return removed;
  }

  async upsertConnection(input: NewConnection, seal: (connectionId: string) => SealedCredential | null): Promise<Connection> {
    const now = new Date();
    const existing = [...this.connections.values()].find(c => c.owner.id === input.owner.id
      && c.connectorId === input.connectorId && c.externalAccountId === input.externalAccountId);
    const connection: Connection = existing
      ? { ...existing, status: "active", accountLabel: input.accountLabel, grantedScopes: [...input.grantedScopes], lastError: null, updatedAt: now }
      : { id: `conn_${randomUUID()}`, connectorId: input.connectorId, owner: { ...input.owner }, externalAccountId: input.externalAccountId,
        accountLabel: input.accountLabel, status: "active", grantedScopes: [...input.grantedScopes], createdAt: now, updatedAt: now,
        lastUsedAt: null, lastError: null };
    const credential = seal(connection.id);
    this.connections.set(connection.id, connection);
    if (credential) this.credentials.set(connection.id, credential);
    return { ...connection };
  }

  async listConnections(owner: OwnerRef): Promise<Connection[]> {
    return [...this.connections.values()].filter(c => c.owner.id === owner.id).map(c => ({ ...c }));
  }

  async getConnection(owner: OwnerRef, connectionId: string): Promise<Connection | null> {
    const connection = this.owned(owner, connectionId);
    return connection ? { ...connection } : null;
  }

  async readCredential(owner: OwnerRef, connectionId: string): Promise<CredentialRecord | null> {
    const connection = this.owned(owner, connectionId);
    if (!connection) return null;
    const credential = this.credentials.get(connectionId);
    return { connection: { ...connection }, credential: credential ? { ...credential } : null };
  }

  async claimRefresh(owner: OwnerRef, connectionId: string, leaseId: string, leaseMs: number) {
    const lease = this.leases.get(connectionId);
    const claimable = !!this.owned(owner, connectionId) && this.credentials.has(connectionId) && (!lease || lease.until < this.now());
    if (claimable) this.leases.set(connectionId, { id: leaseId, until: this.now() + leaseMs });
    return { claimed: claimable, record: await this.readCredential(owner, connectionId) };
  }

  async finishRefresh(owner: OwnerRef, connectionId: string, leaseId: string, outcome: RefreshOutcomeWrite) {
    if (!this.owned(owner, connectionId) || this.leases.get(connectionId)?.id !== leaseId) return false;
    this.leases.delete(connectionId);
    if (outcome.credential) this.credentials.set(connectionId, { ...outcome.credential });
    if (outcome.status) this.applyStatus(owner, connectionId, outcome.status.status, outcome.status.lastError);
    return true;
  }

  async setStatus(owner: OwnerRef, connectionId: string, status: ConnectionStatus, lastError: string | null): Promise<void> {
    this.applyStatus(owner, connectionId, status, lastError);
  }

  async revoke(owner: OwnerRef, connectionId: string): Promise<void> {
    if (!this.owned(owner, connectionId)) return;
    this.credentials.delete(connectionId);
    this.applyStatus(owner, connectionId, "revoked", null);
  }

  async touch(owner: OwnerRef, connectionId: string, at: Date): Promise<void> {
    const connection = this.owned(owner, connectionId);
    if (connection) connection.lastUsedAt = at;
  }

  async appendAudit(entry: AuditEntry): Promise<void> {
    this.audit.push({ ...entry });
  }

  private owned(owner: OwnerRef, connectionId: string): Connection | null {
    const connection = this.connections.get(connectionId);
    return connection && connection.owner.id === owner.id ? connection : null;
  }

  private applyStatus(owner: OwnerRef, connectionId: string, status: ConnectionStatus, lastError: string | null): void {
    const connection = this.owned(owner, connectionId);
    if (connection) Object.assign(connection, { status, lastError, updatedAt: new Date() });
  }
}

import type { Connection, ConnectionStatus, ConnectorId, OwnerRef } from "../core/types.js";

/** A pending OAuth sign-in, created when the user clicks Connect and consumed once by the callback. */
export interface OAuthStateRecord {
  stateHash: string;
  owner: OwnerRef;
  connectorId: ConnectorId;
  sealedVerifier: string;
  /** SHA-256 of the browser-binding cookie set when the sign-in started. */
  bindingHash: string;
  loginHint: string | null;
  expiresAt: Date;
}

export interface NewConnection {
  owner: OwnerRef;
  connectorId: ConnectorId;
  externalAccountId: string;
  accountLabel: string | null;
  grantedScopes: string[];
  createdBy: string;
}

export interface SealedCredential {
  sealedTokens: string;
  keyId: string;
  accessExpiresAt: Date | null;
}

export interface CredentialRecord {
  connection: Connection;
  credential: SealedCredential | null;
}

/** The outcome of a refresh, written only by the holder of the refresh lease. */
export interface RefreshOutcomeWrite {
  credential?: SealedCredential;
  status?: { status: ConnectionStatus; lastError: string | null };
}

export interface AuditEntry {
  ownerId: string;
  actorId: string;
  connectionId: string | null;
  connectorId: string;
  action: string;
  target?: string | null;
  outcome: "ok" | "error";
  errorCode?: string | null;
  bytes?: number | null;
  durationMs?: number | null;
  module?: string | null;
  correlationId?: string | null;
  metadata?: Record<string, unknown>;
}

/**
 * Persistence for connectors. Every method that touches a connection takes the owner and must only ever see that
 * owner's rows (the Postgres implementation runs under row-level security as the owner, and filters explicitly too).
 */
export interface ConnectorStore {
  saveOAuthState(record: OAuthStateRecord): Promise<void>;
  /** Atomically marks the state used and returns it; null when unknown, already used or expired. */
  consumeOAuthState(stateHash: string, now: Date): Promise<OAuthStateRecord | null>;
  purgeOAuthStates(olderThan: Date): Promise<number>;

  /**
   * Creates the connection, or re-activates the existing one for the same owner + connector + provider account, and
   * stores its credential in the same transaction. `seal` receives the final connection id (it is bound into the
   * ciphertext); it returns null for apps without sign-in, which have no credential.
   */
  upsertConnection(input: NewConnection, seal: (connectionId: string) => SealedCredential | null): Promise<Connection>;
  listConnections(owner: OwnerRef): Promise<Connection[]>;
  getConnection(owner: OwnerRef, connectionId: string): Promise<Connection | null>;
  readCredential(owner: OwnerRef, connectionId: string): Promise<CredentialRecord | null>;
  /**
   * Claims the right to refresh this connection's token for `leaseMs`, in one short statement, and returns the current
   * record. `claimed` is false while another process holds an unexpired lease. Nothing stays locked: a process that
   * dies mid-refresh only delays others until its lease runs out.
   */
  claimRefresh(owner: OwnerRef, connectionId: string, leaseId: string, leaseMs: number):
    Promise<{ claimed: boolean; record: CredentialRecord | null }>;
  /** Writes the refresh outcome and releases the lease, only if `leaseId` still holds it. Returns whether it wrote. */
  finishRefresh(owner: OwnerRef, connectionId: string, leaseId: string, outcome: RefreshOutcomeWrite): Promise<boolean>;
  setStatus(owner: OwnerRef, connectionId: string, status: ConnectionStatus, lastError: string | null): Promise<void>;
  /** Marks the connection revoked and deletes its credential. */
  revoke(owner: OwnerRef, connectionId: string): Promise<void>;
  touch(owner: OwnerRef, connectionId: string, at: Date): Promise<void>;
  appendAudit(entry: AuditEntry): Promise<void>;
}

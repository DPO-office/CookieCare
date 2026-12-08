import { randomUUID } from "node:crypto";
import { ConnectorError, isConnectorError } from "../core/errors.js";
import type { ConnectorRegistry } from "../core/registry.js";
import type { OwnerRef, TokenSet } from "../core/types.js";
import type { SecretBox } from "../crypto/secret-box.js";
import { withRetry } from "../runtime/http.js";
import type { ConnectorStore, CredentialRecord, SealedCredential } from "../store/ports.js";

export interface TokenServiceDeps {
  store: ConnectorStore;
  box: SecretBox;
  registry: ConnectorRegistry;
  now?: () => number;
  /** Refresh this long before expiry so a token never dies mid-request. */
  refreshSkewMs?: number;
  /** Test hook for retry backoff and lease waits. */
  sleep?: (ms: number) => Promise<void>;
  /** How long one refresh may hold the lease (longer than the provider call with retries). */
  leaseMs?: number;
  /** How long a caller waits for another process's refresh before giving up. */
  waitMs?: number;
}

export interface AccessToken {
  accessToken: string;
  expiresAt: number;
}

const REAUTH_MESSAGE = "Access for this connection has expired or was removed. Please reconnect.";

/**
 * The only code that decrypts connector tokens.
 *
 * Refreshing is serialised twice: within this process, concurrent callers share one in-flight refresh; across
 * processes, a short lease on the credential row decides who refreshes. The provider is called with NO database
 * transaction open (a transaction held across a network call — or left behind by a crashed process — would block
 * every other request for the connection). Others wait briefly and reuse the token the holder saved (refresh tokens
 * can be single-use). A lease left by a crashed process simply expires.
 */
export class TokenService {
  private readonly inflight = new Map<string, Promise<TokenSet>>();
  private readonly now: () => number;
  private readonly skew: number;

  constructor(private readonly deps: TokenServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.skew = deps.refreshSkewMs ?? 2 * 60_000;
  }

  seal(connectionId: string, tokens: TokenSet): SealedCredential {
    const sealedTokens = this.deps.box.seal(JSON.stringify(tokens), credentialContext(connectionId));
    return { sealedTokens, keyId: this.deps.box.activeKey, accessExpiresAt: new Date(tokens.expiresAt) };
  }

  /** Decrypted tokens, for revocation on disconnect. Null when the connection holds no credential. */
  async peek(owner: OwnerRef, connectionId: string): Promise<TokenSet | null> {
    const record = await this.deps.store.readCredential(owner, connectionId);
    return record?.credential ? this.open(connectionId, record.credential) : null;
  }

  async getAccessToken(owner: OwnerRef, connectionId: string, options: { rejected?: string } = {}): Promise<AccessToken> {
    const record = await this.deps.store.readCredential(owner, connectionId);
    const tokens = this.usableTokens(record);
    if (this.isFresh(tokens) && tokens.accessToken !== options.rejected) return pick(tokens);

    let refresh = this.inflight.get(connectionId);
    if (!refresh) {
      refresh = this.refreshLocked(owner, connectionId, options.rejected).finally(() => this.inflight.delete(connectionId));
      this.inflight.set(connectionId, refresh);
    }
    return pick(await refresh);
  }

  private async refreshLocked(owner: OwnerRef, connectionId: string, rejected: string | undefined): Promise<TokenSet> {
    const { store } = this.deps;
    const leaseId = randomUUID();
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const giveUpAt = this.now() + (this.deps.waitMs ?? 15_000);

    for (;;) {
      const { claimed, record } = await store.claimRefresh(owner, connectionId, leaseId, this.deps.leaseMs ?? 45_000);
      const release = (outcome: Parameters<typeof store.finishRefresh>[3] = {}) =>
        claimed ? store.finishRefresh(owner, connectionId, leaseId, outcome) : Promise.resolve(false);
      if (!record || record.connection.status === "revoked") throw notConnected();
      if (record.connection.status === "reauth_required" || !record.credential) {
        await release();
        throw new ConnectorError("reauth_required", record.connection.lastError ?? REAUTH_MESSAGE);
      }
      const tokens = this.open(connectionId, record.credential);
      // Someone else already refreshed.
      if (this.isFresh(tokens) && tokens.accessToken !== rejected) {
        await release();
        return tokens;
      }
      if (!claimed) {
        if (this.now() >= giveUpAt) {
          throw new ConnectorError("upstream_unavailable", "Access for this connection is being renewed. Please try again in a moment.");
        }
        await sleep(400);
        continue;
      }
      if (!tokens.refreshToken) {
        await release({ status: { status: "reauth_required", lastError: REAUTH_MESSAGE } });
        throw new ConnectorError("reauth_required", REAUTH_MESSAGE);
      }
      const provider = this.deps.registry.get(record.connection.connectorId).oauth;
      if (!provider) {
        await release();
        throw new ConnectorError("reauth_required", REAUTH_MESSAGE);
      }
      let next: TokenSet;
      try {
        next = await withRetry(() => provider.refresh(tokens.refreshToken!), { attempts: 2, baseDelayMs: 400, sleep: this.deps.sleep });
      } catch (error) {
        if (isConnectorError(error) && error.code === "reauth_required") {
          await release({ status: { status: "reauth_required", lastError: error.message } });
        } else {
          await release();
        }
        throw error;
      }
      const merged: TokenSet = { ...next, refreshToken: next.refreshToken ?? tokens.refreshToken,
        scopes: next.scopes.length ? next.scopes : tokens.scopes };
      // If our lease expired meanwhile the write is skipped; the token we got is valid either way.
      await release({ credential: this.seal(connectionId, merged) });
      return merged;
    }
  }

  private usableTokens(record: CredentialRecord | null): TokenSet {
    if (!record || record.connection.status === "revoked") throw notConnected();
    if (record.connection.status === "reauth_required" || !record.credential) {
      throw new ConnectorError("reauth_required", record.connection.lastError ?? REAUTH_MESSAGE);
    }
    return this.open(record.connection.id, record.credential);
  }

  private open(connectionId: string, credential: SealedCredential): TokenSet {
    try {
      return JSON.parse(this.deps.box.open(credential.sealedTokens, credentialContext(connectionId))) as TokenSet;
    } catch (error) {
      // A key that was removed from CONNECTORS_ENCRYPTION_KEYS, or tampering: the user must sign in again.
      throw new ConnectorError("reauth_required", "This connection's saved sign-in can no longer be read. Please reconnect.", { cause: error });
    }
  }

  private isFresh(tokens: TokenSet): boolean {
    return tokens.expiresAt - this.skew > this.now();
  }
}

export const credentialContext = (connectionId: string) => `credential:${connectionId}`;

const pick = (tokens: TokenSet): AccessToken => ({ accessToken: tokens.accessToken, expiresAt: tokens.expiresAt });

const notConnected = () => new ConnectorError("not_connected", "This connection does not exist or was disconnected.");

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ConnectorError, isConnectorError } from "../core/errors.js";
import type { ConnectorRegistry } from "../core/registry.js";
import type { Connection, ConnectorId, OwnerRef } from "../core/types.js";
import type { SecretBox } from "../crypto/secret-box.js";
import type { ConnectorStore } from "../store/ports.js";
import type { TokenService } from "./token-service.js";

export interface ConnectFlowDeps {
  store: ConnectorStore;
  box: SecretBox;
  registry: ConnectorRegistry;
  tokens: TokenService;
  now?: () => number;
  stateTtlMs?: number;
  onBackgroundError?: (error: unknown, context: string) => void;
}

export interface CallbackParams {
  state?: string;
  code?: string;
  error?: string;
  /** The browser-binding value from the cookie set by start(); must match the one stored with the state. */
  browserBinding?: string;
}

export interface CallbackResult {
  owner: OwnerRef;
  connection: Connection;
}

const STATE_TTL_MS = 10 * 60_000;

/**
 * The OAuth authorization-code flow with PKCE (RFC 7636).
 *
 * start(): a random `state` binds the callback to this user and sign-in attempt. Only its SHA-256 is stored, with the
 * PKCE verifier sealed and an expiry, so neither a database read nor a leaked redirect URL can complete a sign-in.
 * It also returns a `browserBinding` secret that the HTTP layer sets as an HttpOnly cookie: the callback must come from
 * the same browser, so an attacker cannot start a sign-in in their own account and trick someone else into finishing
 * it with that person's provider account (OAuth login CSRF; RFC 9700 §4.7).
 *
 * complete(): runs without the app's login (the browser arrives from the provider), so the state row is what
 * identifies the user. It is consumed atomically (single use), the code is exchanged with the verifier, the granted
 * scopes are checked, and the connection + sealed tokens are written in one transaction.
 */
export class ConnectFlow {
  private readonly now: () => number;

  constructor(private readonly deps: ConnectFlowDeps) {
    this.now = deps.now ?? Date.now;
  }

  async start(owner: OwnerRef, connectorId: string, options: { loginHint?: string | null } = {}):
    Promise<{ authorizationUrl: string; expiresAt: Date; browserBinding: string }> {
    const definition = this.deps.registry.get(connectorId);
    if (!definition.oauth) throw new ConnectorError("invalid_request", `${definition.name} does not use a sign-in.`);
    const oauth = definition.oauth;
    const state = randomBytes(32).toString("base64url");
    const codeVerifier = randomBytes(48).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const stateHash = hashState(state);
    const browserBinding = randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.now() + (this.deps.stateTtlMs ?? STATE_TTL_MS));
    const loginHint = options.loginHint?.trim().slice(0, 320) || null;

    // Built before the state is saved: discovery or registration may fail, and then nothing is left behind.
    const authorizationUrl = await oauth.authorizationUrl({ state, codeChallenge, loginHint });
    await this.deps.store.saveOAuthState({
      stateHash,
      owner,
      connectorId: definition.id,
      sealedVerifier: this.deps.box.seal(codeVerifier, verifierContext(stateHash)),
      bindingHash: hashState(browserBinding),
      loginHint,
      expiresAt,
    });
    // Housekeeping: drop states that expired more than a day ago. Never blocks or fails the sign-in.
    this.deps.store.purgeOAuthStates(new Date(this.now() - 24 * 60 * 60_000))
      .catch(error => this.deps.onBackgroundError?.(error, "purge oauth states"));

    return { authorizationUrl, expiresAt, browserBinding };
  }

  async complete(connectorId: ConnectorId, params: CallbackParams): Promise<CallbackResult> {
    if (!params.state) throw invalidState();
    const stateHash = hashState(params.state);
    // Consumed before any other check, so a failed attempt also burns the state (no retries with other bindings).
    const record = await this.deps.store.consumeOAuthState(stateHash, new Date(this.now()));
    if (!record || record.connectorId !== connectorId) throw invalidState();
    if (!sameHash(record.bindingHash, params.browserBinding)) {
      throw new ConnectorError("oauth_state_invalid",
        "This sign-in was started in a different browser or the browser blocked its cookie. Please start connecting again here.");
    }

    const definition = this.deps.registry.get(connectorId);
    const owner = record.owner;
    try {
      if (params.error) {
        throw new ConnectorError("oauth_denied", params.error === "access_denied"
          ? `${definition.name} access was not granted.`
          : `${definition.name} sign-in did not complete. Please try again.`);
      }
      if (!params.code) throw invalidState();

      const oauth = definition.oauth;
      if (!oauth) throw new ConnectorError("invalid_request", `${definition.name} does not use a sign-in.`);
      const codeVerifier = this.deps.box.open(record.sealedVerifier, verifierContext(stateHash));
      const { tokens, account } = await oauth.exchangeCode(params.code, codeVerifier);

      const missing = oauth.requiredScopes.filter(scope => !tokens.scopes.includes(scope));
      if (missing.length) {
        // Do not keep a partial grant around: revoke it, then explain what to tick.
        oauth.revoke(tokens.refreshToken ?? tokens.accessToken)
          .catch(error => this.deps.onBackgroundError?.(error, "revoke partial grant"));
        throw new ConnectorError("scope_missing",
          `${definition.name} was connected without the file access this app needs. Connect again and keep every permission box ticked.`,
          { details: { missing } });
      }

      const connection = await this.deps.store.upsertConnection({
        owner,
        connectorId: definition.id,
        externalAccountId: account.id,
        accountLabel: account.label,
        grantedScopes: tokens.scopes,
        createdBy: owner.id,
      }, connectionId => this.deps.tokens.seal(connectionId, tokens));

      await this.audit(owner, definition.id, connection.id, "connect", null);
      return { owner, connection };
    } catch (error) {
      await this.audit(owner, definition.id, null, "connect", error);
      throw error;
    }
  }

  private async audit(owner: OwnerRef, connectorId: string, connectionId: string | null, action: string, error: unknown) {
    try {
      await this.deps.store.appendAudit({
        ownerId: owner.id, actorId: owner.id, connectionId, connectorId, action, module: "connectors",
        outcome: error ? "error" : "ok", errorCode: error ? (isConnectorError(error) ? error.code : "internal") : null,
      });
    } catch (auditError) {
      this.deps.onBackgroundError?.(auditError, "audit connect");
    }
  }
}

export const hashState = (state: string) => createHash("sha256").update(state, "utf8").digest("hex");

function sameHash(expectedHex: string, presented: string | undefined): boolean {
  if (!presented) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const actual = Buffer.from(hashState(presented), "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
const verifierContext = (stateHash: string) => `oauth-verifier:${stateHash}`;
const invalidState = () => new ConnectorError("oauth_state_invalid",
  "This sign-in link has expired or was already used. Please start connecting again.");

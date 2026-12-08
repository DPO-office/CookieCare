import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ConnectFlow, hashState } from "../auth/connect-flow.js";
import { TokenService } from "../auth/token-service.js";
import { ConnectorError } from "../core/errors.js";
import type { ConnectorDefinition, OAuthProvider } from "../core/provider.js";
import { ConnectorRegistry } from "../core/registry.js";
import type { DocumentSource, TokenSet } from "../core/types.js";
import { userOwner } from "../core/types.js";
import { ConnectorGateway } from "../runtime/gateway.js";
import { MemoryConnectorStore } from "../store/memory-connector-store.js";
import { noSleep, silentLogger, testBox } from "./helpers.js";

const REQUIRED = "drive.file";

/** A scripted provider: records every call; behaviour is set per test. */
class FakeProvider implements OAuthProvider {
  readonly requiredScopes = [REQUIRED];
  exchanges: Array<{ code: string; verifier: string }> = [];
  refreshes: string[] = [];
  revoked: string[] = [];
  grantScopes = ["openid", REQUIRED];
  account = { id: "acct-1", label: "ana@example.com" };
  refreshBehaviour: (refreshToken: string) => Promise<TokenSet> = async () => this.tokens("at-refreshed", null);
  issued = 0;

  constructor(private readonly clock: { now: number }) {}

  tokens(accessToken: string, refreshToken: string | null, ttlMs = 3600_000): TokenSet {
    return { accessToken, refreshToken, expiresAt: this.clock.now + ttlMs, scopes: this.grantScopes, tokenType: "Bearer" };
  }

  authorizationUrl(request: { state: string; codeChallenge: string; loginHint: string | null }): string {
    return `https://provider.example/auth?state=${request.state}&code_challenge=${request.codeChallenge}`;
  }

  async exchangeCode(code: string, verifier: string) {
    this.exchanges.push({ code, verifier });
    return { tokens: this.tokens(`at-${++this.issued}`, `rt-${this.issued}`), account: this.account };
  }

  async refresh(refreshToken: string): Promise<TokenSet> {
    this.refreshes.push(refreshToken);
    return this.refreshBehaviour(refreshToken);
  }

  async revoke(token: string): Promise<void> {
    this.revoked.push(token);
  }
}

function setup() {
  const clock = { now: Date.UTC(2026, 11, 7, 12) };
  const now = () => clock.now;
  const store = new MemoryConnectorStore();
  const box = testBox();
  const provider = new FakeProvider(clock);
  const fetchedWith: string[] = [];
  const definition: ConnectorDefinition = {
    id: "google-drive", name: "Google Drive", description: "", kind: "native", auth: "oauth", capabilities: ["document_source"], oauth: provider,
    documentSource: (token): DocumentSource => ({
      search: async query => query === "boom" ? Promise.reject(new ConnectorError("upstream_unavailable", "down"))
        : [{ ref: "found", name: `${query}.pdf`, mimeType: "application/pdf", sizeBytes: 3, modifiedAt: null, revision: "1", webUrl: null }],
      getMeta: async ref => ({ ref, name: ref, mimeType: "application/pdf", sizeBytes: 3, modifiedAt: null, revision: "1", webUrl: null }),
      fetch: async ref => {
        fetchedWith.push(await token());
        if (ref === "missing") throw new ConnectorError("file_not_found", "not found");
        return { meta: { ref, name: ref, mimeType: "application/pdf", sizeBytes: 3, modifiedAt: null, revision: "1", webUrl: null },
          bytes: Buffer.from("pdf"), mimeType: "application/pdf", fileName: `${ref}.pdf`, sha256: "h", exportedFrom: null, fetchedAt: "" };
      },
    }),
    pickerConfig: accessToken => ({ accessToken, developerKey: "dev" }),
  };
  const registry = new ConnectorRegistry([definition]);
  const tokens = new TokenService({ store, box, registry, now, sleep: noSleep });
  const connect = new ConnectFlow({ store, box, registry, tokens, now });
  const gateway = new ConnectorGateway({ store, registry, tokens, connect, logger: silentLogger, now });
  return { clock, store, box, provider, tokens, connect, gateway, fetchedWith };
}

const ana = userOwner("user-ana");
const bob = userOwner("user-bob");
const stateOf = (url: string) => new URL(url).searchParams.get("state")!;
const expectCode = (code: string) => (error: unknown) => error instanceof ConnectorError && error.code === code;

async function connectAna(ctx: ReturnType<typeof setup>) {
  const { authorizationUrl, browserBinding } = await ctx.connect.start(ana, "google-drive");
  return ctx.connect.complete("google-drive", { state: stateOf(authorizationUrl), code: "code-1", browserBinding });
}

test("start stores only a hash of the state and a sealed PKCE verifier", async () => {
  const ctx = setup();
  const { authorizationUrl, expiresAt } = await ctx.connect.start(ana, "google-drive", { loginHint: "ana@example.com" });
  const state = stateOf(authorizationUrl);
  const [saved] = [...ctx.store.states.values()];
  assert.equal(saved.stateHash, hashState(state));
  assert.ok(![...ctx.store.states.keys()].includes(state));
  assert.equal(saved.loginHint, "ana@example.com");
  assert.equal(expiresAt.getTime(), ctx.clock.now + 10 * 60_000);
  // The challenge in the URL is S256 of the sealed verifier.
  const verifier = ctx.box.open(saved.sealedVerifier, `oauth-verifier:${saved.stateHash}`);
  assert.equal(new URL(authorizationUrl).searchParams.get("code_challenge"), createHash("sha256").update(verifier).digest("base64url"));
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
});

test("complete creates an active connection with sealed tokens, using the stored verifier", async () => {
  const ctx = setup();
  const { connection, owner } = await connectAna(ctx);
  assert.deepEqual(owner, ana);
  assert.equal(connection.status, "active");
  assert.equal(connection.accountLabel, "ana@example.com");
  assert.equal(ctx.provider.exchanges[0].code, "code-1");
  const credential = ctx.store.credentials.get(connection.id)!;
  assert.ok(!credential.sealedTokens.includes("rt-1") && !credential.sealedTokens.includes("at-1"));
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id)).accessToken, "at-1");
  assert.equal(ctx.store.audit.at(-1)?.action, "connect");
  assert.equal(ctx.store.audit.at(-1)?.outcome, "ok");
});

test("a state works once, only before it expires, and only for its connector", async () => {
  const ctx = setup();
  const first = await ctx.connect.start(ana, "google-drive");
  const state = stateOf(first.authorizationUrl);
  const browserBinding = first.browserBinding;
  await ctx.connect.complete("google-drive", { state, code: "c", browserBinding });
  await assert.rejects(ctx.connect.complete("google-drive", { state, code: "c", browserBinding }), expectCode("oauth_state_invalid"));

  const late = await ctx.connect.start(ana, "google-drive");
  ctx.clock.now += 11 * 60_000;
  await assert.rejects(ctx.connect.complete("google-drive", { state: stateOf(late.authorizationUrl), code: "c",
    browserBinding: late.browserBinding }), expectCode("oauth_state_invalid"));

  await assert.rejects(ctx.connect.complete("google-drive", { state: "forged", code: "c", browserBinding }), expectCode("oauth_state_invalid"));
  await assert.rejects(ctx.connect.complete("google-drive", { code: "c", browserBinding }), expectCode("oauth_state_invalid"));
  assert.equal(ctx.provider.exchanges.length, 1);
});

test("a sign-in link finished in another browser is refused, and the attempt burns the state", async () => {
  const ctx = setup();
  // The attacker starts a sign-in in their own app account and sends the provider link to the victim.
  const attacker = await ctx.connect.start(userOwner("user-mallory"), "google-drive");
  const state = stateOf(attacker.authorizationUrl);
  // The victim's browser does not hold the attacker's binding cookie.
  await assert.rejects(ctx.connect.complete("google-drive", { state, code: "victim-code" }), /different browser/);
  await assert.rejects(ctx.connect.complete("google-drive", { state, code: "victim-code", browserBinding: "guess" }), expectCode("oauth_state_invalid"));
  // Even the right binding is too late now: the state was consumed by the first attempt.
  await assert.rejects(ctx.connect.complete("google-drive", { state, code: "c", browserBinding: attacker.browserBinding }), expectCode("oauth_state_invalid"));
  assert.equal(ctx.provider.exchanges.length, 0);
  assert.equal(ctx.store.connections.size, 0);
});

test("a denied consent is reported and audited without creating a connection", async () => {
  const ctx = setup();
  const started = await ctx.connect.start(ana, "google-drive");
  const state = stateOf(started.authorizationUrl);
  await assert.rejects(ctx.connect.complete("google-drive", { state, error: "access_denied", browserBinding: started.browserBinding }),
    expectCode("oauth_denied"));
  assert.equal(ctx.store.connections.size, 0);
  assert.equal(ctx.store.audit.at(-1)?.errorCode, "oauth_denied");
});

test("a grant without the required scope is revoked and refused", async () => {
  const ctx = setup();
  ctx.provider.grantScopes = ["openid", "email"];
  await assert.rejects(connectAna(ctx), expectCode("scope_missing"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ctx.provider.revoked, ["rt-1"]);
  assert.equal(ctx.store.connections.size, 0);
});

test("reconnecting the same account reuses the connection and re-activates it", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  await ctx.store.setStatus(ana, connection.id, "reauth_required", "expired");
  const again = await connectAna(ctx);
  assert.equal(again.connection.id, connection.id);
  assert.equal(again.connection.status, "active");
  assert.equal(again.connection.lastError, null);
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id)).accessToken, "at-2");
});

test("a fresh token is served without refreshing; near expiry it is refreshed and re-sealed", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  await ctx.tokens.getAccessToken(ana, connection.id);
  assert.equal(ctx.provider.refreshes.length, 0);

  ctx.clock.now += 3600_000 - 60_000; // one minute left, inside the two-minute skew
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id)).accessToken, "at-refreshed");
  assert.deepEqual(ctx.provider.refreshes, ["rt-1"]);
  // The provider did not rotate the refresh token, so the old one is kept for next time.
  ctx.clock.now += 3600_000;
  await ctx.tokens.getAccessToken(ana, connection.id);
  assert.deepEqual(ctx.provider.refreshes, ["rt-1", "rt-1"]);
});

test("concurrent callers share one refresh", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  ctx.clock.now += 3600_000;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  ctx.provider.refreshBehaviour = async () => { await gate; return ctx.provider.tokens("at-shared", null); };
  const calls = Array.from({ length: 5 }, () => ctx.tokens.getAccessToken(ana, connection.id));
  release();
  const results = await Promise.all(calls);
  assert.ok(results.every(r => r.accessToken === "at-shared"));
  assert.equal(ctx.provider.refreshes.length, 1);
});

test("a lease left by a crashed process delays a refresh only until it expires", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  ctx.clock.now += 3600_000;
  ctx.store.now = () => ctx.clock.now;
  ctx.store.leases.set(connection.id, { id: "crashed-process", until: ctx.clock.now + 1_000 });
  let waits = 0;
  (ctx.tokens as unknown as { deps: { sleep: (ms: number) => Promise<void> } }).deps.sleep = async ms => { waits++; ctx.clock.now += ms; };
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id)).accessToken, "at-refreshed");
  assert.ok(waits >= 2, "it waited for the lease to run out, then refreshed");
  assert.equal(ctx.store.leases.has(connection.id), false, "the lease was released");
});

test("a caller waiting on another process's refresh reuses the token that process saved", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  ctx.clock.now += 3600_000;
  ctx.store.now = () => ctx.clock.now;
  ctx.store.leases.set(connection.id, { id: "other-server", until: ctx.clock.now + 60_000 });
  (ctx.tokens as unknown as { deps: { sleep: (ms: number) => Promise<void> } }).deps.sleep = async () => {
    // The other server finishes: it saves a fresh token and releases its lease.
    const fresh = ctx.provider.tokens("at-from-other-server", "rt-1");
    await ctx.store.finishRefresh(ana, connection.id, "other-server", { credential: ctx.tokens.seal(connection.id, fresh) });
  };
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id)).accessToken, "at-from-other-server");
  assert.equal(ctx.provider.refreshes.length, 0, "no second refresh");
});

test("a rejected token forces one refresh unless it was already replaced", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id, { rejected: "at-1" })).accessToken, "at-refreshed");
  // A stale rejection (the token was already replaced) does not refresh again.
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id, { rejected: "at-1" })).accessToken, "at-refreshed");
  assert.equal(ctx.provider.refreshes.length, 1);
});

test("a refused refresh token marks the connection for reconnect and stops calling the provider", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  ctx.clock.now += 3600_000;
  ctx.provider.refreshBehaviour = async () => { throw new ConnectorError("reauth_required", "Access was removed."); };
  await assert.rejects(ctx.tokens.getAccessToken(ana, connection.id), expectCode("reauth_required"));
  assert.equal((await ctx.store.getConnection(ana, connection.id))?.status, "reauth_required");
  await assert.rejects(ctx.tokens.getAccessToken(ana, connection.id), expectCode("reauth_required"));
  assert.equal(ctx.provider.refreshes.length, 1);
});

test("a transient refresh failure is retried and does not mark the connection", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  ctx.clock.now += 3600_000;
  let attempts = 0;
  ctx.provider.refreshBehaviour = async () => {
    if (++attempts === 1) throw new ConnectorError("upstream_unavailable", "down");
    return ctx.provider.tokens("at-after-retry", null);
  };
  assert.equal((await ctx.tokens.getAccessToken(ana, connection.id)).accessToken, "at-after-retry");
  assert.equal((await ctx.store.getConnection(ana, connection.id))?.status, "active");
});

test("another user can never reach a connection", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  await assert.rejects(ctx.tokens.getAccessToken(bob, connection.id), expectCode("not_connected"));
  const asBob = ctx.gateway.forActor({ userId: bob.id, module: "test" });
  await assert.rejects(asBob.documentSource(connection.id), expectCode("not_connected"));
  await assert.rejects(asBob.pickerSession(connection.id), expectCode("not_connected"));
  await assert.rejects(asBob.disconnect(connection.id), expectCode("not_connected"));
  assert.deepEqual(await asBob.list(), []);
});

test("gateway document sources are token-managed and audited", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  const actor = ctx.gateway.forActor({ userId: ana.id, module: "analysis", correlationId: "sess-1" });
  const source = await actor.documentSource(connection.id);
  const file = await source.fetch("contract");
  assert.equal(file.fileName, "contract.pdf");
  assert.deepEqual(ctx.fetchedWith, ["at-1"]);
  await assert.rejects(source.fetch("missing"), expectCode("file_not_found"));
  const fetches = ctx.store.audit.filter(entry => entry.action === "fetch");
  assert.deepEqual(fetches.map(e => [e.outcome, e.errorCode, e.module, e.correlationId, e.target]),
    [["ok", null, "analysis", "sess-1", "contract"], ["error", "file_not_found", "analysis", "sess-1", "missing"]]);
  assert.equal(fetches[0].bytes, 3);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok((await ctx.store.getConnection(ana, connection.id))?.lastUsedAt);
});

test("gateway searches are audited with the query and result count", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  const source = await ctx.gateway.forActor({ userId: ana.id, module: "analysis" }).documentSource(connection.id);
  assert.deepEqual((await source.search("Vendor MSA")).map(f => f.ref), ["found"]);
  await assert.rejects(source.search("boom"), expectCode("upstream_unavailable"));
  const searches = ctx.store.audit.filter(e => e.action === "search");
  assert.deepEqual(searches.map(e => [e.outcome, e.target, e.metadata]), [["ok", "Vendor MSA", { results: 1 }], ["error", "boom", {}]]);
});

test("picker sessions carry a short-lived access token and never the refresh token", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  const session = await ctx.gateway.forActor({ userId: ana.id, module: "test" }).pickerSession(connection.id);
  assert.equal(session.config.accessToken, "at-1");
  assert.ok(!JSON.stringify(session).includes("rt-1"));
});

test("disconnect revokes at the provider, deletes the credential and keeps the row for the audit trail", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  const actor = ctx.gateway.forActor({ userId: ana.id, module: "test" });
  await actor.disconnect(connection.id);
  assert.deepEqual(ctx.provider.revoked, ["rt-1"]);
  assert.equal(ctx.store.credentials.has(connection.id), false);
  assert.equal((await ctx.store.getConnection(ana, connection.id))?.status, "revoked");
  await assert.rejects(actor.documentSource(connection.id), expectCode("not_connected"));
  assert.equal(ctx.store.audit.at(-1)?.action, "disconnect");
});

test("disconnect still deletes the local credential when the provider cannot be reached", async () => {
  const ctx = setup();
  const { connection } = await connectAna(ctx);
  ctx.provider.revoke = async () => { throw new ConnectorError("upstream_unavailable", "down"); };
  await ctx.gateway.forActor({ userId: ana.id, module: "test" }).disconnect(connection.id);
  assert.equal(ctx.store.credentials.has(connection.id), false);
  assert.deepEqual(ctx.store.audit.at(-1)?.metadata, { revokeFailed: "upstream_unavailable" });
});

test("a disabled gateway lists the catalog as unavailable and refuses actions", async () => {
  const store = new MemoryConnectorStore();
  const gateway = new ConnectorGateway({ store, registry: new ConnectorRegistry([]), tokens: null, connect: null, logger: silentLogger });
  assert.equal(gateway.enabled, false);
  assert.deepEqual((await gateway.catalog()).map(c => [c.id, c.available]), [["google-drive", false]]);
  const actor = gateway.forActor({ userId: ana.id, module: "test" });
  await assert.rejects(actor.startConnect("google-drive"), expectCode("connectors_disabled"));
  await assert.rejects(gateway.completeConnect("google-drive", { state: "s", code: "c" }), expectCode("connectors_disabled"));
});

test("unknown connectors are refused before anything is stored", async () => {
  const ctx = setup();
  await assert.rejects(ctx.connect.start(ana, "dropbox"), expectCode("unknown_connector"));
  assert.equal(ctx.store.states.size, 0);
});

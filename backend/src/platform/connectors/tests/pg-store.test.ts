import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { CONNECTORS_LEASE_SQL, CONNECTORS_SCHEMA_SQL } from "../store/schema.js";
import { PgConnectorStore } from "../store/pg-connector-store.js";
import type { SqlClient, SqlRunner } from "../store/pg-connector-store.js";
import { userOwner } from "../core/types.js";

/**
 * The real schema and the store's SQL against PGlite. Queries run as a NON-superuser role (superusers bypass RLS), so
 * these tests also prove that row-level security alone keeps users apart.
 */
async function database() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE users (id VARCHAR(255) PRIMARY KEY);
    INSERT INTO users (id) VALUES ('ana'), ('bob');
    CREATE TABLE files (id VARCHAR(255) PRIMARY KEY, creator_id VARCHAR(255));
  `);
  await db.exec(CONNECTORS_SCHEMA_SQL);
  // Idempotent: applying twice must not fail (setupDb may re-run a migration that was interrupted).
  await db.exec(CONNECTORS_SCHEMA_SQL);
  await db.exec(CONNECTORS_LEASE_SQL);
  await db.exec(CONNECTORS_LEASE_SQL);
  await db.exec(`
    CREATE ROLE app_user NOLOGIN;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
  `);

  const client = (tx: { query: PGlite["query"] }): SqlClient => ({
    query: async (sql, params) => {
      const result = await tx.query(sql, params as any[]);
      return { rows: result.rows as any[], rowCount: result.affectedRows ?? result.rows.length };
    },
  });
  const sql: SqlRunner = {
    asUser: (userId, fn) => db.transaction(async tx => {
      await tx.query("SET LOCAL ROLE app_user");
      await tx.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
      return fn(client(tx));
    }),
    asSystem: fn => db.transaction(async tx => {
      await tx.query("SET LOCAL ROLE app_user");
      return fn(client(tx));
    }),
  };
  return { db, store: new PgConnectorStore(sql), sql };
}

const ana = userOwner("ana");
const bob = userOwner("bob");
const sealed = (label: string) => () => ({ sealedTokens: `sealed-${label}`, keyId: "k1", accessExpiresAt: new Date("2026-12-07T13:00:00Z") });
const newConnection = (owner = ana, account = "acct-1") => ({
  owner, connectorId: "google-drive" as const, externalAccountId: account, accountLabel: `${owner.id}@example.com`,
  grantedScopes: ["openid", "drive.file"], createdBy: owner.id,
});

test("OAuth states are single-use and expire", async () => {
  const { store } = await database();
  const expiresAt = new Date("2026-12-07T12:10:00Z");
  await store.saveOAuthState({ stateHash: "a".repeat(64), owner: ana, connectorId: "google-drive", sealedVerifier: "v", bindingHash: "c".repeat(64), loginHint: null, expiresAt });
  const now = new Date("2026-12-07T12:00:00Z");
  const consumed = await store.consumeOAuthState("a".repeat(64), now);
  assert.equal(consumed?.owner.id, "ana");
  assert.equal(await store.consumeOAuthState("a".repeat(64), now), null);

  await store.saveOAuthState({ stateHash: "b".repeat(64), owner: ana, connectorId: "google-drive", sealedVerifier: "v", bindingHash: "c".repeat(64), loginHint: null, expiresAt });
  assert.equal(await store.consumeOAuthState("b".repeat(64), new Date("2026-12-07T12:11:00Z")), null);
  assert.equal(await store.purgeOAuthStates(new Date("2026-12-08T00:00:00Z")), 2);
});

test("upsert creates, then re-activates the same account's connection with a new credential", async () => {
  const { store } = await database();
  const first = await store.upsertConnection(newConnection(), sealed("one"));
  assert.match(first.id, /^conn_/);
  assert.equal(first.status, "active");
  assert.deepEqual(first.grantedScopes, ["openid", "drive.file"]);

  await store.setStatus(ana, first.id, "reauth_required", "expired");
  const second = await store.upsertConnection(newConnection(), sealed("two"));
  assert.equal(second.id, first.id);
  assert.equal(second.status, "active");
  assert.equal(second.lastError, null);
  assert.equal((await store.readCredential(ana, first.id))?.credential?.sealedTokens, "sealed-two");

  const other = await store.upsertConnection(newConnection(ana, "acct-2"), sealed("three"));
  assert.notEqual(other.id, first.id);
  assert.equal((await store.listConnections(ana)).length, 2);
});

test("row-level security keeps users apart even when a query forgets to filter", async () => {
  const { store, sql } = await database();
  const anas = await store.upsertConnection(newConnection(ana), sealed("ana"));
  await store.upsertConnection(newConnection(bob), sealed("bob"));

  assert.deepEqual((await store.listConnections(bob)).map(c => c.owner.id), ["bob"]);
  assert.equal(await store.getConnection(bob, anas.id), null);
  assert.equal(await store.readCredential(bob, anas.id), null);

  // Unfiltered queries as Bob still see only Bob's rows.
  const seen = await sql.asUser("bob", async db => ({
    connections: (await db.query("SELECT owner_id FROM connector_connections")).rows.map(r => r.owner_id),
    credentials: (await db.query("SELECT sealed_tokens FROM connector_credentials")).rows.map(r => r.sealed_tokens),
  }));
  assert.deepEqual(seen, { connections: ["bob"], credentials: ["sealed-bob"] });

  // Bob cannot write rows that claim to be Ana's.
  await assert.rejects(sql.asUser("bob", db => db.query(
    `INSERT INTO connector_credentials (connection_id, owner_id, sealed_tokens, key_id) VALUES ($1, 'ana', 'x', 'k1')`, [anas.id])));
  await store.revoke(bob, anas.id);
  assert.equal((await store.getConnection(ana, anas.id))?.status, "active");
});

test("refresh leases: one holder at a time, writes only by the holder, expired leases can be taken over", async () => {
  const { store, sql } = await database();
  const connection = await store.upsertConnection(newConnection(), sealed("one"));

  const first = await store.claimRefresh(ana, connection.id, "lease-a", 60_000);
  assert.equal(first.claimed, true);
  assert.equal(first.record?.credential?.sealedTokens, "sealed-one");
  assert.equal((await store.claimRefresh(ana, connection.id, "lease-b", 60_000)).claimed, false, "held by lease-a");

  assert.equal(await store.finishRefresh(ana, connection.id, "lease-b", { credential: { sealedTokens: "x", keyId: "k9", accessExpiresAt: null } }), false);
  assert.equal(await store.finishRefresh(ana, connection.id, "lease-a",
    { credential: { sealedTokens: "sealed-two", keyId: "k2", accessExpiresAt: new Date("2026-12-07T14:00:00Z") } }), true);
  const after = await store.readCredential(ana, connection.id);
  assert.equal(after?.credential?.sealedTokens, "sealed-two");
  assert.equal(after?.credential?.accessExpiresAt?.toISOString(), "2026-12-07T14:00:00.000Z");

  // A process that died holding a lease: once it expires, another takes over. No transaction ever stays open.
  assert.equal((await store.claimRefresh(ana, connection.id, "crashed", 60_000)).claimed, true);
  await sql.asUser("ana", db => db.query("UPDATE connector_credentials SET refresh_lease_until = now() - interval '1 second'"));
  assert.equal((await store.claimRefresh(ana, connection.id, "lease-c", 60_000)).claimed, true);
  assert.equal(await store.finishRefresh(ana, connection.id, "crashed", { credential: { sealedTokens: "stale", keyId: "k0", accessExpiresAt: null } }),
    false, "the old holder can no longer write");
  assert.equal(await store.finishRefresh(ana, connection.id, "lease-c", { status: { status: "reauth_required", lastError: "x" } }), true);
  assert.equal((await store.getConnection(ana, connection.id))?.status, "reauth_required");
  assert.equal((await store.readCredential(ana, connection.id))?.credential?.sealedTokens, "sealed-two", "a status-only outcome keeps the tokens");

  assert.equal((await store.claimRefresh(bob, connection.id, "lease-bob", 60_000)).claimed, false, "other users cannot claim");
});

test("revoke deletes the credential and keeps the connection row; audit rows are owner-scoped", async () => {
  const { store, sql } = await database();
  const connection = await store.upsertConnection(newConnection(), sealed("one"));
  await store.touch(ana, connection.id, new Date("2026-12-07T12:30:00Z"));
  await store.appendAudit({ ownerId: "ana", actorId: "ana", connectionId: connection.id, connectorId: "google-drive",
    action: "fetch", target: "x".repeat(600), outcome: "ok", bytes: 10, durationMs: 5, module: "analysis", metadata: { sha256: "h" } });
  await store.revoke(ana, connection.id);

  const record = await store.readCredential(ana, connection.id);
  assert.equal(record?.credential, null);
  assert.equal(record?.connection.status, "revoked");
  assert.equal(record?.connection.lastUsedAt?.toISOString(), "2026-12-07T12:30:00.000Z");

  const audit = await sql.asUser("ana", async db => (await db.query("SELECT action, target, metadata FROM connector_audit_log")).rows);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].target.length, 512);
  assert.deepEqual(audit[0].metadata, { sha256: "h" });
  assert.equal((await sql.asUser("bob", db => db.query("SELECT 1 FROM connector_audit_log"))).rows.length, 0);
  await assert.rejects(store.appendAudit({ ownerId: "ana", actorId: "bob", connectionId: null, connectorId: "google-drive",
    action: "x", outcome: "ok" }).then(() => sql.asUser("bob", db => db.query(
    "INSERT INTO connector_audit_log (owner_id, actor_id, connector_id, action, outcome) VALUES ('ana', 'bob', 'g', 'forged', 'ok')"))));
});

test("files gain provenance columns", async () => {
  const { db } = await database();
  const { rows } = await db.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'files' AND column_name LIKE 'source_%' OR column_name = 'content_sha256'");
  const names = rows.map(r => r.column_name).sort();
  assert.deepEqual(names, ["content_sha256", "source_connection_id", "source_connector", "source_exported_from", "source_fetched_at",
    "source_modified_at", "source_ref", "source_revision", "source_url"]);
});

test("MCP app list: create, update, hide, and the registered OAuth client", async () => {
  const { MCP_SCHEMA_SQL, PgMcpServerStore } = await import("../mcp/server-store.js");
  const { db, sql } = await database();
  await db.exec(MCP_SCHEMA_SQL);
  await db.exec(MCP_SCHEMA_SQL);
  await db.exec("GRANT SELECT, INSERT, UPDATE, DELETE ON connector_mcp_servers, connector_mcp_clients TO app_user");
  const servers = new PgMcpServerStore(sql);
  const base = { name: "Wiki", description: "", url: "https://wiki.example.com/mcp", auth: "oauth" as const, scopes: ["read"],
    oauthClientId: null, sealedClientSecret: null, allowedTools: [], trustReadOnlyHints: true, enabled: true };
  const created = await servers.create({ id: "mcp-wiki", ...base }, "ana");
  assert.deepEqual(created.scopes, ["read"]);
  await assert.rejects(servers.create({ id: "mcp-wiki", ...base }, "ana"), /already exists/);
  assert.deepEqual((await servers.update("mcp-wiki", { allowedTools: ["search"], enabled: false }))?.allowedTools, ["search"]);
  assert.equal((await servers.list()).length, 0, "disabled apps are not listed for users");
  assert.equal((await servers.list({ includeDisabled: true })).length, 1);
  await servers.saveClient("mcp-wiki", "https://auth.example.com", "https://app/cb", { clientId: "c1", sealedClientSecret: null, authMethod: "none" });
  assert.equal((await servers.getClient("mcp-wiki", "https://auth.example.com", "https://app/cb"))?.clientId, "c1");
  assert.equal(await servers.remove("mcp-wiki"), true);
  assert.equal(await servers.get("mcp-wiki"), null);
  // A removed name can be used again.
  assert.equal((await servers.create({ id: "mcp-wiki", ...base }, "ana")).enabled, true);
});

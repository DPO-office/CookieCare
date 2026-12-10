import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import test from "node:test";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { ConnectorError } from "../core/errors.js";
import { createConnectorsRuntime } from "../index.js";
import { discoverMcpAuth } from "../mcp/mcp-oauth.js";
import { MemoryMcpServerStore } from "../mcp/server-store.js";
import { toText } from "../mcp/session-pool.js";
import { MemoryConnectorStore } from "../store/memory-connector-store.js";
import { createSafeFetch } from "../../net/safe-fetch.js";
import { FakeHttp, json, silentLogger, testBox } from "./helpers.js";

const expectCode = (code: string) => (error: unknown) => error instanceof ConnectorError && error.code === code;

/**
 * A real MCP server (the SDK's own) over Streamable HTTP on localhost, optionally behind OAuth with its own small
 * authorization server, so the whole path is tested without any outside service.
 */
async function startMcpServer(options: { oauth?: boolean } = {}) {
  const app = express();
  const seen = { authorizations: [] as string[], tokenGrants: [] as string[], challenge: "", registered: 0, rejectToken: "", rejectAll: false };
  let base = "";

  const buildServer = () => {
    const server = new McpServer({ name: "test-app", version: "1.0.0" });
    server.registerTool("search_docs", { description: "Search the knowledge pages", inputSchema: { query: z.string() },
      annotations: { readOnlyHint: true } }, async ({ query }) => ({ content: [{ type: "text", text: `Found 2 pages for "${query}"` }] }));
    server.registerTool("delete_doc", { description: "Delete a page", inputSchema: { id: z.string() },
      annotations: { destructiveHint: true } }, async () => ({ content: [{ type: "text", text: "deleted" }] }));
    server.registerTool("plain_tool", { description: "No hints", inputSchema: {} },
      async () => ({ content: [{ type: "text", text: "plain result" }] }));
    return server;
  };

  if (options.oauth) {
    app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => {
      res.json({ resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ["read"] });
    });
    app.get("/.well-known/oauth-authorization-server", (_req, res) => {
      res.json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`, code_challenge_methods_supported: ["S256"] });
    });
    app.post("/register", express.json(), (req, res) => {
      seen.registered++;
      assert.equal(req.body.token_endpoint_auth_method, "none");
      res.status(201).json({ client_id: "client-1", token_endpoint_auth_method: "none" });
    });
    app.post("/token", express.urlencoded({ extended: false }), (req, res) => {
      seen.tokenGrants.push(req.body.grant_type);
      assert.equal(req.body.client_id, "client-1");
      assert.equal(req.body.resource, `${base}/mcp`, "RFC 8707 resource indicator on every token request");
      if (req.body.grant_type === "authorization_code") {
        const pkceOk = createHash("sha256").update(req.body.code_verifier).digest("base64url") === seen.challenge;
        if (req.body.code !== "good-code" || !pkceOk) return void res.status(400).json({ error: "invalid_grant" });
        return void res.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, token_type: "Bearer" });
      }
      if (req.body.grant_type === "refresh_token" && req.body.refresh_token === "rt-1") {
        return void res.json({ access_token: "at-2", expires_in: 3600, token_type: "Bearer" });
      }
      res.status(400).json({ error: "invalid_grant" });
    });
  }

  app.post("/mcp", express.json(), async (req, res) => {
    if (options.oauth) {
      const auth = req.headers.authorization ?? "";
      seen.authorizations.push(auth);
      const token = auth.replace(/^Bearer /, "");
      if (!["at-1", "at-2"].includes(token) || token === seen.rejectToken || seen.rejectAll) {
        res.status(401).set("WWW-Authenticate", `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`).end();
        return;
      }
    }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => { res.status(405).end(); });

  const http: Server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return { url: `${base}/mcp`, base, seen, close: () => new Promise<void>(resolve => http.close(() => resolve())) };
}

function runtime() {
  const store = new MemoryConnectorStore();
  const mcpStore = new MemoryMcpServerStore();
  const { gateway, mcpAdmin } = createConnectorsRuntime({
    config: { secretBox: testBox(), appOrigin: "http://localhost:3000", google: null, googleAgent: null, mcpAllowPrivate: true, problems: [] },
    store, mcpStore, logger: silentLogger,
  });
  return { store, mcpStore, gateway, admin: mcpAdmin! };
}

test("an MCP app without sign-in: approve, connect, list allowed tools, call, policy, disconnect", async t => {
  const server = await startMcpServer();
  t.after(() => server.close());
  const { gateway, admin, store } = runtime();

  const created = await admin.create({ name: "Docs Search", url: server.url, auth: "none" }, "admin-1");
  assert.equal(created.id, "mcp-docs-search");
  const entry = (await gateway.catalog()).find(c => c.id === "mcp-docs-search");
  assert.deepEqual(entry && [entry.kind, entry.auth, entry.available], ["mcp", "none", true]);

  const ana = gateway.forActor({ userId: "ana", module: "analysis", correlationId: "sess-1" });
  const started = await ana.startConnect("mcp-docs-search");
  assert.equal(started.kind, "connected");
  const connectionId = (started as Extract<typeof started, { kind: "connected" }>).connection.id;

  // Read-only by default: the read-only tool is offered; the destructive and unmarked ones are not.
  const apps = await ana.apps();
  assert.deepEqual(apps.map(a => [a.name, a.tools.map(tool => tool.name)]), [["Docs Search", ["search_docs"]]]);

  const tools = await ana.tools(connectionId);
  const result = await tools.call("search_docs", { query: "notice period" });
  assert.equal(result.text, 'Found 2 pages for "notice period"');
  assert.equal(result.isError, false);
  await assert.rejects(tools.call("delete_doc", { id: "1" }), expectCode("policy_denied"));
  await assert.rejects(tools.call("no_such_tool", {}), expectCode("invalid_request"));
  const calls = store.audit.filter(e => e.action === "tool_call");
  assert.deepEqual(calls.map(e => [e.target, e.outcome, e.errorCode, e.module, e.correlationId]), [
    ["search_docs", "ok", null, "analysis", "sess-1"], ["delete_doc", "error", "policy_denied", "analysis", "sess-1"],
    ["no_such_tool", "error", "invalid_request", "analysis", "sess-1"]]);

  // The administrator allows the unmarked tool by name; the change applies at once.
  await admin.update("mcp-docs-search", { allowedTools: ["plain_tool"] });
  assert.deepEqual((await ana.apps())[0]!.tools.map(tool => tool.name).sort(), ["plain_tool", "search_docs"]);
  assert.equal((await (await ana.tools(connectionId)).call("plain_tool", {})).text, "plain result");

  // Another user has no connection to this app.
  assert.deepEqual(await gateway.forActor({ userId: "bob", module: "analysis" }).apps(), []);
  await assert.rejects(gateway.forActor({ userId: "bob", module: "analysis" }).tools(connectionId), expectCode("not_connected"));

  await ana.disconnect(connectionId);
  assert.deepEqual(await ana.apps(), []);

  // A removed app disappears from the catalog and its connections stop working.
  const again = await ana.startConnect("mcp-docs-search");
  await admin.remove("mcp-docs-search");
  assert.equal((await gateway.catalog()).some(c => c.id === "mcp-docs-search"), false);
  await assert.rejects(ana.tools((again as Extract<typeof again, { kind: "connected" }>).connection.id), expectCode("connector_unavailable"));
});

test("an MCP app with OAuth: discovery, registration, PKCE + resource, token use and refresh on 401", async t => {
  const server = await startMcpServer({ oauth: true });
  t.after(() => server.close());
  const { gateway, admin, store, mcpStore } = runtime();
  await admin.create({ name: "Notes", url: server.url, auth: "oauth" }, "admin-1");
  const ana = gateway.forActor({ userId: "ana", module: "analysis" });

  const started = await ana.startConnect("mcp-notes");
  assert.equal(started.kind, "redirect");
  const redirect = started as Extract<typeof started, { kind: "redirect" }>;
  const url = new URL(redirect.authorizationUrl);
  assert.equal(url.origin + url.pathname, `${server.base}/authorize`);
  assert.equal(url.searchParams.get("client_id"), "client-1");
  assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:3000/api/connectors/mcp-notes/callback");
  assert.equal(url.searchParams.get("resource"), server.url);
  assert.equal(url.searchParams.get("scope"), "read");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  server.seen.challenge = url.searchParams.get("code_challenge")!;
  assert.equal(server.seen.registered, 1);
  assert.equal(mcpStore.clients.size, 1, "the registered client is kept, so the app registers only once");

  // The provider redirects back with a code; the callback completes the sign-in.
  const { connection } = await gateway.completeConnect("mcp-notes", { state: url.searchParams.get("state")!, code: "good-code",
    browserBinding: redirect.browserBinding });
  assert.equal(connection.status, "active");
  assert.ok(!store.credentials.get(connection.id)!.sealedTokens.includes("rt-1"));

  const tools = await ana.tools(connection.id);
  assert.equal((await tools.call("search_docs", { query: "x" })).text, 'Found 2 pages for "x"');
  assert.ok(server.seen.authorizations.includes("Bearer at-1"));

  // The server stops accepting the first token: the client refreshes once and retries.
  server.seen.rejectToken = "at-1";
  assert.equal((await tools.call("search_docs", { query: "y" })).text, 'Found 2 pages for "y"');
  assert.deepEqual(server.seen.tokenGrants, ["authorization_code", "refresh_token"]);
  assert.equal(server.seen.authorizations.at(-1), "Bearer at-2");

  // Reconnecting reuses the registered client.
  await ana.startConnect("mcp-notes");
  assert.equal(server.seen.registered, 1);
});

test("an OAuth app answering 401 to every token asks the user to reconnect", async t => {
  const server = await startMcpServer({ oauth: true });
  t.after(() => server.close());
  const { gateway, admin } = runtime();
  await admin.create({ name: "Notes", url: server.url, auth: "oauth" }, "admin-1");
  const ana = gateway.forActor({ userId: "ana", module: "analysis" });
  const started = await ana.startConnect("mcp-notes") as { kind: "redirect"; authorizationUrl: string; browserBinding: string };
  const url = new URL(started.authorizationUrl);
  server.seen.challenge = url.searchParams.get("code_challenge")!;
  const { connection } = await gateway.completeConnect("mcp-notes", { state: url.searchParams.get("state")!, code: "good-code",
    browserBinding: started.browserBinding });
  const tools = await ana.tools(connection.id);
  assert.equal((await tools.call("search_docs", { query: "ok" })).isError, false);
  // The grant was revoked at the app: every token is refused, even after one refresh.
  server.seen.rejectAll = true;
  await assert.rejects(tools.call("search_docs", { query: "z" }), expectCode("reauth_required"));
  assert.deepEqual(server.seen.tokenGrants, ["authorization_code", "refresh_token"], "exactly one refresh, no loop");
});

test("admin input is validated: https only (unless local development), no credentials, unique names", async () => {
  const store = new MemoryConnectorStore();
  const { mcpAdmin } = createConnectorsRuntime({
    config: { secretBox: testBox(), appOrigin: "https://app.example.com", google: null, googleAgent: null, mcpAllowPrivate: false, problems: [] },
    store, mcpStore: new MemoryMcpServerStore(), logger: silentLogger,
  });
  const admin = mcpAdmin!;
  await assert.rejects(admin.create({ name: "A", url: "http://app.example.com/mcp", auth: "none" }, "x"), /https/);
  await assert.rejects(admin.create({ name: "A", url: "https://u:p@app.example.com/mcp", auth: "none" }, "x"), /credentials/);
  await assert.rejects(admin.create({ name: "A", url: "not a url", auth: "none" }, "x"), /valid URL/);
  await assert.rejects(admin.create({ name: "A", url: "https://a.example.com/mcp", auth: "oauth", clientSecret: "s" }, "x"), /client id/);
  const created = await admin.create({ name: "Acme Wiki!", url: "https://a.example.com/mcp", auth: "oauth", clientId: "id", clientSecret: "s3cret" }, "x");
  assert.equal(created.id, "mcp-acme-wiki");
  assert.equal(created.hasClientSecret, true);
  assert.ok(!JSON.stringify(await admin.list()).includes("s3cret"), "the client secret is never shown");
  await assert.rejects(admin.create({ name: "acme wiki", url: "https://b.example.com/mcp", auth: "none" }, "x"), /already exists/);
});

test("discovery: path-aware well-known URLs, legacy fallback, and S256 required", async () => {
  const pathAware = new FakeHttp()
    .on("GET", "https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp", () =>
      json(200, { resource: "https://mcp.example.com/v1/mcp", authorization_servers: ["https://auth.example.com/tenant"] }))
    .on("GET", "https://auth.example.com/.well-known/oauth-authorization-server/tenant", () =>
      json(200, { issuer: "https://auth.example.com/tenant", authorization_endpoint: "https://auth.example.com/tenant/authorize",
        token_endpoint: "https://auth.example.com/tenant/token", code_challenge_methods_supported: ["S256"] }));
  const info = await discoverMcpAuth("https://mcp.example.com/v1/mcp", pathAware.fetch, ["custom"]);
  assert.equal(info.metadata.token_endpoint, "https://auth.example.com/tenant/token");
  assert.equal(info.resource, "https://mcp.example.com/v1/mcp");
  assert.deepEqual(info.scopes, ["custom"]);

  // No protected resource metadata and no authorization server metadata: the 2025-03-26 defaults on the server's origin.
  const legacy = new FakeHttp().on("GET", () => true, () => json(404, {})).on("POST", () => true, () => json(400, {}));
  const old = await discoverMcpAuth("https://old.example.com/mcp", legacy.fetch);
  assert.equal(old.metadata.authorization_endpoint, "https://old.example.com/authorize");
  assert.equal(old.metadata.registration_endpoint, "https://old.example.com/register");

  const noPkce = new FakeHttp()
    .on("GET", "https://x.example.com/.well-known/oauth-protected-resource", () => json(200, { authorization_servers: ["https://x.example.com"] }))
    .on("GET", "https://x.example.com/.well-known/oauth-authorization-server", () => json(200, { issuer: "https://x.example.com",
      authorization_endpoint: "https://x.example.com/a", token_endpoint: "https://x.example.com/t", code_challenge_methods_supported: ["plain"] }))
    .on("GET", () => true, () => json(404, {}));
  await assert.rejects(discoverMcpAuth("https://x.example.com/mcp", noPkce.fetch), /PKCE/);
});

test("safe fetch refuses private addresses unless allowed, and drops credentials on cross-origin redirects", async t => {
  const app = express();
  app.get("/hop", (_req, res) => { res.redirect(302, `${other}/land`); });
  app.get("/land", (req, res) => { res.json({ authorization: req.headers.authorization ?? null }); });
  const server: Server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const first = `http://127.0.0.1:${port}`;
  const other = `http://localhost:${port}`;

  await assert.rejects(createSafeFetch()(`${first}/land`), /private or reserved/);
  await assert.rejects(createSafeFetch()("http://169.254.169.254/latest/meta-data/"), /private or reserved/);
  await assert.rejects(createSafeFetch({ allowPrivate: true })("file:///etc/passwd"), /scheme/);

  const allowed = createSafeFetch({ allowPrivate: true });
  const same = await allowed(`${first}/land`, { headers: { authorization: "Bearer secret" } });
  assert.deepEqual(await same.json(), { authorization: "Bearer secret" });
  const hopped = await allowed(`${first}/hop`, { headers: { authorization: "Bearer secret" } });
  assert.deepEqual(await hopped.json(), { authorization: null }, "the token is not sent to another origin");
});

test("tool results become capped text; binary content is named, not included", () => {
  const out = toText({ content: [{ type: "text", text: "hello" }, { type: "image" }, { type: "resource", resource: { uri: "doc://1", text: "body" } },
    { type: "resource_link", uri: "doc://2" }] }, 1000);
  assert.equal(out.text, "hello\n\n[image omitted]\n\n[doc://1]\nbody\n\n[link: doc://2]");
  const long = toText({ content: [{ type: "text", text: "x".repeat(50) }], isError: true }, 10);
  assert.equal(long.truncated, true);
  assert.equal(long.isError, true);
  assert.ok(long.text.startsWith("xxxxxxxxxx\n[… cut at 10 characters]"));
  assert.equal(toText({ structuredContent: { a: 1 } }, 100).text, '{\n "a": 1\n}');
});

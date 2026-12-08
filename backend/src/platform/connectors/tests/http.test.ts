import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import request from "supertest";
import { ConnectFlow } from "../auth/connect-flow.js";
import { TokenService } from "../auth/token-service.js";
import type { ConnectorDefinition } from "../core/provider.js";
import { ConnectorRegistry } from "../core/registry.js";
import { renderCallbackPage } from "../http/callback-page.js";
import { connectorRoutes } from "../http/routes.js";
import { ConnectorGateway } from "../runtime/gateway.js";
import { MemoryConnectorStore } from "../store/memory-connector-store.js";
import { silentLogger, testBox } from "./helpers.js";

function app() {
  const store = new MemoryConnectorStore();
  const box = testBox();
  const definition: ConnectorDefinition = {
    id: "google-drive", name: "Google Drive", description: "", kind: "native", auth: "oauth", capabilities: ["document_source"],
    oauth: {
      requiredScopes: ["drive.file"],
      authorizationUrl: r => `https://provider.example/auth?state=${r.state}`,
      exchangeCode: async () => ({
        tokens: { accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 3600_000, scopes: ["drive.file"], tokenType: "Bearer" },
        account: { id: "acct", label: "<b>ana</b>@example.com" },
      }),
      refresh: async () => { throw new Error("unused"); },
      revoke: async () => undefined,
    },
    documentSource: () => { throw new Error("unused"); },
  };
  const registry = new ConnectorRegistry([definition]);
  const tokens = new TokenService({ store, box, registry });
  const gateway = new ConnectorGateway({ store, registry, tokens, connect: new ConnectFlow({ store, box, registry, tokens }), logger: silentLogger });
  const server = express();
  server.use("/api/connectors", connectorRoutes(async () => gateway));
  return { server, gateway, store };
}

test("the callback completes a sign-in without an app login and reports it to the opener", async () => {
  const { server, gateway, store } = app();
  const started = await gateway.forActor({ userId: "ana", module: "test" }).startConnect("google-drive");
  assert.equal(started.kind, "redirect");
  const { authorizationUrl, browserBinding } = started as Extract<typeof started, { kind: "redirect" }>;
  const state = new URL(authorizationUrl).searchParams.get("state")!;

  const response = await request(server).get(`/api/connectors/google-drive/callback?state=${state}&code=abc`)
    .set("Cookie", `other=1; lora_oauth_google-drive=${browserBinding}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.match(response.headers["content-security-policy"], /default-src 'none'; script-src 'nonce-[^']+'/);
  assert.match(response.text, /"status":"connected"/);
  assert.match(response.text, /BroadcastChannel\("lora-connectors"\)/);
  // The account label is escaped in HTML and in the embedded JSON.
  assert.ok(!response.text.includes("<b>ana</b>"));
  assert.match(response.text, /&lt;b&gt;ana&lt;\/b&gt;/);
  assert.ok(!response.text.includes('"*"'));
  assert.equal(store.connections.size, 1);
  // The binding cookie is cleared once used.
  assert.match(String(response.headers["set-cookie"]), /lora_oauth_google-drive=;.*Path=\/api\/connectors\/google-drive\/callback/);

  const replay = await request(server).get(`/api/connectors/google-drive/callback?state=${state}&code=abc`);
  assert.equal(replay.status, 400);
  assert.match(replay.text, /"code":"oauth_state_invalid"/);
});

test("the callback refuses a sign-in without the starting browser's cookie", async () => {
  const { server, gateway, store } = app();
  const started = await gateway.forActor({ userId: "ana", module: "test" }).startConnect("google-drive");
  const { authorizationUrl } = started as Extract<typeof started, { kind: "redirect" }>;
  const state = new URL(authorizationUrl).searchParams.get("state")!;
  const response = await request(server).get(`/api/connectors/google-drive/callback?state=${state}&code=abc`);
  assert.equal(response.status, 400);
  assert.match(response.text, /different browser/);
  assert.equal(store.connections.size, 0);
});

test("the callback refuses unknown connectors, and other routes require an app login", async () => {
  const { server } = app();
  const unknown = await request(server).get("/api/connectors/dropbox/callback?state=x&code=y");
  assert.equal(unknown.status, 400);
  assert.match(unknown.text, /"code":"unknown_connector"/);
  assert.equal((await request(server).get("/api/connectors")).status, 401);
  assert.equal((await request(server).post("/api/connectors/google-drive/connect")).status, 401);
});

test("the callback page posts only to the configured app origin", () => {
  const { html, nonce } = renderCallbackPage({ status: "error", connectorId: "google-drive", code: "oauth_denied",
    message: "</script><script>alert(1)</script>" }, "https://app.example.com");
  assert.match(html, /postMessage\(message, "https:\/\/app\.example\.com"\)/);
  assert.equal(html.match(/<script/g)?.length, 1);
  assert.ok(html.includes(`nonce="${nonce}"`));
});

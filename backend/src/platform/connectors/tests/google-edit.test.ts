import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { readConnectorsConfig } from "../config.js";
import { ConnectorError } from "../core/errors.js";
import { GoogleDocsAgentEditor } from "../providers/google/google-docs-agent.js";
import { GoogleDriveEditor } from "../providers/google/google-drive-editor.js";
import { parseServiceAccountKey, ServiceAccountTokens } from "../providers/google/service-account.js";
import { bytes, FakeHttp, json, noSleep } from "./helpers.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KEY_JSON = JSON.stringify({ type: "service_account", client_email: "lora@proj.iam.gserviceaccount.com", private_key_id: "kid1",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() });
const KEY_B64 = Buffer.from(KEY_JSON).toString("base64");
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const FILES = "https://www.googleapis.com/drive/v3/files";
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const expectCode = (code: string) => (error: unknown) => error instanceof ConnectorError && error.code === code;

test("service-account key: accepted as JSON or base64; problems never echo the key", () => {
  assert.equal(parseServiceAccountKey(KEY_JSON).clientEmail, "lora@proj.iam.gserviceaccount.com");
  assert.equal(parseServiceAccountKey(KEY_B64).privateKeyId, "kid1");
  assert.throws(() => parseServiceAccountKey("not a key"), /service-account JSON key/);
  assert.throws(() => parseServiceAccountKey(JSON.stringify({ type: "authorized_user" })), /type must be service_account/);

  const google = { GOOGLE_CONNECTOR_CLIENT_ID: "id", GOOGLE_CONNECTOR_CLIENT_SECRET: "s", GOOGLE_PICKER_API_KEY: "k", GOOGLE_PICKER_APP_ID: "123",
    GOOGLE_CONNECTOR_REDIRECT_URI: "https://app.example.com/api/connectors/google-drive/callback", CONNECTORS_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}` };
  assert.equal(readConnectorsConfig({ ...google, GOOGLE_LORA_SERVICE_ACCOUNT_KEY: KEY_B64 }).googleAgent?.clientEmail, "lora@proj.iam.gserviceaccount.com");
  const broken = readConnectorsConfig({ ...google, GOOGLE_LORA_SERVICE_ACCOUNT_KEY: Buffer.from("{\"type\":\"service_account\",\"client_email\":\"x\"}").toString("base64") });
  assert.equal(broken.googleAgent, null);
  assert.ok(broken.problems.some(p => p.startsWith("GOOGLE_LORA_SERVICE_ACCOUNT_KEY")) && !broken.problems.join(" ").includes("PRIVATE KEY"));
});

test("service-account tokens: a signed RS256 assertion for the right scopes, cached, refreshed when rejected", async () => {
  const http = new FakeHttp().on("POST", TOKEN_URL, () => json(200, { access_token: `at-${http.requests.length}`, expires_in: 3600 }));
  const tokens = new ServiceAccountTokens({ key: parseServiceAccountKey(KEY_JSON), scopes: ["s1", "s2"], fetch: http.fetch, now: () => NOW });
  const [a, b] = await Promise.all([tokens.provider(), tokens.provider()]);
  assert.equal(a, "at-1");
  assert.equal(b, "at-1", "one sign-in in flight at a time");
  assert.equal(await tokens.provider(), "at-1", "cached");
  assert.equal(await tokens.provider({ rejected: "at-1" }), "at-2");

  const assertion = new URLSearchParams(http.requests[0]!.body).get("assertion")!;
  const [header, claims, signature] = assertion.split(".");
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature!, "base64url")));
  const decoded = JSON.parse(Buffer.from(claims!, "base64url").toString());
  assert.deepEqual({ iss: decoded.iss, aud: decoded.aud, scope: decoded.scope, exp: decoded.exp - decoded.iat },
    { iss: "lora@proj.iam.gserviceaccount.com", aud: TOKEN_URL, scope: "s1 s2", exp: 3600 });
  assert.equal(JSON.parse(Buffer.from(header!, "base64url").toString()).kid, "kid1");

  const refused = new FakeHttp().on("POST", TOKEN_URL, () => json(400, { error: "invalid_grant" }));
  const bad = new ServiceAccountTokens({ key: parseServiceAccountKey(KEY_JSON), scopes: ["s"], fetch: refused.fetch });
  await assert.rejects(bad.provider(), expectCode("connector_unavailable"));
});

const state = (over: Record<string, unknown> = {}) => json(200, { id: "file_abc123", name: "MSA.docx", headRevisionId: "rev1", version: "7",
  mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", capabilities: { canEdit: true, canShare: true }, ...over });

test("Drive editor: replaces content only while the head revision is the one that was read", async () => {
  const http = new FakeHttp()
    .on("GET", `${FILES}/file_abc123?fields=`, () => state(), 1)
    .on("PATCH", "https://www.googleapis.com/upload/drive/v3/files/file_abc123?uploadType=media", () => state({ headRevisionId: "rev2" }))
    .on("GET", `${FILES}/file_abc123?fields=`, () => state({ headRevisionId: "rev-other" }));
  const editor = new GoogleDriveEditor({ token: async () => "tok", fetch: http.fetch, sleep: noSleep });
  const saved = await editor.replaceContent("file_abc123", { bytes: Buffer.from("new"), mimeType: "application/x", expectedHeadRevisionId: "rev1" });
  assert.equal(saved.headRevisionId, "rev2");
  const upload = http.requests.find(r => r.method === "PATCH")!;
  assert.equal(upload.body, "new");
  assert.equal(upload.headers["content-type"], "application/x");

  await assert.rejects(editor.replaceContent("file_abc123", { bytes: Buffer.from("x"), mimeType: "application/x", expectedHeadRevisionId: "rev1" }),
    expectCode("conflict"));
  assert.equal(http.count(r => r.method === "PATCH"), 1, "nothing uploaded on conflict");
});

test("Drive editor: view-only files and sharing blocked by the organisation are clear errors; writes are never retried", async () => {
  const viewOnly = new FakeHttp().on("GET", `${FILES}/file_abc123?fields=`, () => state({ capabilities: { canEdit: false } }));
  await assert.rejects(new GoogleDriveEditor({ token: async () => "t", fetch: viewOnly.fetch })
    .replaceContent("file_abc123", { bytes: Buffer.from("x"), mimeType: "m", expectedHeadRevisionId: "rev1" }), expectCode("file_not_accessible"));

  const blocked = new FakeHttp()
    .on("GET", `${FILES}/file_abc123/permissions`, () => json(200, { permissions: [] }))
    .on("POST", `${FILES}/file_abc123/permissions`, () => json(403, { error: { code: 403, errors: [{ reason: "shareOutNotPermitted" }] } }));
  await assert.rejects(new GoogleDriveEditor({ token: async () => "t", fetch: blocked.fetch }).grantWriter("file_abc123", "lora@x.iam.gserviceaccount.com"),
    (e: unknown) => e instanceof ConnectorError && e.code === "policy_denied" && /administrator/.test(e.message));

  const outage = new FakeHttp().on("GET", `${FILES}/file_abc123?fields=`, () => state())
    .on("PATCH", "https://www.googleapis.com/upload/drive/v3/files/", () => json(503, {}));
  await assert.rejects(new GoogleDriveEditor({ token: async () => "t", fetch: outage.fetch, sleep: noSleep })
    .replaceContent("file_abc123", { bytes: Buffer.from("x"), mimeType: "m", expectedHeadRevisionId: "rev1" }), expectCode("upstream_unavailable"));
  assert.equal(outage.count(r => r.method === "PATCH"), 1);
});

test("Drive editor: sharing with LORA reuses existing access and creates it silently otherwise", async () => {
  const existing = new FakeHttp().on("GET", `${FILES}/file_abc123/permissions`, () =>
    json(200, { permissions: [{ id: "p9", emailAddress: "LORA@x.iam.gserviceaccount.com", role: "writer", type: "user" }] }));
  assert.deepEqual(await new GoogleDriveEditor({ token: async () => "t", fetch: existing.fetch }).grantWriter("file_abc123", "lora@x.iam.gserviceaccount.com"),
    { permissionId: "p9", created: false });

  const fresh = new FakeHttp().on("GET", `${FILES}/file_abc123/permissions`, () => json(200, { permissions: [] }))
    .on("POST", `${FILES}/file_abc123/permissions`, () => json(200, { id: "p1" }))
    .on("DELETE", `${FILES}/file_abc123/permissions/p1`, () => json(404, {}));
  const editor = new GoogleDriveEditor({ token: async () => "t", fetch: fresh.fetch });
  assert.deepEqual(await editor.grantWriter("file_abc123", "lora@x.iam.gserviceaccount.com"), { permissionId: "p1", created: true });
  const create = fresh.requests.find(r => r.method === "POST")!;
  assert.match(create.url, /sendNotificationEmail=false/);
  assert.deepEqual(JSON.parse(create.body), { type: "user", role: "writer", emailAddress: "lora@x.iam.gserviceaccount.com" });
  await editor.removePermission("file_abc123", "p1"); // already gone: fine
});

test("Docs agent: reads text with indexes, writes with the required revision, comments as LORA", async () => {
  const doc = { revisionId: "R1", title: "MSA", body: { content: [
    { endIndex: 1, sectionBreak: {} },
    { startIndex: 1, endIndex: 7, paragraph: { elements: [{ startIndex: 1, endIndex: 7, textRun: { content: "Hello\n" } }] } },
    { startIndex: 7, endIndex: 20, table: { tableRows: [{ tableCells: [{ content: [
      { startIndex: 9, endIndex: 14, paragraph: { elements: [{ startIndex: 9, endIndex: 14, textRun: { content: "Cell\n" } }] } }] }] }] } },
  ] } };
  const http = new FakeHttp()
    .on("POST", TOKEN_URL, () => json(200, { access_token: "sa-token", expires_in: 3600 }))
    .on("GET", "https://docs.googleapis.com/v1/documents/doc_abc123?", () => bytes(200, JSON.stringify(doc)))
    .on("POST", "https://docs.googleapis.com/v1/documents/doc_abc123:batchUpdate", () => json(200, { writeControl: { requiredRevisionId: "R2" } }), 1)
    .on("POST", "https://docs.googleapis.com/v1/documents/doc_abc123:batchUpdate", () => json(400, { error: { status: "FAILED_PRECONDITION", message: "revision mismatch" } }))
    .on("POST", `${FILES}/doc_abc123/comments`, () => json(200, { id: "cm1" }));
  const agent = new GoogleDocsAgentEditor({ key: parseServiceAccountKey(KEY_JSON), fetch: http.fetch, now: () => NOW, sleep: noSleep });

  const read = await agent.read("doc_abc123");
  assert.equal(read.text, "Hello\nCell\n");
  assert.deepEqual(read.indexOf, [1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13]);

  assert.deepEqual(await agent.apply("doc_abc123", [{ kind: "delete", startIndex: 1, endIndex: 3 }, { kind: "insert", index: 1, text: "Ye" }], "R1"),
    { revisionId: "R2" });
  const update = JSON.parse(http.requests.find(r => r.url.endsWith(":batchUpdate"))!.body);
  assert.deepEqual(update.writeControl, { requiredRevisionId: "R1" });
  assert.deepEqual(update.requests[0], { deleteContentRange: { range: { startIndex: 1, endIndex: 3 } } });
  await assert.rejects(agent.apply("doc_abc123", [{ kind: "insert", index: 1, text: "x" }], "R1"), expectCode("conflict"));

  assert.deepEqual(await agent.comment("doc_abc123", "Clause 4: reason", "30 days"), { commentId: "cm1" });
  assert.ok(http.requests.filter(r => r.url.startsWith("https://docs") || r.url.startsWith(FILES)).every(r => r.headers.authorization === "Bearer sa-token"),
    "every call is made as LORA's own account");
  assert.equal(agent.identityEmail, "lora@proj.iam.gserviceaccount.com");
});

test("full Drive access: asks Google for the drive scope and refuses a sign-in that did not grant it", async () => {
  const { GoogleOAuth, DRIVE_FULL_SCOPE, DRIVE_FILE_SCOPE } = await import("../providers/google/google-oauth.js");
  const make = (access: "picked" | "full") => new GoogleOAuth({ clientId: "c", clientSecret: "s", access, fetch: new FakeHttp().fetch,
    redirectUri: "https://app.example.com/api/connectors/google-drive/callback" });
  const scope = (access: "picked" | "full") => new URL(make(access).authorizationUrl({ state: "s", codeChallenge: "c", loginHint: null })).searchParams.get("scope");
  assert.equal(scope("full"), `openid email ${DRIVE_FULL_SCOPE}`);
  assert.equal(scope("picked"), `openid email ${DRIVE_FILE_SCOPE}`);
  assert.deepEqual(make("full").requiredScopes, [DRIVE_FULL_SCOPE]);

  const google = { GOOGLE_CONNECTOR_CLIENT_ID: "id", GOOGLE_CONNECTOR_CLIENT_SECRET: "s", GOOGLE_PICKER_API_KEY: "k", GOOGLE_PICKER_APP_ID: "123",
    GOOGLE_CONNECTOR_REDIRECT_URI: "https://app.example.com/api/connectors/google-drive/callback", CONNECTORS_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}` };
  assert.equal(readConnectorsConfig(google).google?.access, "picked");
  assert.equal(readConnectorsConfig({ ...google, GOOGLE_DRIVE_ACCESS: "full" }).google?.access, "full");
  assert.ok(readConnectorsConfig({ ...google, GOOGLE_DRIVE_ACCESS: "everything" }).problems.some(p => p.includes("GOOGLE_DRIVE_ACCESS")));
});

test("a connection made with less access than the app now needs is shown as needing a reconnect", async () => {
  const { createConnectorsRuntime } = await import("../index.js");
  const { MemoryConnectorStore } = await import("../store/memory-connector-store.js");
  const { testBox } = await import("./helpers.js");
  const { userOwner } = await import("../core/types.js");
  const store = new MemoryConnectorStore();
  const google = { clientId: "c", clientSecret: "s", redirectUri: "https://app.example.com/api/connectors/google-drive/callback",
    pickerApiKey: "k", pickerAppId: "1", access: "full" as const };
  const { gateway } = createConnectorsRuntime({ config: { secretBox: testBox(), appOrigin: null, google, googleAgent: null, mcpAllowPrivate: false, problems: [] },
    store, logger: { warn() {}, error() {} }, fetch: new FakeHttp().fetch });
  await store.upsertConnection({ owner: userOwner("ana"), connectorId: "google-drive", externalAccountId: "g1", accountLabel: "ana@x.com",
    grantedScopes: ["openid", "email", "https://www.googleapis.com/auth/drive.file"], createdBy: "ana" }, () => null);
  const [connection] = await gateway.forActor({ userId: "ana", module: "test" }).list();
  assert.equal(connection!.status, "reauth_required");
  assert.match(connection!.lastError!, /Reconnect Google Drive/);
  await assert.rejects(gateway.forActor({ userId: "ana", module: "test" }).documentSource(connection!.id), expectCode("reauth_required"));
});

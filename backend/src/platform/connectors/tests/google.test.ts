import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ConnectorError } from "../core/errors.js";
import { DOCX, GOOGLE_DOC, GoogleDriveSink, GoogleDriveSource } from "../providers/google/google-drive.js";
import { DRIVE_FILE_SCOPE, GOOGLE_REVOKE_URL, GOOGLE_TOKEN_URL, GoogleOAuth } from "../providers/google/google-oauth.js";
import { bytes, FakeHttp, idToken, json, noSleep } from "./helpers.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const CLIENT_ID = "client.apps.googleusercontent.com";

function oauth(http: FakeHttp) {
  return new GoogleOAuth({ clientId: CLIENT_ID, clientSecret: "s3cret", redirectUri: "https://app.example.com/api/connectors/google-drive/callback",
    fetch: http.fetch, now: () => NOW });
}

const goodIdToken = (overrides: Record<string, unknown> = {}) => idToken({
  iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "google-sub-1", email: "ana@example.com", email_verified: true,
  exp: NOW / 1000 + 3600, ...overrides,
});

const expectCode = (code: string) => (error: unknown) => error instanceof ConnectorError && error.code === code;

test("authorization URL asks for offline drive.file access with PKCE S256", () => {
  const url = new URL(oauth(new FakeHttp()).authorizationUrl({ state: "st", codeChallenge: "ch", loginHint: "ana@example.com" }));
  const p = url.searchParams;
  assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(p.get("scope"), `openid email ${DRIVE_FILE_SCOPE}`);
  assert.equal(p.get("access_type"), "offline");
  assert.equal(p.get("prompt"), "consent");
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.equal(p.get("code_challenge"), "ch");
  assert.equal(p.get("state"), "st");
  assert.equal(p.get("login_hint"), "ana@example.com");
  assert.equal(p.get("client_secret"), null);
});

test("code exchange sends the verifier and returns tokens plus the verified account", async () => {
  const http = new FakeHttp().on("POST", GOOGLE_TOKEN_URL, () => json(200, {
    access_token: "at", refresh_token: "rt", expires_in: 3599, token_type: "Bearer",
    scope: `openid https://www.googleapis.com/auth/userinfo.email ${DRIVE_FILE_SCOPE}`, id_token: goodIdToken(),
  }));
  const { tokens, account } = await oauth(http).exchangeCode("the-code", "the-verifier");
  const sent = new URLSearchParams(http.requests[0].body);
  assert.equal(sent.get("grant_type"), "authorization_code");
  assert.equal(sent.get("code_verifier"), "the-verifier");
  assert.equal(sent.get("code"), "the-code");
  assert.deepEqual(account, { id: "google-sub-1", label: "ana@example.com" });
  assert.equal(tokens.refreshToken, "rt");
  assert.equal(tokens.expiresAt, NOW + 3599_000);
  assert.ok(tokens.scopes.includes(DRIVE_FILE_SCOPE));
});

test("code exchange rejects identities for another client, expired tokens and missing refresh tokens", async () => {
  for (const claims of [{ aud: "someone-else" }, { iss: "https://evil.example" }, { exp: NOW / 1000 - 3600 }, { sub: "" }]) {
    const http = new FakeHttp().on("POST", GOOGLE_TOKEN_URL, () => json(200, { access_token: "at", refresh_token: "rt", id_token: goodIdToken(claims) }));
    await assert.rejects(oauth(http).exchangeCode("c", "v"), expectCode("upstream_error"));
  }
  const noRefresh = new FakeHttp().on("POST", GOOGLE_TOKEN_URL, () => json(200, { access_token: "at", id_token: goodIdToken() }));
  await assert.rejects(oauth(noRefresh).exchangeCode("c", "v"), /offline access/);
  // An unverified email is not used as the label.
  const unverified = new FakeHttp().on("POST", GOOGLE_TOKEN_URL, () => json(200, { access_token: "at", refresh_token: "rt",
    id_token: goodIdToken({ email_verified: false }) }));
  assert.equal((await oauth(unverified).exchangeCode("c", "v")).account.label, null);
});

test("token endpoint failures map to stable error codes", async () => {
  const cases: Array<[Response, "exchange" | "refresh", string]> = [
    [json(400, { error: "invalid_grant" }), "refresh", "reauth_required"],
    [json(400, { error: "invalid_grant" }), "exchange", "oauth_state_invalid"],
    [json(401, { error: "invalid_client" }), "refresh", "connector_unavailable"],
    [json(429, { error: "rate" }, { "retry-after": "2" }), "refresh", "upstream_rate_limited"],
    [json(503, {}), "refresh", "upstream_unavailable"],
  ];
  for (const [response, purpose, code] of cases) {
    const http = new FakeHttp().on("POST", GOOGLE_TOKEN_URL, () => response.clone());
    const client = oauth(http);
    await assert.rejects(purpose === "refresh" ? client.refresh("rt") : client.exchangeCode("c", "v"), expectCode(code));
  }
});

test("refresh keeps the refresh token null when Google does not rotate it; revoke tolerates already-revoked tokens", async () => {
  const http = new FakeHttp()
    .on("POST", GOOGLE_TOKEN_URL, () => json(200, { access_token: "at2", expires_in: 3600, scope: DRIVE_FILE_SCOPE }))
    .on("POST", GOOGLE_REVOKE_URL, () => json(400, { error: "invalid_token" }));
  const tokens = await oauth(http).refresh("rt");
  assert.equal(tokens.accessToken, "at2");
  assert.equal(tokens.refreshToken, null);
  await oauth(http).revoke("rt");
  assert.equal(new URLSearchParams(http.requests[1].body).get("token"), "rt");
});

// ---------------------------------------------------------------------------------------------------------------- Drive

const FILES = "https://www.googleapis.com/drive/v3/files";
const meta = (id: string, mimeType: string, extra: Record<string, unknown> = {}) =>
  json(200, { id, name: `File ${id}`, mimeType, version: "7", modifiedTime: "2026-12-01T10:00:00.000Z", webViewLink: `https://drive/${id}`, ...extra });

function drive(http: FakeHttp, tokens: string[] = ["at-1"]) {
  const calls: Array<{ rejected?: string }> = [];
  let index = 0;
  const source = new GoogleDriveSource({
    fetch: http.fetch, now: () => NOW, sleep: noSleep,
    token: async (options = {}) => {
      calls.push(options);
      if (options.rejected) index = Math.min(index + 1, tokens.length - 1);
      return tokens[index];
    },
  });
  return { source, calls };
}

test("metadata follows shortcuts and refuses folders", async () => {
  const http = new FakeHttp()
    .on("GET", `${FILES}/shortcut-001`, () => meta("shortcut-001", "application/vnd.google-apps.shortcut", { shortcutDetails: { targetId: "target-0001" } }))
    .on("GET", `${FILES}/target-0001`, () => meta("target-0001", "application/pdf", { size: "1234" }))
    .on("GET", `${FILES}/folder-0001`, () => meta("folder-0001", "application/vnd.google-apps.folder"));
  const { source } = drive(http);
  const resolved = await source.getMeta("shortcut-001");
  assert.equal(resolved.ref, "target-0001");
  assert.equal(resolved.mimeType, "application/pdf");
  assert.equal(resolved.sizeBytes, 1234);
  assert.equal(resolved.revision, "7");
  assert.equal(http.requests[0].headers.authorization, "Bearer at-1");
  await assert.rejects(source.getMeta("folder-0001"), expectCode("file_unsupported"));
  await assert.rejects(source.getMeta("../../etc"), expectCode("invalid_request"));
});

test("a Google Doc is exported to .docx with provenance and a content hash", async () => {
  const content = "PK\u0003\u0004 fake docx";
  const http = new FakeHttp()
    .on("GET", u => u.startsWith(`${FILES}/gdoc-00001/export`), () => bytes(200, content))
    .on("GET", `${FILES}/gdoc-00001`, () => meta("gdoc-00001", GOOGLE_DOC, { name: "Master Services Agreement" }));
  const { source } = drive(http);
  const file = await source.fetch("gdoc-00001", { acceptMimeTypes: [DOCX] });
  const exportUrl = new URL(http.requests[1].url);
  assert.equal(exportUrl.searchParams.get("mimeType"), DOCX);
  assert.equal(file.mimeType, DOCX);
  assert.equal(file.exportedFrom, GOOGLE_DOC);
  assert.equal(file.fileName, "Master Services Agreement.docx");
  assert.equal(file.sha256, createHash("sha256").update(content).digest("hex"));
  assert.equal(file.meta.revision, "7");
  assert.equal(file.fetchedAt, new Date(NOW).toISOString());
});

test("unsupported and oversized files are refused before any download", async () => {
  const http = new FakeHttp()
    .on("GET", `${FILES}/sheet-00001`, () => meta("sheet-00001", "application/vnd.google-apps.spreadsheet"))
    .on("GET", `${FILES}/image-00001`, () => meta("image-00001", "image/png"))
    .on("GET", `${FILES}/large-00001`, () => meta("large-00001", "application/pdf", { size: String(30 * 1024 * 1024) }));
  const { source } = drive(http);
  await assert.rejects(source.fetch("sheet-00001"), expectCode("file_unsupported"));
  await assert.rejects(source.fetch("image-00001", { acceptMimeTypes: ["application/pdf"] }), expectCode("file_unsupported"));
  await assert.rejects(source.fetch("large-00001", { maxBytes: 25 * 1024 * 1024 }), expectCode("file_too_large"));
  assert.equal(http.count(r => r.url.includes("alt=media") || r.url.includes("/export")), 0);
});

test("a body that grows past the cap is cut off mid-stream", async () => {
  const http = new FakeHttp()
    .on("GET", u => u.includes("alt=media"), () => bytes(200, new Uint8Array(2048)))
    .on("GET", `${FILES}/pdf-000001`, () => meta("pdf-000001", "application/pdf"));
  await assert.rejects(drive(http).source.fetch("pdf-000001", { maxBytes: 1024 }), expectCode("file_too_large"));
});

test("a 401 refreshes the token once and retries; a second 401 means reconnect", async () => {
  const http = new FakeHttp()
    .on("GET", `${FILES}/pdf-000001`, () => json(401, { error: { code: 401 } }), 1)
    .on("GET", `${FILES}/pdf-000001`, r => r.headers.authorization === "Bearer at-2" ? meta("pdf-000001", "application/pdf") : json(401, {}));
  const { source, calls } = drive(http, ["at-1", "at-2"]);
  assert.equal((await source.getMeta("pdf-000001")).ref, "pdf-000001");
  assert.deepEqual(calls.map(c => c.rejected ?? null), [null, "at-1"]);

  const always401 = new FakeHttp().on("GET", FILES, () => json(401, {}));
  await assert.rejects(drive(always401, ["a", "b"]).source.getMeta("pdf-000001"), expectCode("reauth_required"));
});

test("rate limits and outages are retried; Drive errors map to stable codes", async () => {
  const flaky = new FakeHttp()
    .on("GET", FILES, () => json(429, { error: { errors: [{ reason: "userRateLimitExceeded" }] } }), 1)
    .on("GET", FILES, () => json(503, {}), 1)
    .on("GET", FILES, () => meta("pdf-000001", "application/pdf"));
  assert.equal((await drive(flaky).source.getMeta("pdf-000001")).ref, "pdf-000001");
  assert.equal(flaky.requests.length, 3);

  const cases: Array<[Response, string]> = [
    [json(404, { error: { code: 404 } }), "file_not_found"],
    [json(403, { error: { errors: [{ reason: "appNotAuthorizedToFile" }] } }), "file_not_accessible"],
    [json(403, { error: { errors: [{ reason: "exportSizeLimitExceeded" }] } }), "file_too_large"],
    [json(403, { error: { errors: [{ reason: "fileNotDownloadable" }] } }), "file_unsupported"],
    [json(400, { error: { errors: [{ reason: "badRequest" }] } }), "upstream_error"],
  ];
  for (const [response, code] of cases) {
    const http = new FakeHttp().on("GET", FILES, () => response.clone());
    await assert.rejects(drive(http).source.getMeta("pdf-000001"), expectCode(code));
    assert.equal(http.requests.length, 1, `${code} must not be retried`);
  }
});

test("search asks Drive for names containing every word, newest first, only importable types", async () => {
  const http = new FakeHttp().on("GET", u => u.startsWith(`${FILES}?`), () => json(200, { files: [
    { id: "doc-000001", name: "Vendor MSA 2026", mimeType: GOOGLE_DOC, modifiedTime: "2026-12-01T00:00:00Z", version: "3" },
    { name: "no id is skipped" },
  ] }));
  const found = await drive(http).source.search("the Vendor_MSA's 2026.docx", { limit: 5 });
  assert.deepEqual(found.map(f => [f.ref, f.name, f.revision]), [["doc-000001", "Vendor MSA 2026", "3"]]);
  const url = new URL(http.requests[0].url);
  const q = url.searchParams.get("q")!;
  const words = [...q.matchAll(/name contains '([^']*)'/g)].map(m => m[1]);
  assert.deepEqual(words, ["the", "vendor", "msa", "2026"], "split into words; one-letter words and the extension dropped");
  assert.ok(q.includes("trashed = false") && q.includes(`mimeType = '${GOOGLE_DOC}'`) && !q.includes("folder"));
  assert.equal(url.searchParams.get("orderBy"), "modifiedTime desc");
  assert.equal(url.searchParams.get("pageSize"), "5");
});

test("search escapes quotes so a name cannot change the query", async () => {
  const http = new FakeHttp().on("GET", u => u.startsWith(`${FILES}?`), () => json(200, { files: [] }));
  await drive(http).source.search("o'brien' or name contains 'x");
  const q = new URL(http.requests[0].url).searchParams.get("q")!;
  const words = [...q.matchAll(/name contains '([^']*)'/g)].map(m => m[1]);
  assert.deepEqual(words, ["brien", "or", "name", "contains"], "quotes never reach the query; injected text is just words");
  assert.deepEqual(await drive(http).source.search("!!"), []);
  assert.equal(http.requests.length, 1, "a query with no words does not call Drive");
});

test("a caller's cancellation stops the request", async () => {
  const controller = new AbortController();
  controller.abort(new Error("user cancelled"));
  const http = new FakeHttp().on("GET", FILES, () => meta("pdf-000001", "application/pdf"));
  await assert.rejects(drive(http).source.getMeta("pdf-000001", { signal: controller.signal }), /user cancelled/);
});

const UPLOAD_FILES = "https://www.googleapis.com/upload/drive/v3/files";

test("GoogleDriveSink uploads a .docx and converts it to a native Google Doc when requested", async () => {
  const http = new FakeHttp().on("POST", u => u.startsWith(UPLOAD_FILES), () =>
    json(200, {
      id: "gdoc-98765432",
      name: "MSA - suggested changes",
      mimeType: GOOGLE_DOC,
      version: "1",
      webViewLink: "https://docs.google.com/document/d/gdoc-98765432/edit",
    }));
  const sink = new GoogleDriveSink({ token: async () => "access-1", fetch: http.fetch, now: () => NOW });
  const created = await sink.upload({
    name: "MSA - suggested changes",
    mimeType: DOCX,
    bytes: Buffer.from("PK-docx-payload"),
    convertToNative: true,
  });

  assert.equal(created.ref, "gdoc-98765432");
  assert.equal(created.mimeType, GOOGLE_DOC);
  assert.equal(created.webUrl, "https://docs.google.com/document/d/gdoc-98765432/edit");
  assert.equal(http.requests.length, 1);
  assert.match(http.requests[0]!.headers["content-type"] ?? "", /^multipart\/related; boundary=lora_drive_/);
  const rawBody = Buffer.from(http.requests[0]!.body ?? "").toString("utf8");
  assert.ok(rawBody.includes(`"mimeType":"${GOOGLE_DOC}"`), "multipart metadata asks Google to convert to a Google Doc");
  assert.ok(rawBody.includes("PK-docx-payload"), "multipart body carries the DOCX bytes");
});

test("GoogleDriveSink refuses empty, oversized, or invalid-folder uploads before sending HTTP", async () => {
  const http = new FakeHttp();
  const sink = new GoogleDriveSink({ token: async () => "access-1", fetch: http.fetch, now: () => NOW });

  await assert.rejects(
    sink.upload({ name: "empty.docx", mimeType: DOCX, bytes: Buffer.alloc(0) }),
    expectCode("invalid_request"),
  );
  await assert.rejects(
    sink.upload({ name: "huge.docx", mimeType: DOCX, bytes: Buffer.alloc(26 * 1024 * 1024) }),
    expectCode("file_too_large"),
  );
  await assert.rejects(
    sink.upload({ name: "bad-folder.docx", mimeType: DOCX, bytes: Buffer.from("ok"), folderId: "bad/id" }),
    expectCode("invalid_request"),
  );
  assert.equal(http.requests.length, 0);
});

test("GoogleDriveSink refreshes once on 401; a second 401 requires reconnect and 503 is not retried", async () => {
  let refreshed = 0;
  const http401 = new FakeHttp()
    .on("POST", u => u.startsWith(UPLOAD_FILES), () => json(401, { error: { code: 401 } }), 1)
    .on("POST", u => u.startsWith(UPLOAD_FILES), () => json(200, { id: "doc-11111111", name: "Saved", mimeType: GOOGLE_DOC }));
  const sinkOk = new GoogleDriveSink({
    token: async opts => { if (opts?.rejected) refreshed++; return refreshed ? "access-2" : "access-1"; },
    fetch: http401.fetch,
  });
  const saved = await sinkOk.upload({ name: "Saved", mimeType: DOCX, bytes: Buffer.from("ok"), convertToNative: true });
  assert.equal(saved.ref, "doc-11111111");
  assert.equal(refreshed, 1);

  const httpRevoked = new FakeHttp().on("POST", u => u.startsWith(UPLOAD_FILES), () => json(401, { error: { code: 401 } }));
  const sinkRevoked = new GoogleDriveSink({ token: async () => "stale", fetch: httpRevoked.fetch });
  await assert.rejects(
    sinkRevoked.upload({ name: "Saved", mimeType: DOCX, bytes: Buffer.from("ok") }),
    expectCode("reauth_required"),
  );
  assert.equal(httpRevoked.requests.length, 2);

  const http503 = new FakeHttp().on("POST", u => u.startsWith(UPLOAD_FILES), () => json(503, {}));
  const sink503 = new GoogleDriveSink({ token: async () => "access-1", fetch: http503.fetch });
  await assert.rejects(
    sink503.upload({ name: "Saved", mimeType: DOCX, bytes: Buffer.from("ok") }),
    expectCode("upstream_unavailable"),
  );
  assert.equal(http503.requests.length, 1, "non-idempotent POST must not be retried on 503");
});

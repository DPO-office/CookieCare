import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { SecretBox, SecretBoxError } from "../crypto/secret-box.js";
import { readConnectorsConfig } from "../config.js";

test("seal/open round-trips and never stores the plaintext", () => {
  const box = new SecretBox([{ id: "k1", key: randomBytes(32) }]);
  const sealed = box.seal("refresh-token-123", "credential:conn_a");
  assert.ok(!sealed.includes("refresh-token-123"));
  assert.match(sealed, /^sb1\.k1\./);
  assert.equal(box.open(sealed, "credential:conn_a"), "refresh-token-123");
  // Fresh data key and IV each time.
  assert.notEqual(box.seal("x", "c"), box.seal("x", "c"));
});

test("a sealed value is bound to its context: copying it to another row fails", () => {
  const box = new SecretBox([{ id: "k1", key: randomBytes(32) }]);
  const sealed = box.seal("token", "credential:conn_a");
  assert.throws(() => box.open(sealed, "credential:conn_b"), SecretBoxError);
});

test("tampering with either layer is detected", () => {
  const box = new SecretBox([{ id: "k1", key: randomBytes(32) }]);
  const parts = box.seal("token", "c").split(".");
  const flip = (segment: string) => {
    const raw = Buffer.from(segment, "base64url");
    raw[raw.length - 1] ^= 1;
    return raw.toString("base64url");
  };
  assert.throws(() => box.open([parts[0], parts[1], flip(parts[2]), parts[3]].join("."), "c"), SecretBoxError);
  assert.throws(() => box.open([parts[0], parts[1], parts[2], flip(parts[3])].join("."), "c"), SecretBoxError);
  assert.throws(() => box.open("garbage", "c"), SecretBoxError);
});

test("key rotation: old values open with a retired key and are flagged for re-sealing", () => {
  const oldKey = randomBytes(32);
  const before = new SecretBox([{ id: "k1", key: oldKey }]);
  const sealed = before.seal("token", "c");
  const after = new SecretBox([{ id: "k2", key: randomBytes(32) }, { id: "k1", key: oldKey }]);
  assert.equal(after.open(sealed, "c"), "token");
  assert.equal(after.needsRotation(sealed), true);
  assert.equal(after.needsRotation(after.seal("token", "c")), false);
  // A key that was removed entirely cannot open old values.
  assert.throws(() => new SecretBox([{ id: "k3", key: randomBytes(32) }]).open(sealed, "c"), /not configured/);
});

test("key list parsing validates ids and key length", () => {
  const key = randomBytes(32);
  const box = SecretBox.fromKeyList(`k2:${key.toString("base64")}, k1:${randomBytes(32).toString("base64url")}`);
  assert.equal(box.activeKey, "k2");
  assert.throws(() => SecretBox.fromKeyList(`k1:${randomBytes(16).toString("base64")}`), /32 bytes/);
  assert.throws(() => SecretBox.fromKeyList("no-separator"), /<id>:<base64 key>/);
  assert.throws(() => SecretBox.fromKeyList(`bad id:${key.toString("base64")}`), /Invalid master key id/);
  assert.throws(() => SecretBox.fromKeyList(`k1:${key.toString("base64")},k1:${key.toString("base64")}`), /Duplicate/);
});

const GOOGLE_ENV = {
  CONNECTORS_ENCRYPTION_KEYS: `k1:${randomBytes(32).toString("base64")}`,
  GOOGLE_CONNECTOR_CLIENT_ID: "client.apps.googleusercontent.com",
  GOOGLE_CONNECTOR_CLIENT_SECRET: "secret",
  GOOGLE_CONNECTOR_REDIRECT_URI: "https://app.example.com/api/connectors/google-drive/callback",
  GOOGLE_PICKER_API_KEY: "picker-key",
  GOOGLE_PICKER_APP_ID: "123456789012",
};

test("config: nothing set means connectors are off without errors", () => {
  const config = readConnectorsConfig({});
  assert.equal(config.google, null);
  assert.deepEqual(config.problems, []);
});

test("config: a complete Google setup is accepted and the app origin defaults to the redirect origin", () => {
  const config = readConnectorsConfig({ ...GOOGLE_ENV, NODE_ENV: "production" });
  assert.deepEqual(config.problems, []);
  assert.equal(config.google?.pickerAppId, "123456789012");
  assert.equal(config.appOrigin, "https://app.example.com");
});

test("config: partial, insecure or inconsistent setups are reported", () => {
  const partial = readConnectorsConfig({ GOOGLE_CONNECTOR_CLIENT_ID: "x" });
  assert.match(partial.problems.join("\n"), /partly configured.*GOOGLE_CONNECTOR_CLIENT_SECRET/);

  const noKeys = readConnectorsConfig({ ...GOOGLE_ENV, CONNECTORS_ENCRYPTION_KEYS: "" });
  assert.match(noKeys.problems.join("\n"), /CONNECTORS_ENCRYPTION_KEYS is required/);

  const http = readConnectorsConfig({ ...GOOGLE_ENV, GOOGLE_CONNECTOR_REDIRECT_URI: "http://app.example.com/api/connectors/google-drive/callback" });
  assert.match(http.problems.join("\n"), /must use https/);

  const localhostProd = readConnectorsConfig({ ...GOOGLE_ENV, NODE_ENV: "production",
    GOOGLE_CONNECTOR_REDIRECT_URI: "http://localhost:3000/api/connectors/google-drive/callback" });
  assert.match(localhostProd.problems.join("\n"), /localhost in production/);

  const localhostDev = readConnectorsConfig({ ...GOOGLE_ENV, GOOGLE_CONNECTOR_REDIRECT_URI: "http://localhost:3000/api/connectors/google-drive/callback" });
  assert.deepEqual(localhostDev.problems, []);

  const wrongPath = readConnectorsConfig({ ...GOOGLE_ENV, GOOGLE_CONNECTOR_REDIRECT_URI: "https://app.example.com/callback" });
  assert.match(wrongPath.problems.join("\n"), /must end with/);

  const appId = readConnectorsConfig({ ...GOOGLE_ENV, GOOGLE_PICKER_APP_ID: "my-project" });
  assert.match(appId.problems.join("\n"), /project number/);
});

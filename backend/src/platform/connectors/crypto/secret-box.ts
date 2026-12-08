import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Envelope encryption for connector secrets (OAuth tokens, PKCE verifiers).
 *
 * Each secret gets its own random 256-bit data key. The secret is encrypted with the data key and the data key is
 * encrypted ("wrapped") with a master key, both with AES-256-GCM. Only the wrapped data key is stored, so:
 *  - rotating the master key means re-wrapping 32-byte keys, not re-encrypting payloads;
 *  - moving the master key to a KMS later only changes `wrap`/`unwrap`.
 *
 * Every seal is bound to a `context` string (for example "credential:conn_123") through GCM's additional
 * authenticated data. A sealed value copied onto another row fails to open, so a database writer cannot swap one
 * user's tokens onto another user's connection.
 *
 * Sealed format (ASCII, safe for a TEXT column):
 *   sb1.<keyId>.<base64url(wrapIv | wrapTag | wrappedDataKey)>.<base64url(iv | tag | ciphertext)>
 */

const VERSION = "sb1";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;

export interface MasterKey {
  id: string;
  key: Buffer;
}

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretBoxError";
  }
}

export class SecretBox {
  private readonly keys: Map<string, Buffer>;
  private readonly activeKeyId: string;

  /** The first key is the active one (used to seal); the rest only open older values. */
  constructor(keys: MasterKey[]) {
    if (!keys.length) throw new SecretBoxError("At least one master key is required");
    this.keys = new Map();
    for (const { id, key } of keys) {
      if (!KEY_ID.test(id)) throw new SecretBoxError(`Invalid master key id "${id}"`);
      if (key.length !== KEY_BYTES) throw new SecretBoxError(`Master key "${id}" must be ${KEY_BYTES} bytes`);
      if (this.keys.has(id)) throw new SecretBoxError(`Duplicate master key id "${id}"`);
      this.keys.set(id, Buffer.from(key));
    }
    this.activeKeyId = keys[0].id;
  }

  /**
   * Parses `id:base64key[,id:base64key…]` (first = active). Keys are 32 random bytes, base64 or base64url encoded,
   * e.g. generated with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.
   */
  static fromKeyList(value: string): SecretBox {
    const keys = value.split(",").map(part => part.trim()).filter(Boolean).map(part => {
      const separator = part.indexOf(":");
      if (separator <= 0) throw new SecretBoxError("Each master key must be written as <id>:<base64 key>");
      const id = part.slice(0, separator);
      const key = Buffer.from(part.slice(separator + 1).replace(/-/g, "+").replace(/_/g, "/"), "base64");
      return { id, key };
    });
    return new SecretBox(keys);
  }

  seal(plaintext: string, context: string): string {
    const masterKey = this.keys.get(this.activeKeyId)!;
    const dataKey = randomBytes(KEY_BYTES);
    try {
      const aad = this.aad(this.activeKeyId, context);
      const wrapped = encrypt(masterKey, dataKey, aad);
      const payload = encrypt(dataKey, Buffer.from(plaintext, "utf8"), aad);
      return [VERSION, this.activeKeyId, wrapped.toString("base64url"), payload.toString("base64url")].join(".");
    } finally {
      dataKey.fill(0);
    }
  }

  open(sealed: string, context: string): string {
    const parts = sealed.split(".");
    if (parts.length !== 4 || parts[0] !== VERSION) throw new SecretBoxError("Unrecognised sealed value");
    const [, keyId, wrappedPart, payloadPart] = parts;
    const masterKey = this.keys.get(keyId);
    if (!masterKey) throw new SecretBoxError(`Master key "${keyId}" is not configured`);
    const aad = this.aad(keyId, context);
    let dataKey: Buffer | null = null;
    try {
      dataKey = decrypt(masterKey, Buffer.from(wrappedPart, "base64url"), aad);
      return decrypt(dataKey, Buffer.from(payloadPart, "base64url"), aad).toString("utf8");
    } catch (error) {
      if (error instanceof SecretBoxError) throw error;
      throw new SecretBoxError("Sealed value failed authentication");
    } finally {
      dataKey?.fill(0);
    }
  }

  /** The id of the master key a sealed value was written with. */
  keyIdOf(sealed: string): string | null {
    const parts = sealed.split(".");
    return parts.length === 4 && parts[0] === VERSION ? parts[1] : null;
  }

  /** True when the value was sealed with a key other than the active one and should be re-sealed. */
  needsRotation(sealed: string): boolean {
    return this.keyIdOf(sealed) !== this.activeKeyId;
  }

  get activeKey(): string {
    return this.activeKeyId;
  }

  private aad(keyId: string, context: string): Buffer {
    return Buffer.from(`${VERSION}|${keyId}|${context}`, "utf8");
  }
}

function encrypt(key: Buffer, plaintext: Buffer, aad: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function decrypt(key: Buffer, blob: Buffer, aad: Buffer): Buffer {
  if (blob.length < IV_BYTES + TAG_BYTES) throw new SecretBoxError("Sealed value is truncated");
  const decipher = createDecipheriv(ALGORITHM, key, blob.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

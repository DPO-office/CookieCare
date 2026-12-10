import pg from "pg";
import { config } from "./index.js";

const { Pool } = pg;

const emptyResult = {
  rows: [] as unknown[],
  rowCount: 0,
  command: "SELECT",
  oid: 0,
  fields: [],
};

function createStubPool(): pg.Pool {
  const stubClient = {
    query: async () => emptyResult,
    release: () => undefined,
    on: () => undefined,
  };

  return {
    query: async () => emptyResult,
    connect: async () => stubClient,
    on: () => undefined,
    end: async () => undefined,
  } as unknown as pg.Pool;
}

const rawConnectionString = (config.databaseUrl || "").trim();
const isNeon = rawConnectionString.includes("neon.tech");
const isPooler = rawConnectionString.includes("-pooler.");
// Cloud SQL server certificates chain to Google's Cloud SQL CA, which Node does not trust by default.
// DB_SSL_CA holds that CA (PEM: `gcloud sql instances describe <instance> --format="value(serverCaCert.cert)"`).
// The chain is verified; the host name is not, since the app connects by private IP and the certificate
// does not name that IP (libpq's verify-ca).
const sslCa = process.env.DB_SSL_CA?.replace(/\\n/g, "\n").trim();
const wantsSsl =
  isNeon ||
  !!sslCa ||
  /[?&]sslmode=(require|verify-full|verify-ca|prefer)/i.test(rawConnectionString) ||
  /[?&]sslrejectunauthorized=/i.test(rawConnectionString);

// Strip URL ssl params so they don't conflict with Pool-level ssl config.
// Corporate proxies (e.g. Zscaler) re-sign TLS certs, so Node cannot verify
// the Cloud SQL leaf unless rejectUnauthorized is disabled for local/dev use.
let connectionString = rawConnectionString
  .replace(/[?&]sslmode=[^&]*/gi, "")
  .replace(/[?&]sslrejectunauthorized=[^&]*/gi, "")
  .replace(/[?&]$/, "")
  .replace(/\?$/, "");

if (isNeon && isPooler && !connectionString.includes("pgbouncer=true")) {
  connectionString += (connectionString.includes("?") ? "&" : "?") + "pgbouncer=true";
}

const envPoolMax = Number(process.env.DB_POOL_MAX);
const poolMax = Number.isFinite(envPoolMax) && envPoolMax > 0
  ? envPoolMax
  : isNeon || config.nodeEnv !== "production"
    ? 8
    : 20;

export const pool = config.skipDb
  ? createStubPool()
  : new Pool({
      connectionString,
      ssl: sslCa
        ? { ca: sslCa, rejectUnauthorized: true, checkServerIdentity: () => undefined }
        : wantsSsl ? { rejectUnauthorized: config.nodeEnv === "production" } : undefined,
      max: poolMax,
      idleTimeoutMillis:
        Number(process.env.DB_IDLE_TIMEOUT_MS) ||
        (isNeon ? 10000 : config.nodeEnv !== "production" ? 15000 : 30000),
      connectionTimeoutMillis: 30000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 5000,
      query_timeout: Number(process.env.DB_QUERY_TIMEOUT_MS) || 60000,
    });

if (!config.skipDb) {
  pool.on("error", (err) => {
    console.error("Unexpected database pool error:", err.message);
  });

  // Checked-out clients emit 'error' when the remote closes the socket
  // (Neon idle timeout, PgBouncer, TLS intercept). Without a listener,
  // Node treats that as an unhandled error and exits the process.
  pool.on("connect", (client) => {
    client.on("error", (err) => {
      console.error("Unexpected database client error:", err.message);
    });
  });
}

const TRANSIENT_DB_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
]);

const TRANSIENT_DB_MESSAGE_RE =
  /connection terminated unexpectedly|connection terminated due to connection timeout|client has encountered a connection error|server closed the connection unexpectedly|the database system is starting up|terminating connection due to|socket hang up|read ECONNRESET|write EPIPE|write ECONNRESET|timeout exceeded when trying to connect/i;

function matchesTransientDbError(candidate: unknown): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const record = candidate as { code?: unknown; message?: unknown };
  if (typeof record.code === "string" && TRANSIENT_DB_CODES.has(record.code)) {
    return true;
  }
  if (typeof record.message === "string" && TRANSIENT_DB_MESSAGE_RE.test(record.message)) {
    return true;
  }
  return false;
}

/** Returns true when a DB error indicates a dropped socket or transient disconnect safe to retry. */
export function isTransientDbError(err: unknown): boolean {
  if (matchesTransientDbError(err)) return true;
  if (err && typeof err === "object" && "cause" in err) {
    return matchesTransientDbError((err as { cause?: unknown }).cause);
  }
  return false;
}

export interface DbRetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  label?: string;
}

/** Retries an operation on transient DB socket/connection failures with bounded exponential backoff. */
export async function withDbRetry<T>(
  fn: () => Promise<T>,
  options: DbRetryOptions = {}
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 250);
  const label = options.label ? ` (${options.label})` : "";

  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt < attempts && isTransientDbError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[db] transient error${label}, retrying (${attempt}/${attempts - 1}): ${msg}`
        );
        const delayMs = Math.min(2000, baseDelayMs * 2 ** (attempt - 1));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Wraps a queryable target so each query retries transient disconnects while calling
 * target.query dynamically at invocation time (preserving initQueryLogger patching).
 */
export function createRetryingQueryable<
  T extends { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> }
>(
  target: T,
  label = "query"
): { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> } {
  return {
    query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> {
      return withDbRetry(
        () => (params === undefined ? target.query(sql) : target.query(sql, params)),
        { label }
      );
    },
  };
}

export function isDatabaseQuotaError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  const message = e?.message ?? "";
  return e?.code === "53000" || /data transfer quota/i.test(message);
}

export const hasConnectionString = !!connectionString;

// Small delay to allow the pool to initialize before first use.
// This helps prevent race conditions in serverless environments.
export const waitForPool = async (retries = 10, delay = 500): Promise<void> => {
  for (let i = 0; i < retries; i++) {
    try {
      const client = await pool.connect();
      client.release();
      return;
    } catch (err) {
      if (i === retries - 1) throw err;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
};

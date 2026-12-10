import { SecretBox, SecretBoxError } from "./crypto/secret-box.js";
import type { ServiceAccountKey } from "./providers/google/service-account.js";
import { parseServiceAccountKey } from "./providers/google/service-account.js";
import type { DriveAccess } from "./providers/google/google-oauth.js";

/**
 * Connector configuration, read once from the environment.
 *
 *   CONNECTORS_ENCRYPTION_KEYS      id:base64key[,id:base64key…]  first = active; 32-byte keys. Required for any connector.
 *   GOOGLE_CONNECTOR_CLIENT_ID      OAuth client (type "Web application") from Google Cloud
 *   GOOGLE_CONNECTOR_CLIENT_SECRET
 *   GOOGLE_CONNECTOR_REDIRECT_URI   https://<app>/api/connectors/google-drive/callback (must match Google Cloud exactly)
 *   GOOGLE_PICKER_API_KEY           API key restricted to the Picker API and the app's HTTP referrer
 *   GOOGLE_PICKER_APP_ID            the Google Cloud project NUMBER (Picker grants drive.file access to this app)
 *   CONNECTORS_APP_ORIGIN           the app's public origin: where OAuth results are sent and MCP sign-ins redirect to
 *                                   (default: the Google redirect URI's origin). Needed for MCP apps with sign-in.
 *   CONNECTORS_MCP_ALLOW_PRIVATE    development only: let MCP apps run on http / localhost / private addresses
 *   GOOGLE_DRIVE_ACCESS             "picked" (default: only files the user picks) or "full" (the whole Drive: a restricted
 *                                   Google scope; fine internally or in Testing mode, needs Google's security assessment
 *                                   before a public launch). Users connected before a change must reconnect.
 *   GOOGLE_LORA_SERVICE_ACCOUNT_KEY optional: JSON key (or base64 of it) of LORA's own Google service account. When set,
 *                                   LORA edits Google Docs under its own name (version history and comments say LORA).
 *
 * Nothing set → connectors are simply off. Partly set → a configuration error: fatal in production, a warning (and
 * connectors off) in development, so a half-configured deployment never runs with surprising behaviour.
 */

export interface GoogleDriveConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  pickerApiKey: string;
  pickerAppId: string;
  /** How much of each user's Drive the app asks for. */
  access: DriveAccess;
}

export interface ConnectorsConfig {
  secretBox: SecretBox | null;
  appOrigin: string | null;
  google: GoogleDriveConfig | null;
  /** LORA's own Google account for editing Google Docs; null = Google Docs edits are off (Word files still work). */
  googleAgent: ServiceAccountKey | null;
  /** Development only: MCP apps may use http and private addresses. */
  mcpAllowPrivate: boolean;
  /** Configuration mistakes; when non-empty no connector is enabled. */
  problems: string[];
}

type Env = Record<string, string | undefined>;

const GOOGLE_KEYS = {
  clientId: "GOOGLE_CONNECTOR_CLIENT_ID",
  clientSecret: "GOOGLE_CONNECTOR_CLIENT_SECRET",
  redirectUri: "GOOGLE_CONNECTOR_REDIRECT_URI",
  pickerApiKey: "GOOGLE_PICKER_API_KEY",
  pickerAppId: "GOOGLE_PICKER_APP_ID",
} as const satisfies Record<Exclude<keyof GoogleDriveConfig, "access">, string>;

const value = (env: Env, key: string) => env[key]?.trim() || "";

function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

export function readConnectorsConfig(env: Env = process.env): ConnectorsConfig {
  const problems: string[] = [];
  const production = (env.NODE_ENV || "development") === "production";

  let secretBox: SecretBox | null = null;
  const keyList = value(env, "CONNECTORS_ENCRYPTION_KEYS");
  if (keyList) {
    try {
      secretBox = SecretBox.fromKeyList(keyList);
    } catch (error) {
      problems.push(`CONNECTORS_ENCRYPTION_KEYS is invalid: ${error instanceof SecretBoxError ? error.message : "unreadable"}`);
    }
  }

  let google: GoogleDriveConfig | null = null;
  const googleValues = Object.fromEntries(Object.entries(GOOGLE_KEYS).map(([field, key]) => [field, value(env, key)])) as
    Record<keyof typeof GOOGLE_KEYS, string>;
  const missing = Object.entries(GOOGLE_KEYS).filter(([field]) => !googleValues[field as keyof typeof GOOGLE_KEYS]).map(([, key]) => key);
  if (missing.length && missing.length < Object.keys(GOOGLE_KEYS).length) {
    problems.push(`Google Drive connector is partly configured; missing ${missing.join(", ")}`);
  } else if (!missing.length) {
    const access = (value(env, "GOOGLE_DRIVE_ACCESS") || "picked").toLowerCase();
    if (access !== "picked" && access !== "full") problems.push("GOOGLE_DRIVE_ACCESS must be picked or full");
    google = { ...googleValues, access: access === "full" ? "full" : "picked" };
    let redirect: URL | null = null;
    try {
      redirect = new URL(google.redirectUri);
    } catch {
      problems.push("GOOGLE_CONNECTOR_REDIRECT_URI is not a valid URL");
    }
    if (redirect) {
      if (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && isLocalHost(redirect.hostname))) {
        problems.push("GOOGLE_CONNECTOR_REDIRECT_URI must use https (http is allowed only for localhost)");
      }
      if (production && isLocalHost(redirect.hostname)) {
        problems.push("GOOGLE_CONNECTOR_REDIRECT_URI points at localhost in production");
      }
      if (!redirect.pathname.endsWith("/api/connectors/google-drive/callback")) {
        problems.push("GOOGLE_CONNECTOR_REDIRECT_URI must end with /api/connectors/google-drive/callback");
      }
    }
    if (!/^\d+$/.test(google.pickerAppId)) problems.push("GOOGLE_PICKER_APP_ID must be the numeric Google Cloud project number");
    if (!secretBox && !keyList) problems.push("CONNECTORS_ENCRYPTION_KEYS is required when a connector is configured");
  }

  let appOrigin: string | null = null;
  const explicitOrigin = value(env, "CONNECTORS_APP_ORIGIN");
  try {
    if (explicitOrigin) appOrigin = new URL(explicitOrigin).origin;
    else if (google) appOrigin = new URL(google.redirectUri).origin;
  } catch {
    problems.push("CONNECTORS_APP_ORIGIN is not a valid URL");
  }

  let googleAgent: ServiceAccountKey | null = null;
  const agentKey = value(env, "GOOGLE_LORA_SERVICE_ACCOUNT_KEY");
  if (agentKey) {
    try {
      googleAgent = parseServiceAccountKey(agentKey);
    } catch (error) {
      // The message never includes the key itself.
      problems.push(`GOOGLE_LORA_SERVICE_ACCOUNT_KEY ${error instanceof Error ? error.message : "is unreadable"}`);
    }
    if (!google) problems.push("GOOGLE_LORA_SERVICE_ACCOUNT_KEY is set but the Google Drive connector is not configured");
  }

  const mcpAllowPrivate = ["1", "true"].includes(value(env, "CONNECTORS_MCP_ALLOW_PRIVATE").toLowerCase());
  if (mcpAllowPrivate && production) problems.push("CONNECTORS_MCP_ALLOW_PRIVATE must not be set in production");

  return { secretBox, appOrigin, google, googleAgent, mcpAllowPrivate, problems };
}

let cached: ConnectorsConfig | null = null;

export function connectorsConfig(): ConnectorsConfig {
  cached ??= readConnectorsConfig();
  return cached;
}

/** Called at server start. Throws in production on any configuration problem; warns otherwise. */
export function validateConnectorsEnv(log: { warn(message: string): void; info(message: string): void } = console): void {
  const config = connectorsConfig();
  if (config.problems.length) {
    const message = `Connector configuration problems:\n  - ${config.problems.join("\n  - ")}`;
    if ((process.env.NODE_ENV || "development") === "production") throw new Error(message);
    log.warn(`${message}\nConnectors are disabled until this is fixed.`);
    return;
  }
  if (!config.secretBox) {
    log.info("Connectors: off (CONNECTORS_ENCRYPTION_KEYS not set).");
    return;
  }
  log.info(`Connectors: ${config.google ? `Google Drive enabled (${config.google.access === "full" ? "full Drive access" : "picked files only"})`
    : "Google Drive not configured"}${config.googleAgent
    ? `; Google Docs edits as ${config.googleAgent.clientEmail}` : ""}; MCP apps ${config.appOrigin
    ? "enabled" : "enabled without sign-in support (set CONNECTORS_APP_ORIGIN)"}.`);
}

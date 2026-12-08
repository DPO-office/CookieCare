import { SecretBox, SecretBoxError } from "./crypto/secret-box.js";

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
}

export interface ConnectorsConfig {
  secretBox: SecretBox | null;
  appOrigin: string | null;
  google: GoogleDriveConfig | null;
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
} as const satisfies Record<keyof GoogleDriveConfig, string>;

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
    Record<keyof GoogleDriveConfig, string>;
  const missing = Object.entries(GOOGLE_KEYS).filter(([field]) => !googleValues[field as keyof GoogleDriveConfig]).map(([, key]) => key);
  if (missing.length && missing.length < Object.keys(GOOGLE_KEYS).length) {
    problems.push(`Google Drive connector is partly configured; missing ${missing.join(", ")}`);
  } else if (!missing.length) {
    google = googleValues;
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

  const mcpAllowPrivate = ["1", "true"].includes(value(env, "CONNECTORS_MCP_ALLOW_PRIVATE").toLowerCase());
  if (mcpAllowPrivate && production) problems.push("CONNECTORS_MCP_ALLOW_PRIVATE must not be set in production");

  return { secretBox, appOrigin, google, mcpAllowPrivate, problems };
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
  log.info(`Connectors: ${config.google ? "Google Drive enabled" : "Google Drive not configured"}; MCP apps ${config.appOrigin
    ? "enabled" : "enabled without sign-in support (set CONNECTORS_APP_ORIGIN)"}.`);
}

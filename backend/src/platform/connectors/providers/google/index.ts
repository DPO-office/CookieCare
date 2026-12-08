import type { GoogleDriveConfig } from "../../config.js";
import { CONNECTOR_CATALOG } from "../../core/registry.js";
import type { ConnectorDefinition } from "../../core/provider.js";
import type { FetchLike } from "../../runtime/http.js";
import { GoogleDriveSink, GoogleDriveSource } from "./google-drive.js";
import { GoogleOAuth } from "./google-oauth.js";

export function googleDriveConnector(config: GoogleDriveConfig, deps: { fetch: FetchLike; now?: () => number }): ConnectorDefinition {
  const entry = CONNECTOR_CATALOG.find(item => item.id === "google-drive")!;
  return {
    ...entry,
    kind: "native",
    auth: "oauth",
    capabilities: ["document_source", "document_sink"],
    oauth: new GoogleOAuth({ clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri,
      fetch: deps.fetch, now: deps.now }),
    documentSource: token => new GoogleDriveSource({ token, fetch: deps.fetch, now: deps.now }),
    documentSink: token => new GoogleDriveSink({ token, fetch: deps.fetch, now: deps.now }),
    // The Google Picker runs in the browser with a short-lived drive.file token. The API key and project number are
    // public identifiers (the key is restricted to the Picker API and this site in Google Cloud).
    pickerConfig: accessToken => ({
      kind: "google-picker",
      accessToken,
      developerKey: config.pickerApiKey,
      appId: config.pickerAppId,
      clientId: config.clientId,
    }),
  };
}

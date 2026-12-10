import type { GoogleDriveConfig } from "../../config.js";
import { CONNECTOR_CATALOG } from "../../core/registry.js";
import type { ConnectorDefinition } from "../../core/provider.js";
import type { FetchLike } from "../../runtime/http.js";
import { GoogleDocsAgentEditor } from "./google-docs-agent.js";
import { GoogleDriveEditor } from "./google-drive-editor.js";
import { GoogleDriveSink, GoogleDriveSource } from "./google-drive.js";
import { GoogleOAuth } from "./google-oauth.js";
import type { ServiceAccountKey } from "./service-account.js";

export function googleDriveConnector(config: GoogleDriveConfig, deps: { fetch: FetchLike; now?: () => number; agentKey?: ServiceAccountKey | null }):
  ConnectorDefinition {
  const entry = CONNECTOR_CATALOG.find(item => item.id === "google-drive")!;
  return {
    ...entry,
    kind: "native",
    auth: "oauth",
    capabilities: ["document_source", "document_sink", "document_editor"],
    accessNote: config.access === "full"
      ? "Google Drive: LORA can find any file you can open by name, and change a file only after you approve it in the app."
      : "Google Drive: only the files you choose in the Google Drive picker. LORA cannot browse or search the rest of your Drive.",
    oauth: new GoogleOAuth({ clientId: config.clientId, clientSecret: config.clientSecret, redirectUri: config.redirectUri,
      fetch: deps.fetch, now: deps.now, access: config.access }),
    documentSource: token => new GoogleDriveSource({ token, fetch: deps.fetch, now: deps.now }),
    documentSink: token => new GoogleDriveSink({ token, fetch: deps.fetch, now: deps.now }),
    documentEditor: token => new GoogleDriveEditor({ token, fetch: deps.fetch }),
    // One instance for the process: it caches LORA's access token.
    agentEditor: deps.agentKey ? new GoogleDocsAgentEditor({ key: deps.agentKey, fetch: deps.fetch, now: deps.now }) : null,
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

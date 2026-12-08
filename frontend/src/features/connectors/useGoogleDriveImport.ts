import { useCallback, useEffect, useRef, useState } from "react";
import { useAppContext } from "../../contexts/AppContext";
import { ConnectorApiError, getPickerSession, importFromConnection } from "./api";
import type { Connection, PickerSession } from "./api";
import { pickGoogleDriveFiles, preloadGooglePicker } from "./googlePicker";
import { isConnectorAvailable, pickConnection, useConnections } from "./useConnections";

export type DriveImportPhase = "idle" | "connecting" | "picking" | "importing";

export interface DriveImportResult {
  fileIds: string[];
  fileTitles: Record<string, string>;
  error?: string;
}

const MAX_FILES = 10;

const PHASE_LABEL: Record<DriveImportPhase, string> = {
  idle: "",
  connecting: "Waiting for Google sign-in…",
  picking: "Choose files in Google Drive…",
  importing: "Importing from Google Drive…",
};

/**
 * "Add from Google Drive": connect if needed (popup sign-in), let the user pick files in the Google Picker, import
 * them as analysis documents, and hand back file ids in the same shape as a direct upload.
 *
 * `start` must be called directly from a click: when no connection exists yet, the sign-in popup opens before any
 * network call so browsers do not block it. Connections are loaded when the hook mounts for that reason.
 */
export function useGoogleDriveImport(onDone: (result: DriveImportResult) => void) {
  const { authToken } = useAppContext();
  const connections = useConnections();
  const [phase, setPhase] = useState<DriveImportPhase>("idle");
  /** One Drive flow at a time (a double click must not open two pickers). */
  const running = useRef(false);

  const available = isConnectorAvailable(connections.overview, "google-drive");
  const current = pickConnection(connections.overview, "google-drive");
  const connected = available && current?.status === "active";

  // Warm-up: once a Drive connection is known, load Google's picker script and fetch a picker token in the background,
  // so a click opens the picker at once. The token is reused until shortly before it expires.
  const cachedSession = useRef<{ connectionId: string; session: Promise<PickerSession> } | null>(null);
  const sessionFor = useCallback((connectionId: string): Promise<PickerSession> => {
    const cached = cachedSession.current;
    if (cached?.connectionId === connectionId) return cached.session;
    const session = getPickerSession(authToken ?? "", connectionId);
    cachedSession.current = { connectionId, session };
    // Drop it if it fails, and a few minutes before the token expires.
    session.then(
      (value) => {
        const ttl = new Date(value.expiresAt).getTime() - Date.now() - 5 * 60_000;
        window.setTimeout(() => { if (cachedSession.current?.session === session) cachedSession.current = null; }, Math.max(0, ttl));
      },
      () => { if (cachedSession.current?.session === session) cachedSession.current = null; },
    );
    return session;
  }, [authToken]);

  useEffect(() => {
    if (!connected || !current) return;
    void preloadGooglePicker().catch(() => undefined);
    void sessionFor(current.id).catch(() => undefined);
  }, [connected, current?.id, sessionFor]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickAndImport = useCallback(async (connection: Connection, query?: string) => {
    const token = authToken ?? "";
    setPhase("picking");
    const session = await sessionFor(connection.id);
    const picked = await pickGoogleDriveFiles(session.config, { maxItems: MAX_FILES, title: "Choose documents to analyze", query });
    if (!picked?.length) return null;
    setPhase("importing");
    const result = await importFromConnection(token, connection.id, picked.map((file) => file.id));
    const names = new Map(picked.map((file) => [file.id, file.name]));
    const fileTitles = Object.fromEntries(result.files.map((file) => [file.fileId, file.title]));
    const failed = result.errors.map((e) => e.message || `${names.get(e.ref) ?? "A file"} could not be imported.`);
    return {
      fileIds: result.files.map((file) => file.fileId),
      fileTitles,
      error: failed.length ? (failed.length > 2 ? `${failed.slice(0, 2).join(" ")} (+${failed.length - 2} more)` : failed.join(" ")) : undefined,
    } satisfies DriveImportResult;
  }, [authToken, sessionFor]);

  /** `query` pre-fills the picker's search (the agent could not find a file the user named). */
  const start = useCallback((options: { query?: string } = {}) => {
    if (running.current) return;
    running.current = true;
    // Known now (loaded on mount) so a needed sign-in popup can open synchronously inside this click.
    const loaded = connections.overviewRef.current;
    const existing = pickConnection(loaded, "google-drive");

    void (async () => {
      try {
        // Clicked before the connection list arrived: load it, and only continue if no popup is needed.
        const overview = loaded ?? await connections.refresh();
        if (!isConnectorAvailable(overview, "google-drive")) {
          onDone({ fileIds: [], fileTitles: {}, error: overview
            ? "Google Drive isn't set up on this server yet. Ask your administrator."
            : "Couldn't reach Google Drive settings. Please try again." });
          return;
        }
        let connection = pickConnection(overview, "google-drive");
        connection = connection?.status === "active" ? connection : null;
        if (!connection && !loaded) {
          onDone({ fileIds: [], fileTitles: {}, error: "Click “Add from Google Drive” again to sign in." });
          return;
        }
        if (!connection) {
          setPhase("connecting");
          const outcome = await connections.connect("google-drive", { loginHint: existing?.accountLabel });
          if (outcome.status === "blocked") {
            onDone({ fileIds: [], fileTitles: {}, error: "Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again." });
            return;
          }
          if (outcome.status === "cancelled") return;
          if (outcome.status === "error") {
            onDone({ fileIds: [], fileTitles: {}, error: outcome.message });
            return;
          }
          const refreshed = await connections.refresh();
          connection = refreshed?.connections.find((c) => c.id === outcome.connectionId) ?? null;
          if (!connection) throw new Error("The new connection could not be loaded. Please try again.");
        }
        const result = await pickAndImport(connection, options.query);
        if (result) onDone(result);
      } catch (e) {
        if (e instanceof ConnectorApiError && (e.code === "reauth_required" || e.code === "not_connected")) {
          // The next click will run the sign-in again (a popup cannot be opened from here without a click).
          await connections.refresh();
          onDone({ fileIds: [], fileTitles: {}, error: "Google Drive access has expired. Click “Add from Google Drive” again to reconnect." });
          return;
        }
        onDone({ fileIds: [], fileTitles: {}, error: e instanceof Error ? e.message : "Google Drive import failed." });
      } finally {
        running.current = false;
        setPhase("idle");
      }
    })();
  }, [connections, onDone, pickAndImport]);

  return {
    /** False until the connection list loads, or when the server has no Google Drive connector configured. */
    available,
    /** True when the user has a working Google Drive connection. */
    connected,
    /** The connected Google account, e.g. "you@gmail.com". */
    accountLabel: connected ? current?.accountLabel ?? null : null,
    phase,
    /** The user's connections (shared with the composer's Connectors menu). */
    connections,
    busy: phase !== "idle",
    label: PHASE_LABEL[phase],
    start,
  };
}

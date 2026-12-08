import { useCallback, useEffect, useRef, useState } from "react";
import { useAppContext } from "../../contexts/AppContext";
import { disconnect as disconnectApi, getConnectors, startConnect } from "./api";
import type { Connection, ConnectorId, ConnectorsOverview } from "./api";
import { connectWithPopup } from "./connectPopup";
import type { ConnectOutcome } from "./connectPopup";

/** The connection a module should use for a connector: active first, most recently used first. */
export function pickConnection(overview: ConnectorsOverview | null, connectorId: ConnectorId): Connection | null {
  const candidates = (overview?.connections ?? []).filter((c) => c.connectorId === connectorId && c.status !== "revoked");
  const rank = (c: Connection) => (c.status === "active" ? 1 : 0);
  return candidates.sort((a, b) => rank(b) - rank(a) || (b.lastUsedAt ?? b.createdAt).localeCompare(a.lastUsedAt ?? a.createdAt))[0] ?? null;
}

export function isConnectorAvailable(overview: ConnectorsOverview | null, connectorId: ConnectorId): boolean {
  return !!overview?.enabled && !!overview.connectors.find((c) => c.id === connectorId)?.available;
}

/** The user's connections, with connect (popup sign-in) and disconnect. */
export function useConnections() {
  const { authToken } = useAppContext();
  const [overview, setOverview] = useState<ConnectorsOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const overviewRef = useRef<ConnectorsOverview | null>(null);

  const refresh = useCallback(async (): Promise<ConnectorsOverview | null> => {
    if (!authToken) return null;
    setLoading(true);
    try {
      const next = await getConnectors(authToken);
      overviewRef.current = next;
      setOverview(next);
      setError("");
      return next;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load connections.");
      return null;
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  useEffect(() => { void refresh(); }, [refresh]);

  /** Call straight from a click handler (the sign-in popup must open synchronously). */
  const connect = useCallback((connectorId: ConnectorId, options: { loginHint?: string | null; signal?: AbortSignal } = {}): Promise<ConnectOutcome> => {
    const summary = overviewRef.current?.connectors.find((c) => c.id === connectorId);
    // Apps without sign-in connect with one request: no popup.
    if (summary?.auth === "none") {
      const direct = startConnect(authToken ?? "", connectorId).then((started): ConnectOutcome => "connected" in started
        ? { status: "connected", connectionId: started.connection.id, accountLabel: null }
        : { status: "error", code: "unexpected", message: "This app asked for a sign-in. Please try again." },
      (error: unknown): ConnectOutcome => ({ status: "error", code: (error as { code?: string })?.code ?? "unknown",
        message: error instanceof Error ? error.message : "Could not connect." }));
      void direct.then(() => refresh());
      return direct;
    }
    const outcome = connectWithPopup(connectorId, async () => {
      const started = await startConnect(authToken ?? "", connectorId, options.loginHint);
      if (!("authorizationUrl" in started)) throw new Error("This app did not start a sign-in.");
      return started.authorizationUrl;
    }, { signal: options.signal });
    void outcome.then(() => refresh());
    return outcome;
  }, [authToken, refresh]);

  const disconnect = useCallback(async (connectionId: string) => {
    await disconnectApi(authToken ?? "", connectionId);
    await refresh();
  }, [authToken, refresh]);

  return { overview, overviewRef, loading, error, refresh, connect, disconnect };
}

import { useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Plug, ShieldCheck } from "lucide-react";
import { SettingCard, CardHeader, CardBody } from "./SettingsPrimitives";
import { ConnectorIcon } from "../../connectors/ConnectorIcons";
import { pickConnection, useConnections } from "../../connectors/useConnections";
import type { Connection, ConnectorSummary } from "../../connectors/api";
import { useAppContext } from "../../../contexts/AppContext";
import McpAppsAdmin from "./McpAppsAdmin";

const formatDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "never";

type Notice = { kind: "success" | "error"; text: string } | null;

/** Settings → Connections: the user's own outside accounts (Google Drive first). */
export default function ConnectionsPanel() {
  const { overview, loading, error, connect, disconnect, refresh } = useConnections();
  const { currentUser } = useAppContext();
  const isAdmin = (currentUser as { role?: string } | null)?.role === "ADMIN";
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);
  const abortRef = useRef<AbortController | null>(null);

  const runConnect = (connector: ConnectorSummary, reconnect?: Connection) => {
    setNotice(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setPending(connector.id);
    // Called synchronously from the click so the sign-in popup is not blocked.
    connect(connector.id, { loginHint: reconnect?.accountLabel, signal: controller.signal })
      .then((outcome) => {
        if (outcome.status === "connected") {
          setNotice({ kind: "success", text: `${connector.name} connected${outcome.accountLabel ? ` as ${outcome.accountLabel}` : ""}.` });
        } else if (outcome.status === "blocked") {
          setNotice({ kind: "error", text: "Your browser blocked the sign-in window. Allow pop-ups for this site and try again." });
        } else if (outcome.status === "error") {
          setNotice({ kind: "error", text: outcome.message });
        }
      })
      .finally(() => {
        abortRef.current = null;
        setPending(null);
      });
  };

  const runDisconnect = async (connector: ConnectorSummary, connection: Connection) => {
    const who = connection.accountLabel ?? "this account";
    if (!window.confirm(`Disconnect ${connector.name} (${who})? Documents you already imported stay in your workspace.`)) return;
    setNotice(null);
    setPending(connection.id);
    try {
      await disconnect(connection.id);
      setNotice({ kind: "success", text: `${connector.name} disconnected.` });
    } catch (e) {
      setNotice({ kind: "error", text: e instanceof Error ? e.message : "Could not disconnect." });
    } finally {
      setPending(null);
    }
  };

  if (!overview && loading) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-gray-500">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading connections…
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {(notice || error) && (
        <div
          role="status"
          className={`flex items-start gap-2 rounded-xl border px-4 py-3 text-[13px] ${
            notice?.kind === "success" ? "border-green-200 bg-green-50 text-green-800" : "border-red-200 bg-red-50 text-red-700"
          }`}
        >
          {notice?.kind === "success" ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />}
          <span>{notice?.text ?? error}</span>
        </div>
      )}

      <SettingCard>
        <CardHeader icon={Plug} title="Connected accounts" desc="Bring documents in from your own accounts. Each connection is private to you." />
        <div className="divide-y divide-gray-100">
          {(overview?.connectors ?? []).map((connector) => {
            const accounts = (overview?.connections ?? []).filter((c) => c.connectorId === connector.id && c.status !== "revoked");
            const primary = pickConnection(overview, connector.id);
            const isPending = pending === connector.id;
            return (
              <div key={connector.id} className="px-6 py-5">
                <div className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-gray-100 bg-gray-50">
                    <ConnectorIcon connectorId={connector.id} />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13.5px] font-semibold text-gray-900">{connector.name}</p>
                    <p className="text-[12px] text-gray-500">{connector.description}</p>
                  </div>
                  {connector.available ? (
                    isPending ? (
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="flex items-center gap-1.5 text-[12px] text-gray-500">
                          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Waiting for sign-in…
                        </span>
                        <button type="button" className="btn-secondary text-[12px]" onClick={() => abortRef.current?.abort()}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button type="button" className="btn-primary shrink-0 text-[12px]" disabled={!!pending}
                        onClick={() => runConnect(connector)}>
                        {primary ? "Connect another account" : "Connect"}
                      </button>
                    )
                  ) : (
                    <span className="badge badge-neutral shrink-0" title="An administrator needs to configure this connector on the server.">
                      Not set up
                    </span>
                  )}
                </div>

                {accounts.length > 0 && (
                  <ul className="mt-4 space-y-2">
                    {accounts.map((account) => (
                      <li key={account.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-100 bg-gray-50/60 px-4 py-3">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[13px] font-medium text-gray-900">{account.accountLabel ?? "Connected account"}</p>
                          <p className="text-[11.5px] text-gray-500">
                            Connected {formatDate(account.createdAt)} · Last used {formatDate(account.lastUsedAt)}
                          </p>
                          {account.status === "reauth_required" && (
                            <p className="mt-1 text-[11.5px] text-amber-700">{account.lastError ?? "Access expired. Reconnect to keep using it."}</p>
                          )}
                        </div>
                        <span className={`badge shrink-0 ${account.status === "active" ? "badge-blue" : "badge-warning"}`}>
                          {account.status === "active" ? "Active" : "Needs reconnect"}
                        </span>
                        {account.status === "reauth_required" && connector.available && (
                          <button type="button" className="btn-secondary shrink-0 text-[12px]" disabled={!!pending}
                            onClick={() => runConnect(connector, account)}>
                            Reconnect
                          </button>
                        )}
                        <button type="button" disabled={!!pending}
                          className="btn-secondary shrink-0 text-[12px] text-red-500 hover:border-red-200 hover:bg-red-50"
                          onClick={() => void runDisconnect(connector, account)}>
                          {pending === account.id ? "Disconnecting…" : "Disconnect"}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      </SettingCard>

      <SettingCard>
        <CardHeader icon={ShieldCheck} title="What the app can see" />
        <CardBody className="space-y-2 text-[12.5px] leading-relaxed text-gray-600">
          <p>Google Drive: only the files you choose in the Google Drive picker. The app cannot browse or search the rest of your Drive.</p>
          <p>Imported documents are copies taken when you import them, with a record of the exact version that was read.</p>
          <p>Other apps: only tools your administrator allowed (read-only), and only when your request needs them. Every use is logged.</p>
          <p>Disconnecting revokes the app's access and deletes the stored sign-in. Documents you already imported stay in your workspace.</p>
        </CardBody>
      </SettingCard>

      {isAdmin && <McpAppsAdmin onChanged={() => void refresh()} />}
    </div>
  );
}

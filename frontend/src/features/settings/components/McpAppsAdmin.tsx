import { useCallback, useEffect, useState } from "react";
import { Blocks, Loader2, Plus, Trash2 } from "lucide-react";
import { useAppContext } from "../../../contexts/AppContext";
import { SettingCard, CardHeader, CardBody, Label, Input } from "./SettingsPrimitives";
import { createMcpServer, deleteMcpServer, listMcpServers, reviewMcpTools, updateMcpServer } from "../../connectors/api";
import type { McpServer, McpServerInput, ReviewedTool } from "../../connectors/api";

const EMPTY: McpServerInput = { name: "", url: "", description: "", auth: "oauth", clientId: "", clientSecret: "" };

/**
 * Administrators: the MCP apps users may connect. Only apps on this list can be connected, and only the tools allowed
 * here (by name, or read-only tools when "trust read-only" is on) are offered to users and the assistant.
 */
export default function McpAppsAdmin({ onChanged }: { onChanged: () => void }) {
  const { authToken } = useAppContext();
  const token = authToken ?? "";
  const [servers, setServers] = useState<McpServer[]>([]);
  const [form, setForm] = useState<McpServerInput>(EMPTY);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState<{ server: McpServer; tools: ReviewedTool[]; allowed: Set<string> } | null>(null);

  const load = useCallback(async () => {
    try {
      setServers((await listMcpServers(token)).servers);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load apps.");
    }
  }, [token]);

  useEffect(() => { void load(); }, [load]);

  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    setError("");
    try {
      await action();
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  };

  const submit = () => run("create", async () => {
    await createMcpServer(token, {
      name: form.name.trim(), url: form.url.trim(), description: form.description?.trim() || undefined, auth: form.auth,
      clientId: form.auth === "oauth" && form.clientId?.trim() ? form.clientId.trim() : null,
      clientSecret: form.auth === "oauth" && form.clientSecret ? form.clientSecret : null,
    });
    setForm(EMPTY);
    setAdding(false);
  });

  const openReview = (server: McpServer) => run(`review-${server.id}`, async () => {
    const { tools } = await reviewMcpTools(token, server.id);
    setReview({ server, tools, allowed: new Set(server.allowedTools) });
  });

  const saveReview = () => review && run(`save-${review.server.id}`, async () => {
    await updateMcpServer(token, review.server.id, { allowedTools: [...review.allowed] });
    setReview(null);
  });

  return (
    <SettingCard>
      <CardHeader icon={Blocks} title="Apps (MCP servers)"
        desc="Administrators only. Users can connect only the apps listed here, and use only the tools allowed." />
      <CardBody className="space-y-4">
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-[12.5px] text-red-700">{error}</p>}

        {servers.length === 0 && !adding && <p className="text-[12.5px] text-gray-500">No apps yet.</p>}
        {servers.map((server) => (
          <div key={server.id} className="rounded-xl border border-gray-100 bg-gray-50/60 px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[13px] font-semibold text-gray-900">{server.name}</p>
                <p className="truncate text-[11.5px] text-gray-500">{server.url}</p>
                <p className="text-[11.5px] text-gray-500">
                  {server.auth === "oauth" ? "Each user signs in" : "No sign-in"} ·{" "}
                  {server.trustReadOnlyHints ? "read-only tools allowed" : "only listed tools"}
                  {server.allowedTools.length ? ` · ${server.allowedTools.length} allowed by name` : ""}
                </p>
              </div>
              <span className={`badge shrink-0 ${server.enabled ? "badge-blue" : "badge-neutral"}`}>{server.enabled ? "On" : "Off"}</span>
              <button type="button" className="btn-secondary shrink-0 text-[12px]" disabled={!!busy} onClick={() => void openReview(server)}>
                {busy === `review-${server.id}` ? "Loading…" : "Tools"}
              </button>
              <button type="button" className="btn-secondary shrink-0 text-[12px]" disabled={!!busy}
                onClick={() => void run(`toggle-${server.id}`, () => updateMcpServer(token, server.id, { enabled: !server.enabled }))}>
                {server.enabled ? "Turn off" : "Turn on"}
              </button>
              <button type="button" aria-label={`Remove ${server.name}`} disabled={!!busy}
                className="btn-secondary shrink-0 text-[12px] text-red-500 hover:border-red-200 hover:bg-red-50"
                onClick={() => {
                  if (window.confirm(`Remove ${server.name}? Users who connected it can no longer use it.`)) {
                    void run(`delete-${server.id}`, () => deleteMcpServer(token, server.id));
                  }
                }}>
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>

            {review?.server.id === server.id && (
              <div className="mt-3 space-y-2 border-t border-gray-100 pt-3">
                <p className="text-[12px] text-gray-600">
                  Tick the tools users and the assistant may use. Tools marked read-only by the app are allowed automatically
                  {server.trustReadOnlyHints ? "" : " (off for this app)"}.
                </p>
                {review.tools.length === 0 && <p className="text-[12px] text-gray-500">This app offers no tools.</p>}
                {review.tools.map((tool) => {
                  const auto = server.trustReadOnlyHints && tool.readOnly && !tool.destructive;
                  return (
                    <label key={tool.name} className="flex items-start gap-2 text-[12.5px]">
                      <input type="checkbox" className="mt-0.5" checked={auto || review.allowed.has(tool.name)} disabled={auto}
                        onChange={(e) => {
                          const next = new Set(review.allowed);
                          if (e.target.checked) next.add(tool.name); else next.delete(tool.name);
                          setReview({ ...review, allowed: next });
                        }} />
                      <span className="min-w-0">
                        <span className="font-medium text-gray-900">{tool.title ?? tool.name}</span>
                        {tool.readOnly && <span className="ml-1.5 text-[11px] text-green-700">read-only</span>}
                        {tool.destructive && <span className="ml-1.5 text-[11px] text-red-600">can delete or overwrite</span>}
                        <span className="block text-[11.5px] text-gray-500">{tool.description.slice(0, 200)}</span>
                      </span>
                    </label>
                  );
                })}
                <div className="flex gap-2 pt-1">
                  <button type="button" className="btn-primary text-[12px]" disabled={!!busy} onClick={() => void saveReview()}>Save</button>
                  <button type="button" className="btn-secondary text-[12px]" onClick={() => setReview(null)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        ))}

        {adding ? (
          <div className="space-y-3 rounded-xl border border-gray-200 p-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <Label>Name</Label>
                <Input value={form.name} placeholder="e.g. Team Wiki" onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div>
                <Label>Sign-in</Label>
                <select className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-[13px]" value={form.auth}
                  onChange={(e) => setForm({ ...form, auth: e.target.value as McpServerInput["auth"] })}>
                  <option value="oauth">Each user signs in (OAuth)</option>
                  <option value="none">No sign-in (public app)</option>
                </select>
              </div>
            </div>
            <div>
              <Label>MCP server URL</Label>
              <Input value={form.url} placeholder="https://mcp.example.com/mcp" onChange={(e) => setForm({ ...form, url: e.target.value })} />
            </div>
            <div>
              <Label>Description (shown to users)</Label>
              <Input value={form.description ?? ""} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
            {form.auth === "oauth" && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <Label>OAuth client id (optional)</Label>
                  <Input value={form.clientId ?? ""} placeholder="Only if the app can't register itself"
                    onChange={(e) => setForm({ ...form, clientId: e.target.value })} />
                </div>
                <div>
                  <Label>Client secret (optional)</Label>
                  <Input type="password" value={form.clientSecret ?? ""} onChange={(e) => setForm({ ...form, clientSecret: e.target.value })} />
                </div>
              </div>
            )}
            <div className="flex gap-2">
              <button type="button" className="btn-primary text-[12px]" disabled={!!busy || !form.name.trim() || !form.url.trim()}
                onClick={() => void submit()}>
                {busy === "create" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Add app"}
              </button>
              <button type="button" className="btn-secondary text-[12px]" onClick={() => { setAdding(false); setForm(EMPTY); }}>Cancel</button>
            </div>
          </div>
        ) : (
          <button type="button" className="btn-secondary inline-flex items-center gap-1.5 text-[12px]" onClick={() => setAdding(true)}>
            <Plus className="h-3.5 w-3.5" /> Add an app
          </button>
        )}
      </CardBody>
    </SettingCard>
  );
}

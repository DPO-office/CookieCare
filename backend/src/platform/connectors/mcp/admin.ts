import { ConnectorError } from "../core/errors.js";
import type { SecretBox } from "../crypto/secret-box.js";
import type { McpServerPatch, McpServerRecord, McpServerStore } from "./server-store.js";

export interface McpServerInput {
  name: string;
  url: string;
  description?: string;
  auth: "oauth" | "none";
  scopes?: string[];
  /** Only for authorization servers without dynamic client registration. */
  clientId?: string | null;
  clientSecret?: string | null;
  trustReadOnlyHints?: boolean;
}

/** What administrators see of a server: never the client secret. */
export type McpServerView = Omit<McpServerRecord, "sealedClientSecret"> & { hasClientSecret: boolean };

export const toView = ({ sealedClientSecret, ...server }: McpServerRecord): McpServerView => ({ ...server, hasClientSecret: !!sealedClientSecret });

const slug = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "app";

/**
 * The administrator's list of approved MCP servers. Users can only connect to servers on this list; there is no way
 * for a user to point the platform at an arbitrary URL.
 */
export class McpAdmin {
  constructor(private readonly deps: {
    store: McpServerStore;
    box: SecretBox;
    /** Local development only: allow http and private hosts (e.g. an MCP server on localhost). */
    allowPrivate: boolean;
    onChange: () => void;
  }) {}

  async list(): Promise<McpServerView[]> {
    return (await this.deps.store.list({ includeDisabled: true })).map(toView);
  }

  async create(input: McpServerInput, adminId: string): Promise<McpServerView> {
    const url = this.checkUrl(input.url);
    const name = input.name.trim();
    if (!name) throw new ConnectorError("invalid_request", "Give the app a name.");
    const id = `mcp-${slug(name)}`;
    if (input.clientSecret && !input.clientId) throw new ConnectorError("invalid_request", "A client secret needs a client id.");
    try {
      const created = await this.deps.store.create({
        id, name, description: (input.description ?? "").trim().slice(0, 500), url, auth: input.auth,
        scopes: (input.scopes ?? []).map(s => s.trim()).filter(Boolean).slice(0, 20),
        oauthClientId: input.auth === "oauth" ? input.clientId?.trim() || null : null,
        sealedClientSecret: input.auth === "oauth" && input.clientSecret ? this.deps.box.seal(input.clientSecret, `mcp-server-secret:${id}`) : null,
        allowedTools: [], trustReadOnlyHints: input.trustReadOnlyHints ?? true, enabled: true,
      }, adminId);
      this.deps.onChange();
      return toView(created);
    } catch (error) {
      if ((error as { code?: string }).code === "duplicate") throw new ConnectorError("invalid_request", "An app with this name already exists.");
      throw error;
    }
  }

  async update(id: string, patch: McpServerPatch): Promise<McpServerView> {
    const clean: McpServerPatch = {
      ...(patch.name !== undefined ? { name: patch.name.trim().slice(0, 120) } : {}),
      ...(patch.description !== undefined ? { description: patch.description.trim().slice(0, 500) } : {}),
      ...(patch.scopes ? { scopes: patch.scopes.map(s => s.trim()).filter(Boolean).slice(0, 20) } : {}),
      ...(patch.allowedTools ? { allowedTools: [...new Set(patch.allowedTools.map(t => t.trim()).filter(Boolean))].slice(0, 200) } : {}),
      ...(patch.trustReadOnlyHints !== undefined ? { trustReadOnlyHints: patch.trustReadOnlyHints } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    };
    const updated = await this.deps.store.update(id, clean);
    if (!updated) throw new ConnectorError("unknown_connector", "Unknown app.");
    this.deps.onChange();
    return toView(updated);
  }

  async remove(id: string): Promise<void> {
    if (!await this.deps.store.remove(id)) throw new ConnectorError("unknown_connector", "Unknown app.");
    this.deps.onChange();
  }

  /** https only (http only for local development), no credentials in the URL. Reachability is checked on connect. */
  private checkUrl(raw: string): string {
    let url: URL;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new ConnectorError("invalid_request", "That is not a valid URL.");
    }
    if (url.username || url.password) throw new ConnectorError("invalid_request", "Do not put credentials in the URL.");
    if (url.protocol !== "https:" && !(url.protocol === "http:" && this.deps.allowPrivate)) {
      throw new ConnectorError("invalid_request", "The app's URL must start with https://");
    }
    url.hash = "";
    return url.href;
  }
}

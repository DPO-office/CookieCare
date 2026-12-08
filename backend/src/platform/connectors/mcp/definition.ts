import { ConnectorError } from "../core/errors.js";
import type { AppTools, ConnectorDefinition } from "../core/provider.js";
import type { ToolInfo } from "../core/types.js";
import type { SecretBox } from "../crypto/secret-box.js";
import type { SafeFetch } from "../../net/safe-fetch.js";
import { McpOAuth } from "./mcp-oauth.js";
import type { McpServerRecord, McpServerStore } from "./server-store.js";
import type { McpSessionPool } from "./session-pool.js";

/**
 * Which tools of an app may be used. Version 1 is read-only: a tool is allowed when the administrator allowed it by
 * name, or when the administrator trusts the app's read-only hints and the tool is marked read-only and not
 * destructive. Everything else is hidden from users and agents, and refused if called anyway.
 */
export function toolAllowed(server: Pick<McpServerRecord, "allowedTools" | "trustReadOnlyHints">, tool: ToolInfo): boolean {
  if (server.allowedTools.includes(tool.name)) return true;
  return server.trustReadOnlyHints && tool.readOnly && !tool.destructive;
}

export interface McpDefinitionDeps {
  fetch: SafeFetch;
  pool: McpSessionPool;
  store: McpServerStore;
  box: SecretBox;
  /** e.g. https://app.example.com — the OAuth redirect is <origin>/api/connectors/<id>/callback. Null: no sign-in possible. */
  appOrigin: string | null;
  now?: () => number;
}

export const mcpRedirectUri = (appOrigin: string, serverId: string) => `${appOrigin}/api/connectors/${encodeURIComponent(serverId)}/callback`;

export function mcpConnector(server: McpServerRecord, deps: McpDefinitionDeps): ConnectorDefinition {
  const id = server.id as ConnectorDefinition["id"];
  const oauth = server.auth === "oauth" && deps.appOrigin
    ? new McpOAuth({ server, redirectUri: mcpRedirectUri(deps.appOrigin, server.id), fetch: deps.fetch as never, store: deps.store,
      box: deps.box, now: deps.now })
    : undefined;

  return {
    id,
    name: server.name,
    description: server.description || `Use ${server.name} as a connected app.`,
    kind: "mcp",
    auth: server.auth,
    capabilities: ["tools"],
    ...(oauth ? { oauth } : {}),
    tools: ({ connectionId, token }): AppTools => {
      if (server.auth === "oauth" && !token) throw new ConnectorError("reauth_required", `Please connect ${server.name} first.`);
      // Sessions are per connection: each carries its own user's token.
      const key = `${server.id}:${connectionId}:${server.updatedAt.getTime()}`;
      const supplier = token ? async (rejected?: string) => token(rejected ? { rejected } : undefined) : null;
      const all = (signal?: AbortSignal) => deps.pool.listTools(key, server.url, supplier, signal);
      return {
        listAll: async options => (await all(options?.signal)).map(tool => ({ ...tool, allowed: toolAllowed(server, tool) })),
        list: async options => (await all(options?.signal)).filter(tool => toolAllowed(server, tool)),
        call: async (name, args, options) => {
          const tool = (await all(options?.signal)).find(t => t.name === name);
          if (!tool) throw new ConnectorError("invalid_request", `${server.name} has no tool called "${name}".`);
          if (!toolAllowed(server, tool)) {
            throw new ConnectorError("policy_denied", `The tool "${name}" of ${server.name} is not allowed by your administrator.`);
          }
          return deps.pool.callTool(key, server.url, supplier, name, args, options);
        },
      };
    },
  };
}

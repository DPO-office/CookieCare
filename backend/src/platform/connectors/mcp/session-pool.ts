import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { ConnectorError, isConnectorError } from "../core/errors.js";
import type { ToolInfo, ToolResult } from "../core/types.js";
import type { SafeFetch } from "../../net/safe-fetch.js";

/** Supplies the bearer token for one connection; null for apps without sign-in. `rejected` forces a refresh. */
export type TokenSupplier = ((rejected?: string) => Promise<string>) | null;

export interface PoolOptions {
  fetch: SafeFetch;
  /** Sessions unused this long are closed. */
  idleMs?: number;
  toolsTtlMs?: number;
  maxResultChars?: number;
  clientName?: string;
  now?: () => number;
  onError?: (details: Record<string, unknown>, message: string) => void;
}

interface Session {
  client: Client;
  lastUsed: number;
  tools: { at: number; list: ToolInfo[] } | null;
}

const CONNECT_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 20_000;
const CALL_TIMEOUT_MS = 60_000;
const MAX_TOOLS = 200;

/**
 * Live MCP sessions (Streamable HTTP), one per connection, reused across calls and closed when idle. Every HTTP
 * request goes through the safe fetch (address policy) with the connection's current token; a 401 refreshes the token
 * once. A session that fails is dropped, so the next call starts a fresh one.
 */
export class McpSessionPool {
  private readonly sessions = new Map<string, Session>();
  private readonly connecting = new Map<string, Promise<Session>>();
  private readonly now: () => number;
  private readonly sweeper: NodeJS.Timeout;

  constructor(private readonly options: PoolOptions) {
    this.now = options.now ?? Date.now;
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  async listTools(key: string, url: string, token: TokenSupplier, signal?: AbortSignal): Promise<ToolInfo[]> {
    const ttl = this.options.toolsTtlMs ?? 5 * 60_000;
    return this.withSession(key, url, token, true, async session => {
      if (session.tools && this.now() - session.tools.at < ttl) return session.tools.list;
      const list: ToolInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await session.client.listTools(cursor ? { cursor } : undefined, { timeout: LIST_TIMEOUT_MS, signal });
        for (const tool of page.tools) {
          list.push({
            name: tool.name,
            title: tool.title ?? tool.annotations?.title ?? null,
            description: (tool.description ?? "").slice(0, 2000),
            inputSchema: (tool.inputSchema ?? { type: "object" }) as Record<string, unknown>,
            readOnly: tool.annotations?.readOnlyHint === true,
            destructive: tool.annotations?.destructiveHint === true,
          });
        }
        cursor = page.nextCursor;
      } while (cursor && list.length < MAX_TOOLS);
      session.tools = { at: this.now(), list };
      return list;
    });
  }

  async callTool(key: string, url: string, token: TokenSupplier, name: string, args: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ToolResult> {
    // Not retried: a tool call may not be safe to repeat.
    return this.withSession(key, url, token, false, async session => {
      const result = await session.client.callTool({ name, arguments: args }, undefined,
        { timeout: options.timeoutMs ?? CALL_TIMEOUT_MS, signal: options.signal });
      return toText(result as CallResult, this.options.maxResultChars ?? 20_000);
    });
  }

  async close(key: string): Promise<void> {
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    await session?.client.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.all([...this.sessions.keys()].map(key => this.close(key)));
  }

  private sweep(): void {
    const idle = this.options.idleMs ?? 5 * 60_000;
    for (const [key, session] of this.sessions) if (this.now() - session.lastUsed > idle) void this.close(key);
  }

  private async withSession<T>(key: string, url: string, token: TokenSupplier, retry: boolean, fn: (session: Session) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const session = await this.session(key, url, token);
      session.lastUsed = this.now();
      try {
        return await fn(session);
      } catch (error) {
        await this.close(key);
        const translated = translate(error);
        // A dropped or expired session is retried once on a new one, for idempotent requests only.
        if (retry && attempt === 1 && (translated.code === "upstream_unavailable" || translated.code === "upstream_error")) continue;
        if (!isConnectorError(error)) this.options.onError?.({ key, err: error instanceof Error ? error.message : String(error) }, "[mcp] request failed");
        throw translated;
      }
    }
  }

  private async session(key: string, url: string, token: TokenSupplier): Promise<Session> {
    const existing = this.sessions.get(key);
    if (existing) return existing;
    let pending = this.connecting.get(key);
    if (!pending) {
      pending = this.open(url, token).finally(() => this.connecting.delete(key));
      this.connecting.set(key, pending);
    }
    const session = await pending;
    this.sessions.set(key, session);
    return session;
  }

  private async open(url: string, token: TokenSupplier): Promise<Session> {
    const fetchImpl = this.options.fetch;
    // Adds the bearer token to every request and refreshes it once if the server answers 401.
    const authedFetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const current = token ? await token() : null;
      const send = (value: string | null) => {
        const headers = new Headers(init.headers);
        if (value) headers.set("authorization", `Bearer ${value}`);
        return fetchImpl(input, { ...init, headers });
      };
      let response = await send(current);
      if (response.status === 401 && token && current) {
        await response.body?.cancel().catch(() => undefined);
        response = await send(await token(current));
      }
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new ConnectorError(token ? "reauth_required" : "connector_unavailable", token
          ? "This app refused the saved sign-in. Please reconnect it."
          : "This app asks for a sign-in. Ask your administrator to set it up with sign-in.");
      }
      return response;
    };
    const transport = new StreamableHTTPClientTransport(new URL(url), { fetch: authedFetch as never });
    const client = new Client({ name: this.options.clientName ?? "lora", version: "1.0.0" }, { capabilities: {} });
    const session: Session = { client, lastUsed: this.now(), tools: null };
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { session.tools = null; });
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    } catch (error) {
      await client.close().catch(() => undefined);
      throw translate(error);
    }
    return session;
  }
}

interface CallResult {
  content?: Array<{ type: string; text?: string; uri?: string; name?: string; resource?: { uri?: string; text?: string; mimeType?: string } }>;
  structuredContent?: unknown;
  isError?: boolean;
  toolResult?: unknown;
}

/** An MCP tool result as plain text: text kept, resources inlined when textual, binary content named but omitted. */
export function toText(result: CallResult, maxChars: number): ToolResult {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === "text" && item.text) parts.push(item.text);
    else if (item.type === "resource" && item.resource?.text) parts.push(`[${item.resource.uri ?? "resource"}]\n${item.resource.text}`);
    else if (item.type === "resource" || item.type === "resource_link") parts.push(`[link: ${item.resource?.uri ?? item.uri ?? item.name ?? "resource"}]`);
    else if (item.type === "image" || item.type === "audio") parts.push(`[${item.type} omitted]`);
  }
  if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent, null, 1));
  if (!parts.length && result.toolResult !== undefined) parts.push(JSON.stringify(result.toolResult, null, 1));
  const text = parts.join("\n\n");
  const truncated = text.length > maxChars;
  return { text: truncated ? `${text.slice(0, maxChars)}\n[… cut at ${maxChars} characters]` : text, isError: result.isError === true, truncated };
}

function translate(error: unknown): ConnectorError {
  if (isConnectorError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown })?.code;
  if (code === -32001 || /timed? ?out/i.test(message)) {
    return new ConnectorError("timeout", "The app took too long to answer.", { cause: error });
  }
  if (error instanceof TypeError || /ECONN|ENOTFOUND|EAI_AGAIN|socket|fetch failed|refused|blocked:/i.test(message)) {
    return new ConnectorError("upstream_unavailable", "The app could not be reached.", { cause: error });
  }
  if (code === -32602) return new ConnectorError("invalid_request", `The app rejected the request: ${message.slice(0, 200)}`, { cause: error });
  return new ConnectorError("upstream_error", "The app returned an error.", { cause: error });
}

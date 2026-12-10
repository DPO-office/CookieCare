/**
 * Platform connector layer: the one place the product reaches users' outside accounts — built-in providers (Google
 * Drive) and remote MCP servers an administrator approved. Modules import ONLY from this file.
 *
 *   const actor = (await connectors()).forActor({ userId, module: "analysis" });
 *   const file = await (await actor.documentSource(connectionId)).fetch(fileRef, { maxBytes, acceptMimeTypes });
 *   const apps = await actor.apps();                       // connected MCP apps with their allowed tools
 *   const result = await (await actor.tools(connectionId)).call("search", { query });
 */
import { ConnectFlow } from "./auth/connect-flow.js";
import { TokenService } from "./auth/token-service.js";
import type { ConnectorsConfig } from "./config.js";
import { connectorsConfig } from "./config.js";
import { ConnectorRegistry } from "./core/registry.js";
import type { ConnectorDefinition } from "./core/provider.js";
import { McpAdmin } from "./mcp/admin.js";
import { McpCatalog } from "./mcp/catalog.js";
import { mcpConnector } from "./mcp/definition.js";
import type { McpServerStore } from "./mcp/server-store.js";
import { McpSessionPool } from "./mcp/session-pool.js";
import { googleDriveConnector } from "./providers/google/index.js";
import { ConnectorGateway } from "./runtime/gateway.js";
import type { ConnectorLogger } from "./runtime/gateway.js";
import type { FetchLike } from "./runtime/http.js";
import type { ConnectorStore } from "./store/ports.js";
import { createSafeFetch } from "../net/safe-fetch.js";
import type { SafeFetch } from "../net/safe-fetch.js";

export { ConnectorError, isConnectorError } from "./core/errors.js";
export type { ConnectorErrorCode } from "./core/errors.js";
export type { ActorContext, AgentDocumentEditor, Connection, ConnectionStatus, ConnectorId, DocumentEditor, DocumentSink, DocumentSource,
  EditableFileState, FetchedFile, FetchOptions, NativeDocText, NativeTextEdit, RemoteFileMeta, ToolInfo, ToolResult, ToolSource,
  UploadFileInput } from "./core/types.js";
export type { ConnectorSummary } from "./core/registry.js";
export { ConnectorGateway, ActorConnectors } from "./runtime/gateway.js";
export type { ConnectedApp, PickerSession, StartConnectResult } from "./runtime/gateway.js";
export { McpAdmin } from "./mcp/admin.js";
export type { McpServerInput, McpServerView } from "./mcp/admin.js";
export { validateConnectorsEnv } from "./config.js";

export interface CreateConnectorsOptions {
  config: ConnectorsConfig;
  store: ConnectorStore;
  logger: ConnectorLogger;
  /** Administrator-approved MCP servers; omitted = no MCP apps. */
  mcpStore?: McpServerStore;
  /** fetch for Google's fixed endpoints. */
  fetch?: FetchLike;
  /** fetch for MCP servers and their OAuth metadata (addresses come from configuration): address-checked by default. */
  mcpFetch?: SafeFetch;
  now?: () => number;
}

export interface Connectors {
  gateway: ConnectorGateway;
  /** Null when MCP apps are off (no store or connectors disabled). */
  mcpAdmin: McpAdmin | null;
}

/** Composition root. Tests call this with memory stores and fake fetches; the app uses connectors() below. */
export function createConnectorsRuntime(options: CreateConnectorsOptions): Connectors {
  const { config, store, logger } = options;
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const usable = !config.problems.length && !!config.secretBox;

  const definitions: ConnectorDefinition[] = [];
  if (usable && config.google) definitions.push(googleDriveConnector(config.google,
    { fetch: fetchImpl, now: options.now, agentKey: config.googleAgent }));
  const registry = new ConnectorRegistry(definitions);

  if (!usable) {
    return { gateway: new ConnectorGateway({ store, registry, tokens: null, connect: null, logger, now: options.now }), mcpAdmin: null };
  }
  const box = config.secretBox!;
  const tokens = new TokenService({ store, box, registry, now: options.now });
  const connect = new ConnectFlow({ store, box, registry, tokens, now: options.now,
    onBackgroundError: (error, context) => logger.warn({ context, err: error instanceof Error ? error.message : String(error) },
      "[connectors] background task failed") });

  let catalog: McpCatalog | null = null;
  let mcpAdmin: McpAdmin | null = null;
  if (options.mcpStore) {
    const mcpStore = options.mcpStore;
    const mcpFetch = options.mcpFetch ?? createSafeFetch({ allowPrivate: config.mcpAllowPrivate });
    const pool = new McpSessionPool({ fetch: mcpFetch, now: options.now, onError: (details, message) => logger.warn(details, message) });
    catalog = new McpCatalog({ store: mcpStore, registry, now: options.now,
      build: server => mcpConnector(server, { fetch: mcpFetch, pool, store: mcpStore, box, appOrigin: config.appOrigin, now: options.now }),
      onError: error => logger.error({ err: error instanceof Error ? error.message : String(error) }, "[connectors] MCP catalog reload failed") });
    const reload = catalog;
    mcpAdmin = new McpAdmin({ store: mcpStore, box, allowPrivate: config.mcpAllowPrivate, onChange: () => reload.invalidate() });
  }
  return { gateway: new ConnectorGateway({ store, registry, tokens, connect, logger, catalog, now: options.now }), mcpAdmin };
}

/** Kept for callers that only need the gateway. */
export function createConnectors(options: CreateConnectorsOptions): ConnectorGateway {
  return createConnectorsRuntime(options).gateway;
}

let runtime: Promise<Connectors> | null = null;

function appRuntime(): Promise<Connectors> {
  runtime ??= (async () => {
    const [{ PgConnectorStore }, { pgSqlRunner }, { PgMcpServerStore }, { logger }] = await Promise.all([
      import("./store/pg-connector-store.js"),
      import("./store/pg-runner.js"),
      import("./mcp/server-store.js"),
      import("../../utils/logger.js"),
    ]);
    return createConnectorsRuntime({ config: connectorsConfig(), store: new PgConnectorStore(pgSqlRunner),
      mcpStore: new PgMcpServerStore(pgSqlRunner), logger });
  })();
  runtime.catch(() => { runtime = null; });
  return runtime;
}

/** The app-wide gateway, built on first use with the Postgres stores and the server logger. */
export async function connectors(): Promise<ConnectorGateway> {
  return (await appRuntime()).gateway;
}

/** The administrator's MCP app list (null when connectors are off). */
export async function mcpAdmin(): Promise<McpAdmin | null> {
  return (await appRuntime()).mcpAdmin;
}

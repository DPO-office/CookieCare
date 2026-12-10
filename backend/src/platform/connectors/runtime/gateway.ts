import type { CallbackParams, CallbackResult, ConnectFlow } from "../auth/connect-flow.js";
import type { TokenService } from "../auth/token-service.js";
import { ConnectorError, isConnectorError } from "../core/errors.js";
import type { AppTools, ConnectorDefinition } from "../core/provider.js";
import type { ConnectorRegistry, ConnectorSummary } from "../core/registry.js";
import type { ActorContext, AgentDocumentEditor, Connection, ConnectorId, DocumentEditor, DocumentSink, DocumentSource, FetchOptions, OwnerRef,
  ToolInfo, ToolSource } from "../core/types.js";
import { userOwner } from "../core/types.js";
import type { ConnectorStore } from "../store/ports.js";

export interface ConnectorLogger {
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface GatewayDeps {
  store: ConnectorStore;
  registry: ConnectorRegistry;
  /** Null when connectors are disabled (no encryption key or a configuration problem). */
  tokens: TokenService | null;
  connect: ConnectFlow | null;
  logger: ConnectorLogger;
  /** Keeps administrator-added MCP servers current in the registry. */
  catalog?: { ensureFresh(): Promise<void>; invalidate(): void } | null;
  now?: () => number;
}

export interface PickerSession {
  connectorId: ConnectorId;
  expiresAt: number;
  config: Record<string, unknown>;
}

export type StartConnectResult =
  | { kind: "redirect"; authorizationUrl: string; expiresAt: Date; browserBinding: string }
  /** Apps without sign-in connect at once. */
  | { kind: "connected"; connection: Connection };

/** A connected app with its allowed tools, as an agent may use it. */
export interface ConnectedApp {
  connectionId: string;
  connectorId: ConnectorId;
  name: string;
  tools: ToolInfo[];
}

/**
 * The connector layer's front door. Modules get an ActorConnectors bound to one user and one module, and through it
 * typed capabilities: documents (Google Drive) and tools (MCP apps). Everything that reaches a provider is
 * token-managed and audited here, so modules cannot skip either.
 */
export class ConnectorGateway {
  constructor(private readonly deps: GatewayDeps) {}

  get enabled(): boolean {
    return !!this.deps.tokens && !!this.deps.connect;
  }

  async catalog(): Promise<ConnectorSummary[]> {
    await this.fresh();
    const list = this.deps.registry.list();
    return this.enabled ? list : list.map(entry => ({ ...entry, available: false }));
  }

  async isKnownConnector(id: string): Promise<boolean> {
    await this.fresh();
    return this.deps.registry.isKnown(id);
  }

  /** Call after the administrator changed the MCP server list through this instance. */
  invalidateCatalog(): void {
    this.deps.catalog?.invalidate();
  }

  forActor(actor: ActorContext): ActorConnectors {
    return new ActorConnectors(this.deps, actor);
  }

  /** The OAuth redirect lands here; the user is identified by the one-time state, not by a login session. */
  async completeConnect(connectorId: ConnectorId, params: CallbackParams): Promise<CallbackResult> {
    await this.fresh();
    return requireEnabled(this.deps).connect.complete(connectorId, params);
  }

  private async fresh(): Promise<void> {
    await this.deps.catalog?.ensureFresh();
  }
}

export class ActorConnectors {
  private readonly owner: OwnerRef;

  constructor(private readonly deps: GatewayDeps, private readonly actor: ActorContext) {
    this.owner = userOwner(actor.userId);
  }

  async list(): Promise<Connection[]> {
    return (await this.deps.store.listConnections(this.owner)).map(connection => this.withScopeCheck(connection));
  }

  /**
   * A connection made before the app asked for more access (e.g. Drive switched from picked files to the whole Drive)
   * is shown as needing a reconnect, so the user is asked once instead of searches silently finding less.
   */
  private withScopeCheck(connection: Connection): Connection {
    if (connection.status !== "active") return connection;
    const definition = tryGet(this.deps.registry, connection.connectorId);
    const missing = definition?.oauth?.requiredScopes.filter(scope => !connection.grantedScopes.includes(scope)) ?? [];
    if (!missing.length) return connection;
    return { ...connection, status: "reauth_required",
      lastError: `Reconnect ${definition!.name} to give LORA the access it now needs.` };
  }

  /** One usable connection of this user; not_connected / reauth_required otherwise. */
  async connection(connectionId: string): Promise<Connection> {
    await this.deps.catalog?.ensureFresh();
    return this.requireConnection(connectionId);
  }

  async startConnect(connectorId: string, options: { loginHint?: string | null } = {}): Promise<StartConnectResult> {
    const { connect, registry, store } = requireEnabled(this.deps);
    await this.deps.catalog?.ensureFresh();
    const definition = registry.get(connectorId);
    if (definition.auth === "none") {
      const connection = await store.upsertConnection({ owner: this.owner, connectorId: definition.id, externalAccountId: "public",
        accountLabel: null, grantedScopes: [], createdBy: this.owner.id }, () => null);
      await this.audit(connection, "connect", null, {}, Date.now());
      return { kind: "connected", connection };
    }
    return { kind: "redirect", ...await connect.start(this.owner, connectorId, options) };
  }

  /** Revokes the grant at the provider (best effort) and deletes the stored credential. Imported files stay. */
  async disconnect(connectionId: string): Promise<void> {
    const { tokens, registry, store } = requireEnabled(this.deps);
    await this.deps.catalog?.ensureFresh();
    const connection = await this.requireConnection(connectionId, { allowReauth: true, allowUnavailable: true });
    const started = Date.now();
    let revokeError: unknown = null;
    try {
      const definition = tryGet(registry, connection.connectorId);
      const saved = definition?.oauth ? await tokens.peek(this.owner, connectionId).catch(() => null) : null;
      if (saved && definition?.oauth) await definition.oauth.revoke(saved.refreshToken ?? saved.accessToken);
    } catch (error) {
      // The user's intent is to disconnect: delete our copy even if the provider could not be told.
      revokeError = error;
      this.deps.logger.warn({ connectionId, connectorId: connection.connectorId, code: errorCode(error) },
        "[connectors] provider revoke failed; deleting local credential anyway");
    }
    await store.revoke(this.owner, connectionId);
    await this.audit(connection, "disconnect", null, revokeError ? { revokeFailed: errorCode(revokeError) } : {}, started);
  }

  /** Settings for the provider's in-browser file chooser, with a short-lived access token. */
  async pickerSession(connectionId: string): Promise<PickerSession> {
    const { tokens, registry } = requireEnabled(this.deps);
    const connection = await this.connection(connectionId);
    const definition = registry.get(connection.connectorId);
    if (!definition.pickerConfig) throw new ConnectorError("invalid_request", `${definition.name} has no file picker.`);
    const started = Date.now();
    try {
      const token = await tokens.getAccessToken(this.owner, connectionId);
      // Not awaited: opening the picker should not wait on the audit write (audit never throws).
      void this.audit(connection, "picker_session", null, {}, started);
      return { connectorId: connection.connectorId, expiresAt: token.expiresAt, config: definition.pickerConfig(token.accessToken) };
    } catch (error) {
      await this.audit(connection, "picker_session", error, {}, started);
      throw error;
    }
  }

  async documentSource(connectionId: string): Promise<DocumentSource> {
    const { tokens, registry } = requireEnabled(this.deps);
    const connection = await this.connection(connectionId);
    const definition = registry.get(connection.connectorId);
    if (!definition.capabilities.includes("document_source") || !definition.documentSource) {
      throw new ConnectorError("invalid_request", `${definition.name} cannot provide documents.`);
    }
    const source = definition.documentSource(async options =>
      (await tokens.getAccessToken(this.owner, connectionId, options)).accessToken);
    return this.auditedSource(connection, source);
  }

  async documentSink(connectionId: string): Promise<DocumentSink> {
    const { tokens, registry } = requireEnabled(this.deps);
    const connection = await this.connection(connectionId);
    const definition = registry.get(connection.connectorId);
    if (!definition.capabilities.includes("document_sink") || !definition.documentSink) {
      throw new ConnectorError("invalid_request", `${definition.name} cannot save documents.`);
    }
    const sink = definition.documentSink(async options =>
      (await tokens.getAccessToken(this.owner, connectionId, options)).accessToken);
    return this.auditedSink(connection, sink);
  }

  /** Changes existing files with the user's own access; every call audited. */
  async documentEditor(connectionId: string): Promise<DocumentEditor> {
    const { tokens, registry } = requireEnabled(this.deps);
    const connection = await this.connection(connectionId);
    const definition = registry.get(connection.connectorId);
    if (!definition.capabilities.includes("document_editor") || !definition.documentEditor) {
      throw new ConnectorError("invalid_request", `${definition.name} cannot edit documents.`);
    }
    const editor = definition.documentEditor(async options =>
      (await tokens.getAccessToken(this.owner, connectionId, options)).accessToken);
    return this.auditedEditor(connection, editor);
  }

  /**
   * The platform's own editor identity for this connection's provider (Google Docs as LORA), or null when it is not
   * configured. Calls are audited against the user's connection: LORA acts for this user.
   */
  async agentEditor(connectionId: string): Promise<AgentDocumentEditor | null> {
    const { registry } = requireEnabled(this.deps);
    const connection = await this.connection(connectionId);
    const agent = registry.get(connection.connectorId).agentEditor;
    return agent ? this.auditedAgent(connection, agent) : null;
  }

  /** A connected app's allowed tools, token-managed and audited. */
  async tools(connectionId: string): Promise<ToolSource> {
    const connection = await this.connection(connectionId);
    return this.auditedTools(connection, this.appTools(connection));
  }

  /** Every tool of an app with whether policy allows it, through this user's own connection (administrator review). */
  async reviewTools(connectorId: string): Promise<Array<ToolInfo & { allowed: boolean }>> {
    const connections = (await this.list()).filter(c => c.connectorId === connectorId && c.status === "active");
    await this.deps.catalog?.ensureFresh();
    const definition = requireEnabled(this.deps).registry.get(connectorId);
    if (!connections.length) {
      throw new ConnectorError("not_connected", `Connect ${definition.name} yourself first, then its tools can be listed.`);
    }
    return this.appTools(connections[0]!).listAll();
  }

  /**
   * The user's connected apps with their allowed tools, for an agent. An app that cannot be reached right now is left
   * out (and logged) rather than failing the whole request.
   */
  async apps(): Promise<ConnectedApp[]> {
    if (!this.deps.tokens) return [];
    await this.deps.catalog?.ensureFresh();
    const registry = this.deps.registry;
    const candidates = (await this.list()).filter(c => c.status === "active" && tryGet(registry, c.connectorId)?.capabilities.includes("tools"));
    const results = await Promise.all(candidates.map(async connection => {
      try {
        const tools = await this.appTools(connection).list();
        return tools.length ? { connectionId: connection.id, connectorId: connection.connectorId,
          name: registry.get(connection.connectorId).name, tools } : null;
      } catch (error) {
        this.deps.logger.warn({ connectionId: connection.id, code: errorCode(error) }, "[connectors] app tools unavailable");
        return null;
      }
    }));
    return results.filter((app): app is ConnectedApp => !!app);
  }

  private appTools(connection: Connection): AppTools {
    const { tokens, registry } = requireEnabled(this.deps);
    const definition = registry.get(connection.connectorId);
    if (!definition.tools) throw new ConnectorError("invalid_request", `${definition.name} has no tools.`);
    const token = definition.auth === "oauth"
      ? async (options?: { rejected?: string }) => (await tokens.getAccessToken(this.owner, connection.id, options)).accessToken
      : null;
    return definition.tools({ connectionId: connection.id, token });
  }

  private auditedTools(connection: Connection, tools: ToolSource): ToolSource {
    return {
      list: options => tools.list(options),
      call: async (name, args, options) => {
        const started = Date.now();
        try {
          const result = await tools.call(name, args, options);
          await this.audit(connection, "tool_call", null, { isError: result.isError, truncated: result.truncated }, started, name,
            Buffer.byteLength(result.text));
          this.touch(connection);
          return result;
        } catch (error) {
          await this.audit(connection, "tool_call", error, {}, started, name);
          throw error;
        }
      },
    };
  }

  private auditedSource(connection: Connection, source: DocumentSource): DocumentSource {
    return {
      getMeta: async (ref, options) => {
        const started = Date.now();
        try {
          const meta = await source.getMeta(ref, options);
          await this.audit(connection, "get_meta", null, {}, started, ref);
          return meta;
        } catch (error) {
          await this.audit(connection, "get_meta", error, {}, started, ref);
          throw error;
        }
      },
      search: async (query, options) => {
        const started = Date.now();
        try {
          const found = await source.search(query, options);
          await this.audit(connection, "search", null, { results: found.length }, started, query);
          return found;
        } catch (error) {
          await this.audit(connection, "search", error, {}, started, query);
          throw error;
        }
      },
      fetch: async (ref: string, options?: FetchOptions) => {
        const started = Date.now();
        try {
          const file = await source.fetch(ref, options);
          await this.audit(connection, "fetch", null, { sha256: file.sha256, revision: file.meta.revision,
            exportedFrom: file.exportedFrom }, started, ref, file.bytes.length);
          this.touch(connection);
          return file;
        } catch (error) {
          await this.audit(connection, "fetch", error, {}, started, ref);
          throw error;
        }
      },
    };
  }

  private auditedSink(connection: Connection, sink: DocumentSink): DocumentSink {
    return {
      upload: async (input) => {
        const started = Date.now();
        try {
          const created = await sink.upload(input);
          await this.audit(connection, "upload", null, {
            mimeType: input.mimeType,
            convertToNative: Boolean(input.convertToNative),
            resultMimeType: created.mimeType,
            webUrl: created.webUrl,
          }, started, created.ref, input.bytes.length);
          this.touch(connection);
          return created;
        } catch (error) {
          await this.audit(connection, "upload", error, {
            mimeType: input.mimeType,
            convertToNative: Boolean(input.convertToNative),
          }, started, input.name, input.bytes.length);
          throw error;
        }
      },
    };
  }

  /** Wraps every method of `target` so each call is audited as `${prefix}_${method}`. */
  private audited<T extends object>(connection: Connection, prefix: string, target: T,
    describe: (method: string, args: unknown[]) => { target: string | null; metadata?: Record<string, unknown>; bytes?: number | null }): T {
    return new Proxy(target, {
      get: (object, property, receiver) => {
        const member = Reflect.get(object, property, receiver);
        if (typeof member !== "function" || typeof property !== "string") return member;
        return async (...args: unknown[]) => {
          const started = Date.now();
          const info = describe(property, args);
          try {
            const result = await member.apply(object, args);
            await this.audit(connection, `${prefix}_${property}`, null, info.metadata ?? {}, started, info.target, info.bytes ?? null);
            this.touch(connection);
            return result;
          } catch (error) {
            await this.audit(connection, `${prefix}_${property}`, error, info.metadata ?? {}, started, info.target, info.bytes ?? null);
            throw error;
          }
        };
      },
    });
  }

  private auditedEditor(connection: Connection, editor: DocumentEditor): DocumentEditor {
    return this.audited(connection, "edit", editor, (method, args) => {
      const ref = typeof args[0] === "string" ? args[0] : null;
      if (method === "replaceContent") {
        const input = args[1] as { bytes: Buffer; mimeType: string; expectedHeadRevisionId: string };
        return { target: ref, bytes: input.bytes.length, metadata: { mimeType: input.mimeType, expectedHeadRevisionId: input.expectedHeadRevisionId } };
      }
      if (method === "keepRevision" || method === "readRevision") return { target: ref, metadata: { revisionId: args[1] } };
      // The address shared with is the platform's own account, never a person's.
      if (method === "grantWriter") return { target: ref, metadata: { grantee: args[1] } };
      if (method === "removePermission") return { target: ref, metadata: { permissionId: args[1] } };
      return { target: ref };
    });
  }

  private auditedAgent(connection: Connection, agent: AgentDocumentEditor): AgentDocumentEditor {
    const wrapped = this.audited(connection, "agent", agent, (method, args) => {
      const ref = typeof args[0] === "string" ? args[0] : null;
      if (method === "apply") {
        const edits = args[1] as unknown[];
        return { target: ref, metadata: { identity: agent.identityEmail, edits: edits.length, requiredRevisionId: args[2] } };
      }
      return { target: ref, metadata: { identity: agent.identityEmail } };
    });
    return wrapped;
  }

  private touch(connection: Connection): void {
    this.deps.store.touch(this.owner, connection.id, new Date(this.deps.now?.() ?? Date.now()))
      .catch(error => this.deps.logger.warn({ connectionId: connection.id, code: errorCode(error) }, "[connectors] touch failed"));
  }

  private async requireConnection(connectionId: string, options: { allowReauth?: boolean; allowUnavailable?: boolean } = {}):
    Promise<Connection> {
    const stored = await this.deps.store.getConnection(this.owner, connectionId);
    const connection = stored ? this.withScopeCheck(stored) : null;
    if (!connection || connection.status === "revoked") {
      throw new ConnectorError("not_connected", "This connection does not exist or was disconnected.");
    }
    if (connection.status === "reauth_required" && !options.allowReauth) {
      throw new ConnectorError("reauth_required", connection.lastError ?? "Please reconnect this account.");
    }
    // An app the administrator removed cannot be used (but can still be disconnected).
    if (!options.allowUnavailable) this.deps.registry.get(connection.connectorId);
    return connection;
  }

  /** Audit failures are logged, never thrown: they must not break the user's action. */
  private async audit(connection: Connection, action: string, error: unknown, metadata: Record<string, unknown>,
    started: number, target: string | null = null, bytes: number | null = null): Promise<void> {
    if (error && !isConnectorError(error)) {
      this.deps.logger.error({ connectionId: connection.id, action, err: error instanceof Error ? error.message : String(error) },
        "[connectors] unexpected failure");
    }
    try {
      await this.deps.store.appendAudit({
        ownerId: this.owner.id, actorId: this.actor.userId, connectionId: connection.id, connectorId: connection.connectorId,
        action, target, outcome: error ? "error" : "ok", errorCode: error ? errorCode(error) : null, bytes,
        durationMs: Date.now() - started, module: this.actor.module, correlationId: this.actor.correlationId ?? null, metadata,
      });
    } catch (auditError) {
      this.deps.logger.error({ connectionId: connection.id, action, code: errorCode(auditError) }, "[connectors] audit write failed");
    }
  }
}

function requireEnabled(deps: GatewayDeps): GatewayDeps & { tokens: TokenService; connect: ConnectFlow } {
  if (!deps.tokens || !deps.connect) {
    throw new ConnectorError("connectors_disabled", "Connections are not set up on this server.");
  }
  return deps as GatewayDeps & { tokens: TokenService; connect: ConnectFlow };
}

function tryGet(registry: ConnectorRegistry, id: string): ConnectorDefinition | null {
  try {
    return registry.get(id);
  } catch {
    return null;
  }
}

const errorCode = (error: unknown) => isConnectorError(error) ? error.code : "internal";

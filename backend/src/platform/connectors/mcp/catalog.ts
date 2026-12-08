import type { ConnectorDefinition } from "../core/provider.js";
import type { ConnectorRegistry } from "../core/registry.js";
import type { McpServerRecord, McpServerStore } from "./server-store.js";

/**
 * Keeps the registry's MCP connectors in step with the administrator's list. Reloaded at most every `ttlMs` (other
 * server instances pick up changes within that time) and at once after a change made through this instance.
 */
export class McpCatalog {
  private loadedAt = 0;
  private loading: Promise<void> | null = null;

  constructor(private readonly deps: {
    store: McpServerStore;
    registry: ConnectorRegistry;
    build: (server: McpServerRecord) => ConnectorDefinition;
    ttlMs?: number;
    now?: () => number;
    onError?: (error: unknown) => void;
  }) {}

  async ensureFresh(): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    if (now - this.loadedAt < (this.deps.ttlMs ?? 30_000)) return;
    this.loading ??= this.reload().finally(() => { this.loading = null; });
    await this.loading;
  }

  invalidate(): void {
    this.loadedAt = 0;
  }

  private async reload(): Promise<void> {
    try {
      const servers = await this.deps.store.list();
      this.deps.registry.replaceDynamic(servers.map(this.deps.build));
      this.loadedAt = (this.deps.now ?? Date.now)();
    } catch (error) {
      // Keep serving the last good list; report and retry on the next call.
      this.deps.onError?.(error);
    }
  }
}

import { ConnectorError } from "./errors.js";
import type { ConnectorDefinition } from "./provider.js";
import type { ConnectorId } from "./types.js";

/** Built-in connectors the product knows about, whether or not this deployment has configured them. */
export const CONNECTOR_CATALOG: ReadonlyArray<{ id: ConnectorId; name: string; description: string; kind: "native"; auth: "oauth" }> = [
  {
    id: "google-drive",
    name: "Google Drive",
    description: "Import Google Docs, PDFs and Word files that you choose from your Google Drive.",
    kind: "native",
    auth: "oauth",
  },
];

export interface ConnectorSummary {
  id: ConnectorId;
  name: string;
  description: string;
  kind: "native" | "mcp";
  auth: "oauth" | "none";
  capabilities: string[];
  /** False when this deployment has not configured the connector. */
  available: boolean;
  /** What the app can see and do in this account, for the user (e.g. picked files only vs the whole Drive). */
  accessNote: string | null;
}

/**
 * The connectors this process can use: built-in ones (fixed at start) and remote MCP servers (replaced whenever the
 * administrator's list changes; see mcp/catalog.ts).
 */
export class ConnectorRegistry {
  private readonly builtIn: Map<string, ConnectorDefinition>;
  private dynamic = new Map<string, ConnectorDefinition>();

  constructor(definitions: ConnectorDefinition[]) {
    this.builtIn = new Map(definitions.map(definition => [definition.id, definition]));
  }

  /** Swaps in the current MCP servers in one step, so a lookup never sees a half-updated list. */
  replaceDynamic(definitions: ConnectorDefinition[]): void {
    this.dynamic = new Map(definitions.map(definition => [definition.id, definition]));
  }

  list(): ConnectorSummary[] {
    const builtIn = CONNECTOR_CATALOG.map(entry => {
      const definition = this.builtIn.get(entry.id);
      return { ...entry, capabilities: [...(definition?.capabilities ?? [])], available: !!definition, accessNote: definition?.accessNote ?? null };
    });
    const dynamic = [...this.dynamic.values()].map(definition => ({
      id: definition.id, name: definition.name, description: definition.description, kind: definition.kind,
      auth: definition.auth, capabilities: [...definition.capabilities], available: true, accessNote: definition.accessNote ?? null,
    }));
    return [...builtIn, ...dynamic];
  }

  get(id: string): ConnectorDefinition {
    const definition = this.builtIn.get(id) ?? this.dynamic.get(id);
    if (definition) return definition;
    if (CONNECTOR_CATALOG.some(entry => entry.id === id) || id.startsWith("mcp-")) {
      throw new ConnectorError("connector_unavailable", "This connector is not set up on this server (or was turned off).");
    }
    throw new ConnectorError("unknown_connector", "Unknown connector.");
  }

  isKnown(id: string): id is ConnectorId {
    return CONNECTOR_CATALOG.some(entry => entry.id === id) || this.dynamic.has(id);
  }

  /** Every available definition (built-in and MCP). */
  all(): ConnectorDefinition[] {
    return [...this.builtIn.values(), ...this.dynamic.values()];
  }
}

import { connectors } from "../../platform/connectors/index.js";
import type { Connection } from "../../platform/connectors/index.js";
import type { DriveFiles } from "../../mastra/analysis/tools/drive-tools.js";
import { importConnectorFiles } from "./connector-import.js";

/** The connection the agent uses: the user's active Google Drive connection, most recently used first. */
function activeDrive(connections: Connection[]): Connection | null {
  return connections
    .filter(c => c.connectorId === "google-drive" && c.status === "active")
    .sort((a, b) => (b.lastUsedAt ?? b.createdAt).getTime() - (a.lastUsedAt ?? a.createdAt).getTime())[0] ?? null;
}

/**
 * Google Drive for the analysis agent, over the platform connector layer: same tokens, audit log, import checks and
 * provenance as the "Add from Google Drive" button. With drive.file, search sees only files the user picked before.
 */
export function createDriveFiles(): DriveFiles {
  const forUser = async (userId: string) => {
    const gateway = await connectors();
    const actor = gateway.forActor({ userId, module: "analysis" });
    const available = gateway.enabled && (await gateway.catalog()).some(c => c.id === "google-drive" && c.available);
    return { actor, available, connection: available ? activeDrive(await actor.list()) : null };
  };

  return {
    async status(userId) {
      const { available, connection } = await forUser(userId);
      return { available, connected: !!connection, account: connection?.accountLabel ?? null };
    },

    async search(userId, query) {
      const { actor, connection } = await forUser(userId);
      if (!connection) return [];
      const source = await actor.documentSource(connection.id);
      return (await source.search(query, { limit: 8 })).map(file => ({ ref: file.ref, name: file.name, modifiedAt: file.modifiedAt }));
    },

    async importFile(userId, ref) {
      const { connection } = await forUser(userId);
      if (!connection) throw Object.assign(new Error("Google Drive is not connected."), { code: "not_connected" });
      const result = await importConnectorFiles({ user: { id: userId }, connectionId: connection.id, refs: [ref], module: "analysis" });
      const file = result.files[0];
      if (!file) throw new Error(result.errors[0]?.message ?? "The file could not be imported.");
      return { fileId: file.fileId, title: file.title };
    },
  };
}

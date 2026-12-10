import { connectors } from "../../platform/connectors/index.js";
import type { ConnectedApps } from "../../mastra/analysis/tools/app-tools.js";

/**
 * The user's connected apps for the analysis agent, over the platform connector layer: only apps an administrator
 * approved, only tools the administrator's policy allows (read-only), every call audited with module "analysis".
 */
export function createConnectedApps(): ConnectedApps {
  const actor = async (userId: string) => (await connectors()).forActor({ userId, module: "analysis" });
  return {
    async list(userId) {
      const apps = await (await actor(userId)).apps();
      return apps.map(app => ({
        connectionId: app.connectionId,
        name: app.name,
        tools: app.tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          readOnly: tool.readOnly,
          destructive: tool.destructive,
        })),
      }));
    },
    async call(userId, connectionId, tool, args, signal) {
      return (await (await actor(userId)).tools(connectionId)).call(tool, args, { signal });
    },
  };
}

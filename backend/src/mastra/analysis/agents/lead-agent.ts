import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { leadAgentPrompt } from "../prompts/lead-agent.js";
import type { ComplianceRun } from "../schemas/ledger.js";
import type { ComplianceDeps } from "../specialists/compliance/run-compliance-check.js";
import { createDocumentTools } from "../tools/document-tools.js";
import { createKnowledgeTools } from "../tools/kb-tools.js";
import type { LeadContext } from "../tools/lead-tools.js";
import { createLeadTools } from "../tools/lead-tools.js";
import { createSessionTools } from "../tools/session-tools.js";
import { createRedlineTools } from "../tools/redline-tools.js";

/**
 * The lead agent of one conversation turn: shared reading, knowledge and session tools, plus the compliance
 * specialist as a tool. Built per turn so its instructions list the session's current documents and runs, and its
 * tools can only reach this session.
 */
export function createLeadAgent(ctx: LeadContext, model: MastraModelConfig, compliance: Omit<ComplianceDeps, "store" | "catalog">,
  runs: ComplianceRun[] = [], notes: string[] = [], options: { writer?: boolean; sessionMemory?: string | null; extraTools?: Record<string, unknown> } = {}): Agent {
  return new Agent({
    id: "lead-agent",
    name: "Legal analysis assistant",
    instructions: leadAgentPrompt(ctx.documents, runs, notes, options),
    model,
    tools: { ...createDocumentTools(ctx), ...createKnowledgeTools(ctx), ...createSessionTools(ctx), ...createLeadTools(ctx, compliance), ...createRedlineTools(ctx),
      ...(options.extraTools ?? {}) } as never,
  });
}

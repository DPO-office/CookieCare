import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { createComplianceTools } from "../tools/compliance-tools.js";
import type { ComplianceRunState } from "../context.js";
import { complianceAgentPrompt } from "../prompts/compliance-agent.js";

/**
 * The Compliance specialist: a dynamic agent that plans its own steps (read, scope, assess, re-check) with tools
 * bound to one run. Built per run, because its instructions carry that run's brief and its tools that run's state.
 */
export function createComplianceAgent(state: ComplianceRunState, model: MastraModelConfig): Agent {
  const documents = state.documents.map(d => ({ id: d.id, name: d.name,
    role: state.subjects.includes(d) ? "subject" : state.run.brief.documents.find(b => b.docId === d.id)?.role === "subject"
      ? "original of a what-if copy (read only)" : state.run.brief.documents.find(b => b.docId === d.id)?.role ?? "reference",
    type: d.profile?.documentType ?? null, whatIf: !!d.derivedFrom }));
  return new Agent({
    id: "compliance-specialist",
    name: "Compliance specialist",
    instructions: complianceAgentPrompt(state.run.brief, documents),
    model,
    tools: createComplianceTools(state),
  });
}

import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import type { SessionContext } from "../context.js";
import { issueSpotterPrompt } from "../prompts/issue-spotter.js";
import { createDocumentTools } from "../tools/document-tools.js";
import { createIssueTools } from "../tools/issue-tools.js";
import type { IssueRunState } from "../tools/issue-tools.js";

/** The reading tools the issue spotter may use: no fetching, no listing other documents. */
export const ISSUE_READ_TOOLS = ["document_outline", "read_section", "read_page", "search_document", "find_phrases",
  "read_definitions", "follow_references"] as const;

/**
 * The issue spotter: a separate agent because its job has its own method (a free read for risks, not a checklist), its
 * own checkable output (issues with code-verified quotes) and needs a fresh context of its own. Built per review.
 */
export function createIssueSpotterAgent(ctx: SessionContext, state: IssueRunState, model: MastraModelConfig,
  brief: { standardTitle: string; gradedTopics: string[] }): Agent {
  const reading = createDocumentTools(ctx, { readLimit: 12_000 }) as Record<string, unknown>;
  const tools = { ...Object.fromEntries(ISSUE_READ_TOOLS.map(id => [id, reading[id]])), ...createIssueTools(state) };
  return new Agent({
    id: "issue-spotter",
    name: "Issue spotter",
    instructions: issueSpotterPrompt({ documentName: state.doc.name, side: state.side, standardTitle: brief.standardTitle,
      gradedTopics: brief.gradedTopics, maxIssues: state.maxIssues }),
    model,
    tools: tools as never,
  });
}

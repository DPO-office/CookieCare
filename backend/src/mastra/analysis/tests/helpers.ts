import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import type { ComplianceRunState } from "../context.js";
import { createComplianceTools } from "../tools/compliance-tools.js";
import type { LeadContext } from "../tools/lead-tools.js";
import { createLeadTools } from "../tools/lead-tools.js";
import { createSessionTools } from "../tools/session-tools.js";
import { createDocumentTools } from "../tools/document-tools.js";

/** Every tool any agent can be given today, by id (created on an empty state; nothing is executed). */
export function allTools(): Record<string, { description?: string; inputSchema?: unknown }> {
  const state = { documents: [], links: { list: [], save: async () => {} }, ledger: [], run: { brief: { documents: [] } } } as unknown as ComplianceRunState;
  const lead = { documents: [], links: { list: [], save: async () => {} }, userMessage: "", runsTouched: [] } as unknown as LeadContext;
  return { ...createDocumentTools(lead), ...createComplianceTools(state), ...createSessionTools(state), ...createLeadTools(lead, { specialistModel: null as never, assessor: null as never }) } as never;
}

// ---- scripted agent models: one reply per model call ----

type Part = Record<string, unknown>;
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
export const toolStep = (calls: { name: string; args: unknown }[]): Part[] => [{ type: "stream-start", warnings: [] },
  ...calls.map((c, i) => ({ type: "tool-call", toolCallId: `call-${c.name}-${i}-${Math.random()}`, toolName: c.name, input: JSON.stringify(c.args) })),
  { type: "finish", finishReason: "tool-calls", usage }];
export const textStep = (text: string): Part[] => [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: text }, { type: "text-end", id: "t" }, { type: "finish", finishReason: "stop", usage }];

/** One scripted reply per model call, served through whichever of doStream / doGenerate the agent loop uses. `seen` gets each prompt. */
export function scriptedModel(steps: (() => Part[])[], seen: string[], offered?: string[][]) {
  let i = 0;
  const next = (options: { prompt: unknown; tools?: { name?: string }[] }) => {
    seen.push(JSON.stringify(options.prompt));
    offered?.push((options.tools ?? []).map(t => t.name ?? "").filter(Boolean));
    return (steps[i++] ?? (() => textStep("Done.")))();
  };
  return new MastraLanguageModelV2Mock({
    doStream: (async (options: { prompt: unknown; tools?: { name?: string }[] }) => {
      const parts = next(options);
      return { stream: new ReadableStream({ start(c) { parts.forEach(p => c.enqueue(p)); c.close(); } }) };
    }) as never,
    doGenerate: (async (options: { prompt: unknown; tools?: { name?: string }[] }) => {
      const parts = next(options);
      const content = parts.flatMap((p): Part[] => p.type === "tool-call"
        ? [{ type: "tool-call", toolCallId: p.toolCallId, toolName: p.toolName, input: p.input }]
        : p.type === "text-delta" ? [{ type: "text", text: p.delta }] : []);
      const finish = parts.find(p => p.type === "finish")!;
      return { content, finishReason: finish.finishReason, usage: finish.usage, warnings: [] };
    }) as never,
  });
}

/** Fake second check: agrees with every finding it is shown. */
export function verifierAgrees(prompt: string) {
  const findings = [...prompt.split("# First lawyer's findings")[1]!.matchAll(/^- \[([^\]]+)\] status: (\w+)/gm)];
  return { inputTokens: 50, outputTokens: 10, text: JSON.stringify({ elements: findings.map(m =>
    ({ elementId: m[1], agree: true, status: m[2], quotes: [], note: "Agree." })) }) };
}

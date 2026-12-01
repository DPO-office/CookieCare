import { Agent } from "@mastra/core/agent";
import type { MastraModelConfig } from "@mastra/core/llm";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { writerPrompt } from "../prompts/writer.js";
import type { PresentationSkill } from "../skills/presentation/index.js";

/**
 * The writer of one answer: a fresh context with only the request and the facts, and one tool to read the
 * presentation skills that fit. Custom style skills (the user's or their firm's) are given in full up front, because
 * they come before the writer's own judgement.
 */
export function createWriterAgent(model: MastraModelConfig, skills: PresentationSkill[], loaded: string[] = []): Agent {
  const byId = new Map(skills.map(s => [s.id, s]));
  const custom = skills.filter(s => s.custom);
  const loadSkill = createTool({
    id: "load_skill",
    description: "Read a presentation skill: how to weigh, order and shape one kind of content for its reader. Load the one or " +
      "two that fit the request before writing.",
    inputSchema: z.object({ id: z.string().describe("A skill id from the list in your instructions") }),
    execute: async ({ id }) => {
      const skill = byId.get(id.trim());
      if (!skill) return { error: `No skill "${id}". Available: ${[...byId.keys()].join(", ")}` };
      loaded.push(skill.id);
      return { id: skill.id, guidance: skill.body };
    },
  });
  const styleGuides = custom.map(s => `\n\nSTYLE GUIDE SET BY THE USER (${s.id}); follow it (rule 1b):\n${s.body}`).join("");
  return new Agent({
    id: "writer-agent",
    name: "Answer writer",
    instructions: writerPrompt(skills.filter(s => !s.custom)) + styleGuides,
    model,
    tools: { load_skill: loadSkill },
  });
}

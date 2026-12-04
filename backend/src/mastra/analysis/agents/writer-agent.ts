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
export function createWriterAgent(model: MastraModelConfig, skills: PresentationSkill[], loaded: string[] = [],
  sendBack?: { request: { what: string; why: string } | null }): Agent {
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
    tools: { load_skill: loadSkill, ...(sendBack ? { request_more_work: createTool({
      id: "request_more_work",
      description: "Only when a part the user asked for was never worked on (it is not in the facts and not listed under 'Not done'): " +
        "send the work back to the analyst once, saying exactly what is missing. Not for missing documents, limits or things " +
        "listed as not done: present those as they are. After calling it, reply with the single word OK.",
      inputSchema: z.object({ what: z.string().min(1).max(500).describe("The part of the request that has no facts yet"),
        why: z.string().min(1).max(300).describe("Why it cannot be answered from the facts given") }),
      execute: async ({ what, why }) => {
        if (sendBack.request) return { error: "Work was already sent back once; write the answer from the facts you have." };
        sendBack.request = { what, why };
        return { sentBack: true, instruction: "Stop here and reply with the single word OK." };
      },
    }) } : {}) },
  });
}

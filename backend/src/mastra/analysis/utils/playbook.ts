import { z } from "zod";
import type { AnalysisDocument } from "../schemas/document.js";
import { PlaybookExtractionSchema } from "../schemas/playbook.js";
import type { PlaybookExtraction } from "../schemas/playbook.js";
import type { RegimeInfo, RuleCard } from "../schemas/rule-card.js";
import { PLAYBOOK_READER_PROMPT } from "../prompts/playbook-reader.js";
import { callForJson } from "./assess.js";
import type { ModelCall } from "./assess.js";
import { checkQuote } from "./quote.js";
import { renderBlocks, wrapUntrusted } from "./render.js";

const extractionSchema = z.toJSONSchema(PlaybookExtractionSchema) as Record<string, unknown>;

/**
 * Reads a playbook once (one model call) and keeps the result on the document, so later checks reuse it. The
 * positions' quotes are checked when they become cards (playbookToCards); nothing here is trusted on its own.
 */
export async function readPlaybook(call: ModelCall, playbook: AnalysisDocument): Promise<{ extraction: PlaybookExtraction; usage: { inputTokens: number; outputTokens: number } }> {
  if (playbook.playbook) return { extraction: playbook.playbook, usage: { inputTokens: 0, outputTokens: 0 } };
  const { output, usage } = await callForJson<PlaybookExtraction>(call, { system: PLAYBOOK_READER_PROMPT, schema: extractionSchema,
    prompt: `# Playbook\n${wrapUntrusted(playbook, renderBlocks(playbook))}` }, PlaybookExtractionSchema);
  return { extraction: output, usage };
}

export interface PlaybookCards {
  regime: RegimeInfo;
  cards: RuleCard[];
  /** Positions dropped because none of their quotes could be found in the playbook. */
  rejected: { topic: string; reason: string }[];
}

/**
 * Turns extracted playbook positions into rule cards. Code checks every quote against the uploaded playbook; a
 * position with no verifiable quote is rejected, not trusted. The regime id is `playbook:<docId>`.
 */
export function playbookToCards(playbook: AnalysisDocument, extraction: PlaybookExtraction): PlaybookCards {
  const regimeId = `playbook:${playbook.id}`;
  const regimeName = extraction.title?.trim() || playbook.name;
  const cards: RuleCard[] = [];
  const rejected: PlaybookCards["rejected"] = [];
  const usedIds = new Set<string>();

  extraction.positions.forEach((position, index) => {
    const found = position.quotes.map(q => checkQuote(playbook, q)).flatMap(c => c.status === "missing" ? [] : [c.quote]);
    if (!found.length) {
      rejected.push({ topic: position.topic, reason: "None of its quotes appear in the playbook" });
      return;
    }
    let slug = position.topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `position-${index + 1}`;
    if (usedIds.has(slug)) slug = `${slug}-${index + 1}`;
    usedIds.add(slug);
    const first = found.sort((a, b) => a.start - b.start)[0]!;
    const section = playbook.sections.find(s => s.start <= first.start && first.start < s.end && s.id !== "s0" &&
      !playbook.sections.some(inner => inner.parentId === s.id && inner.start <= first.start && first.start < inner.end));
    cards.push({
      id: `${regimeId}:${slug}`, regimeId, regimeName, source: "playbook",
      citation: { label: section?.ref ? `${regimeName} ${section.ref}` : `${regimeName}: ${position.topic}`,
        path: section?.ref ? [section.ref] : [position.topic] },
      title: position.topic,
      text: found.map(q => q.text).join("\n"),
      parentText: null, definitions: [], linked: [],
      tags: { addressees: [], documentTypes: extraction.appliesTo, triggers: null, checkable: true },
      relations: [],
      checklist: position.checklist.map((description, i) => ({ id: `${slug}-${i + 1}`, description, kind: "mandatory",
        proofGuidance: null, traps: [] })),
      traps: [],
      positions: { preferred: position.preferred, fallback: position.fallback, unacceptable: position.unacceptable },
      provenance: { publicationId: null, record: null, playbookQuote: { docId: playbook.id, start: first.start, end: first.end } },
      reviewStatus: "playbook",
    });
  });

  return {
    regime: { id: regimeId, name: regimeName, shortName: regimeName.slice(0, 40), jurisdiction: null, publicationId: null,
      ruleCount: cards.length, taggedRuleCount: 0, checklistRuleCount: cards.filter(c => c.checklist.length).length },
    cards, rejected,
  };
}

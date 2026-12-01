import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SessionContext } from "../context.js";
import { cardsFor } from "../context.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { matchCitation } from "../utils/citation.js";
import { checklistOf } from "../utils/scope.js";

/**
 * Knowledge-base tools for any agent: which laws and playbooks exist, find provisions, read one in full with what it
 * must be read with. Law text comes only from active KB publications (see catalog.ts).
 */

/**
 * Stand-in until the KB hybrid retriever is wired into RuleCatalog.search: citation match first, then word overlap
 * on title and text. It misses synonyms; the catalog's own search replaces it when present.
 */
export function searchCards(cards: RuleCard[], query: string): RuleCard[] {
  const byCitation = matchCitation(query, cards);
  if (byCitation.length) return byCitation;
  const words = query.toLowerCase().split(/\W+/).filter(w => w.length >= 4);
  return cards.map(c => ({ c, n: words.filter(w => `${c.title} ${c.text}`.toLowerCase().includes(w)).length }))
    .filter(x => x.n > 0).sort((a, b) => b.n - a.n).map(x => x.c);
}

export function createKnowledgeTools(ctx: SessionContext, options: {
  /**
   * Shorter lookups for an agent that re-sends its whole context every step (the compliance specialist): law text up
   * to 3k, definitions as terms and linked provisions as citations unless asked for in full. In the G3 diagnostic
   * (2026-12-01) full lookups added 10–15k tokens per step.
   */
  compact?: boolean;
} = {}) {
  const listRegimes = createTool({
    id: "list_regimes",
    description: "The laws and playbooks available in the knowledge base, with how many rules each has.",
    inputSchema: z.object({}),
    execute: async () => ({ regimes: (await ctx.catalog.listRegimes(ctx.actorId)).map(r => ({ id: r.id, name: r.name,
      jurisdiction: r.jurisdiction, rules: r.ruleCount, reviewedChecklists: r.checklistRuleCount })) }),
  });

  const findRules = createTool({
    id: "find_rules",
    description: "Look up provisions of one law or playbook by citation ('Article 5(1)', 'Section 8') or by words ('notice period').",
    inputSchema: z.object({ regimeId: z.string(), query: z.string() }),
    execute: async ({ regimeId, query }) => {
      const found = ctx.catalog.search
        ? await ctx.catalog.search(ctx.actorId, regimeId, query, 26)
        : searchCards(await cardsFor(ctx, regimeId), query);
      if (!found.length && !(await cardsFor(ctx, regimeId)).length) return { error: `No rules available for "${regimeId}". Call list_regimes.` };
      return { rules: found.slice(0, 25).map(c => ({ citation: c.citation.label, text: c.text.slice(0, 240) })),
        more: Math.max(0, found.length - 25) };
    },
  });

  const lookupProvision = createTool({
    id: "lookup_provision",
    description: "Read one provision of a law or playbook in full: its text, lead-in, the definitions it uses, the exceptions and " +
      "provisions it must be read with, and its checklist when the knowledge base has a reviewed one.",
    inputSchema: z.object({ regimeId: z.string(), citation: z.string(),
      full: z.boolean().optional().describe("Full text, definitions and linked provisions when a short lookup is not enough") }),
    execute: async ({ regimeId, citation, full }) => {
      const brief = options.compact && !full;
      const cards = await cardsFor(ctx, regimeId);
      if (!cards.length) return { error: `No rules available for "${regimeId}". Call list_regimes.` };
      const found = matchCitation(citation, cards).slice(0, 5);
      if (!found.length) return { error: `"${citation}" was not found in ${regimeId}. Try find_rules.` };
      return { provisions: found.map(c => ({ citation: c.citation.label, source: c.source, title: c.title, text: c.text.slice(0, brief ? 3_000 : 8_000),
        leadIn: brief ? c.parentText?.slice(0, 600) ?? null : c.parentText,
        definitions: brief ? c.definitions.map(d => d.term) : c.definitions.map(d => ({ term: d.term, text: d.text.slice(0, 1_200) })),
        readWith: brief ? c.linked.map(l => `${l.citation} (${l.reason})`) : c.linked.map(l => ({ citation: l.citation, why: l.reason, text: l.text.slice(0, 2_000) })),
        checklist: c.checklist.length ? checklistOf(c).map(i => i.description) : null,
        positions: c.positions, reviewed: c.reviewStatus === "approved" })) };
    },
  });

  return { list_regimes: listRegimes, find_rules: findRules, lookup_provision: lookupProvision };
}

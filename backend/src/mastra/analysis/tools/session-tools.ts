import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SessionContext } from "../context.js";
import { documentOf, subjectOf } from "../context.js";
import { VerdictSchema } from "../schemas/common.js";
import { deriveHypotheticalMany } from "../utils/build-document.js";
import { checkQuote } from "../utils/quote.js";
import { sectionLabel } from "../utils/render.js";
import { renderReport } from "../utils/report.js";

/**
 * Conversation tools for any agent: what was already found in this session (the ledger), whether some words are
 * really in a document, and what-if copies of a document. They let follow-ups reuse recorded findings and let an
 * agent quote a document safely outside a compliance check.
 */
export function createSessionTools(ctx: SessionContext) {
  const ledgerQuery = createTool({
    id: "ledger_query",
    description: "Findings already recorded in this conversation (verdicts with their quotes and reasons). Filter by document, " +
      "citation or verdict. Use it to answer follow-ups ('why is X not met?', 'show only gaps') without checking again.",
    inputSchema: z.object({ docId: z.string().optional(), citation: z.string().optional(), verdict: VerdictSchema.optional(),
      runId: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }),
    execute: async ({ docId, citation, verdict, runId, limit }) => {
      const all = await ctx.store.listLedger(ctx.sessionId, { ...(runId ? { runId } : {}), ...(docId ? { docId } : {}) });
      const wanted = citation?.toLowerCase().replace(/\s+/g, " ").trim();
      const rows = all.filter(e => (!wanted || e.citationLabel.toLowerCase().includes(wanted)) && (!verdict || e.verdict === verdict));
      return { total: rows.length, entries: rows.slice(0, limit ?? 30).map(e => ({ entryId: e.id, runId: e.runId, document: subjectOf(e),
        citation: e.citationLabel, source: e.ruleSource, verdict: e.verdict, status: e.status, position: e.position,
        reasoning: e.reasoning.slice(0, 600), conflicts: e.conflicts, assumptions: e.assumptions, hypothetical: e.hypothetical,
        items: e.elements.map(el => ({ item: el.description.slice(0, 160), status: el.status,
          quotes: el.quotes.map(q => ({ docId: q.docId, text: q.text.slice(0, 300) })) })) })) };
    },
  });

  const verifyQuote = createTool({
    id: "verify_quote",
    description: "Check that words really appear in a document before quoting them to the user. Send ALL the quotes of an answer in " +
      "one call. For each, returns the document's exact wording and where it is, or says the words are not there.",
    inputSchema: z.object({ quotes: z.array(z.object({ docId: z.string(), text: z.string().min(1),
      blockId: z.string().optional().describe("The [b..] id, if known") })).min(1).max(40) }),
    execute: async ({ quotes }) => {
      const results = quotes.map(({ docId, text, blockId }) => {
        const doc = ctx.documents.find(d => d.id === docId);
        if (!doc) return { text: text.slice(0, 80), found: false, note: `No document "${docId}".` };
        const result = checkQuote(doc, { blockId: blockId ?? "", text });
        if (result.status === "missing") return { text: text.slice(0, 80), found: false, note: result.note };
        const block = doc.blocks.find(b => b.start <= result.quote.start && result.quote.start < b.end);
        const section = block ? doc.sections.find(s => s.id === block.sectionId) : null;
        return { found: true, exactWording: result.quote.text, docId, blockId: block?.id ?? null, page: block?.page ?? null,
          start: result.quote.start, end: result.quote.end,
          section: section ? sectionLabel(section) : null, ...(result.status === "elsewhere" && blockId ? { note: result.note } : {}) };
      });
      const missing = results.filter(r => !r.found).length;
      return { results, ...(missing ? { warning: `${missing} quote(s) are not in the documents: do not show them as quotes.` } : {}) };
    },
  });

  const createHypothetical = createTool({
    id: "create_hypothetical",
    description: "Make a what-if copy of a document with one or more sections replaced by new wording, so it can be read or checked as if " +
      "the change were made. Give section and replacementText for one change, or edits for several changes together. " +
      "The copy is marked as hypothetical everywhere it is used.",
    inputSchema: z.object({
      docId: z.string(),
      section: z.string().optional().describe("One section to replace (use edits to change several sections together)"),
      replacementText: z.string().min(1).optional().describe("New wording for section"),
      edits: z.array(z.object({ section: z.string(), replacementText: z.string().min(1) })).min(1).max(10).optional()
        .describe("Several section replacements applied together"),
    }),
    execute: async ({ docId, section, replacementText, edits }) => {
      const doc = documentOf(ctx, docId);
      const list = edits?.length
        ? edits.map(e => ({ sectionRef: e.section, replacementText: e.replacementText }))
        : section && replacementText ? [{ sectionRef: section, replacementText }] : [];
      if (!list.length) return { error: "Give section and replacementText, or an edits list." };
      const rootId = doc.derivedFrom?.docId ?? doc.id;
      const n = ctx.documents.filter(d => (d.derivedFrom?.docId ?? d.id) === rootId && d.derivedFrom).length + 1;
      try {
        const copy = deriveHypotheticalMany(doc, list, `${rootId}-whatif-${n}`);
        await ctx.store.saveDocument(copy);
        ctx.documents.push(copy);
        return { docId: copy.id, name: copy.name };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  const ledgerReport = createTool({
    id: "ledger_report",
    description: "A ready report of recorded results, written by code from the record: verdicts, the quotes behind them with pages, " +
      "sources, assumptions and conflicts. mode: full (everything), gaps (only what is not met, partial or needs review), summary " +
      "(counts and the gaps in one line each). Present it, shorten it or translate it, but keep verdicts and quotes as they are.",
    inputSchema: z.object({ runId: z.string().optional(), docId: z.string().optional(),
      mode: z.enum(["full", "gaps", "summary"]).default("full") }),
    execute: async ({ runId, docId, mode }) => {
      const entries = await ctx.store.listLedger(ctx.sessionId, { ...(runId ? { runId } : {}) });
      const wanted = entries.filter(e => !docId || subjectOf(e) === docId);
      if (!wanted.length) return { error: "No results are recorded for that. Run a check first." };
      return { report: renderReport(wanted, ctx.documents, mode ?? "full"), results: wanted.length };
    },
  });

  return { ledger_query: ledgerQuery, verify_quote: verifyQuote, create_hypothetical: createHypothetical, ledger_report: ledgerReport };
}

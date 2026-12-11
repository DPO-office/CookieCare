import { randomUUID } from "node:crypto";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { LeadContext } from "./lead-tools.js";
import type { Redline } from "../utils/redline.js";
import { verifyProposal } from "../utils/redline.js";

const MAX_REDLINES_PER_DOC = 120;

/**
 * Drafting tools: propose a change to a document, list the changes, withdraw one. Code checks every proposal against
 * the document word for word; the marked-up document is built by code from the original text and these changes.
 */
export function createRedlineTools(ctx: LeadContext) {
  const proposedBy = () => ctx.skillTurn ? `skill:${ctx.skillTurn.loaded.root.name}@${ctx.skillTurn.loaded.root.version}` : "assistant";

  const propose = createTool({
    id: "propose_redline",
    description: "Propose one change to a document: words to delete (copied exactly from the clause), new words, or both. For a pure " +
      "insertion give insertAfter (exact words the new text follows). Code checks the words are really in that clause and that the change " +
      "does not overlap another one. Base each change on recorded results where there are any (ledgerEntryIds).",
    inputSchema: z.object({
      docId: z.string(), clauseRef: z.string().min(1).describe("The clause the change is in, e.g. '9.2'"),
      deleteText: z.string().max(4_000).optional().describe("Exact words to remove, copied from the clause"),
      insertText: z.string().max(6_000).optional().describe("The new words"),
      insertAfter: z.string().max(1_000).optional().describe("Pure insertion only: exact words in the clause the new text follows"),
      reason: z.string().min(1).max(600).describe("Why: the rule, position or gap this change addresses"),
      ledgerEntryIds: z.array(z.string()).max(10).optional().describe("Recorded results (from ledger_query) the change rests on"),
      label: z.string().max(60).optional().describe("Optional status name the user's method gives this change, e.g. 'REDLINED_TO_FALLBACK'"),
      internalNote: z.string().max(1_200).optional().describe("Optional internal rationale for the user's team; never put in the document"),
    }),
    execute: async input => {
      const doc = ctx.documents.find(d => d.id === input.docId);
      if (!doc) return { error: `Unknown document "${input.docId}". Call documents_list.` };
      if (doc.derivedFrom) return { error: "Changes go on the real document, not on a what-if copy." };
      const existing = await ctx.store.listRedlines(ctx.sessionId, doc.id);
      if (existing.filter(r => r.status === "proposed").length >= MAX_REDLINES_PER_DOC) return { error: `At most ${MAX_REDLINES_PER_DOC} changes per document.` };
      const known = new Set((await ctx.store.listLedger(ctx.sessionId)).map(e => e.id));
      const checked = verifyProposal(doc, input, existing, known);
      if ("error" in checked) return { error: checked.error };
      const redline: Redline = { id: `R${existing.length + 1}-${randomUUID().slice(0, 6)}`, sessionId: ctx.sessionId, docId: doc.id, ...checked.change,
        reason: input.reason.trim(), ledgerEntryIds: input.ledgerEntryIds ?? [], proposedBy: proposedBy(), createdAt: new Date().toISOString(), status: "proposed",
        ...(input.label?.trim() ? { label: input.label.trim() } : {}), ...(input.internalNote?.trim() ? { internalNote: input.internalNote.trim() } : {}) };
      await ctx.store.saveRedline(redline);
      (ctx.redlinesTouched ??= new Set()).add(doc.id);
      const inserted = redline.kind === "insert" ? ` ${redline.insertText}` : redline.insertText;
      const before = doc.text.slice(Math.max(0, redline.start - 60), redline.start);
      const after = doc.text.slice(redline.end, Math.min(doc.text.length, redline.end + 60));
      const resultingText = `${before}${inserted}${after}`.replace(/\s+/g, " ").trim();
      return { redlineId: redline.id, clause: redline.clauseRef, kind: redline.kind, deleted: redline.deleteText, inserted: redline.insertText, resultingText };
    },
  });

  const list = createTool({
    id: "list_redlines",
    description: "The changes proposed so far for a document (or all documents), with their ids.",
    inputSchema: z.object({ docId: z.string().optional() }),
    execute: async ({ docId }) => {
      const all = (await ctx.store.listRedlines(ctx.sessionId, docId)).filter(r => r.status === "proposed");
      return { changes: all.map(r => ({ redlineId: r.id, docId: r.docId, clause: r.clauseRef, kind: r.kind, deleted: r.deleteText.slice(0, 300),
        inserted: r.insertText.slice(0, 300), reason: r.reason, ...(r.label ? { label: r.label } : {}),
        ...(r.internalNote ? { internalNote: r.internalNote.slice(0, 300) } : {}) })) };
    },
  });

  const withdraw = createTool({
    id: "withdraw_redline",
    description: "Withdraw a change proposed earlier (it is kept in the record as withdrawn).",
    inputSchema: z.object({ redlineId: z.string() }),
    execute: async ({ redlineId }) => {
      const found = (await ctx.store.listRedlines(ctx.sessionId)).find(r => r.id === redlineId && r.status === "proposed");
      if (!found) return { error: `No open change "${redlineId}". Call list_redlines.` };
      await ctx.store.saveRedline({ ...found, status: "withdrawn" });
      (ctx.redlinesTouched ??= new Set()).add(found.docId);
      return { withdrawn: redlineId };
    },
  });

  return { propose_redline: propose, list_redlines: list, withdraw_redline: withdraw };
}

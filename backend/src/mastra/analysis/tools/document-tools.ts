import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SessionContext } from "../context.js";
import { documentOf } from "../context.js";
import type { AnalysisDocument, Section } from "../schemas/document.js";
import { hostOf, makeTraceStep } from "../schemas/trace.js";
import { buildDocument } from "../utils/build-document.js";
import { findSection, outline, renderBlocks, sectionLabel, wrapUntrusted } from "../utils/render.js";

/**
 * Reading tools for any agent: list, outline, read, search and follow the user's documents, and fetch the pages
 * they link to. Nothing here judges; every tool returns document text with block ids so answers can be quoted and
 * checked. Descriptions stay domain-neutral (tests/bias.test.ts).
 */

/** Characters one read returns before it stops and says where to continue. */
export const READ_LIMIT = 30_000;
/** Linked pages one session may fetch. */
export const MAX_FETCHES = 5;

/** Same link written differently: no fragment, no trailing slash, host in lower case. */
export function linkKey(url: string): string {
  try { const u = new URL(url); u.hash = ""; return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`; }
  catch { return url.trim(); }
}

const label = (doc: AnalysisDocument, sectionId: string) => {
  const s = doc.sections.find(x => x.id === sectionId);
  return s ? sectionLabel(s) : null;
};

/** Renders blocks in order until READ_LIMIT; says where to continue instead of cutting silently. */
function readBlocks(doc: AnalysisDocument, ids: string[], fromBlock?: string, limit = READ_LIMIT) {
  const visible = ids.filter(id => doc.blocks.find(b => b.id === id)?.kind !== "furniture");
  const start = fromBlock ? visible.indexOf(fromBlock) : 0;
  if (start < 0) return { error: `Block "${fromBlock}" is not in this part of the document.` };
  const taken: string[] = [];
  let size = 0;
  for (const id of visible.slice(start)) {
    const b = doc.blocks.find(x => x.id === id)!;
    if (taken.length && size + (b.end - b.start) > limit) break;
    taken.push(id); size += b.end - b.start;
  }
  const next = visible[start + taken.length];
  return { text: wrapUntrusted(doc, renderBlocks(doc, taken)),
    ...(next ? { truncated: true, nextBlock: next, note: `This part continues. Call again with fromBlock "${next}" to read the rest.` } : {}) };
}

function inSection(doc: AnalysisDocument, s: Section) {
  return doc.blocks.filter(b => b.start >= s.start && b.end <= s.end).map(b => b.id);
}

/** fetchNote: what a specialist wants its agent told after a successful fetch (e.g. which verdicts did not see it). */
export function createDocumentTools(ctx: SessionContext, options: {
  fetchNote?: () => string | null;
  /** Characters one read may return (a specialist that does not need whole sections reads less per call). */
  readLimit?: number;
} = {}) {
  const documentsList = createTool({
    id: "documents_list",
    description: "The documents in this conversation: uploads, what-if copies and pages fetched from their links, with their type, size and reading warnings.",
    inputSchema: z.object({}),
    execute: async () => ({ documents: ctx.documents.map(d => ({ id: d.id, name: d.name, order: d.order,
      type: d.profile?.documentType ?? null, pages: d.pageBreaks.length || null, tokens: d.tokenEstimate,
      reading: d.readingMode === "windowed" ? "long: read by passages" : "read in full",
      ...(d.derivedFrom ? { whatIfOf: `${d.derivedFrom.docId} (section ${d.derivedFrom.sectionRef} replaced)` } : {}),
      ...(d.fetched ? { fetchedFrom: d.fetched.url, fetchedAt: d.fetched.fetchedAt } : {}),
      ...(d.sourceUrl ? { openAt: d.sourceUrl } : {}),
      ...(d.trackedChanges?.length ? { trackedChanges: `${d.trackedChanges.length} tracked change(s)/comment(s) by the other side: list_tracked_changes` } : {}),
      links: (d.links ?? []).length, warnings: d.warnings })) }),
  });

  const documentOutline = createTool({
    id: "document_outline",
    description: "The section outline of a document (numbering, headings, pages), the links it contains and any reading warnings.",
    inputSchema: z.object({ docId: z.string() }),
    execute: async ({ docId }) => {
      const doc = documentOf(ctx, docId);
      return { name: doc.name, tokens: doc.tokenEstimate, warnings: doc.warnings,
        reading: doc.readingMode === "windowed" ? `long document: the assessor reads located passages (${doc.windows.length} excerpts searched)` : "read in full",
        links: (doc.links ?? []).map(l => `${l.url} (p${l.pages.join(",")}${l.source === "annotation" ? ", hidden link" : ""}): ${l.anchorText.slice(0, 100)}`),
        outline: outline(doc).map(o => `${"  ".repeat(Math.max(0, o.level - 1))}${o.ref ?? "·"} ${o.heading.slice(0, 90)}${o.pages ? ` (p${o.pages})` : ""}`) };
    },
  });

  const readSection = createTool({
    id: "read_section",
    description: "Read one section of a document in full, e.g. '7', '2.1.1', 'Schedule 2'. Blocks carry [b..] ids. A long section " +
      "comes in parts: the answer then gives nextBlock to continue from.",
    inputSchema: z.object({ docId: z.string(), section: z.string(),
      fromBlock: z.string().optional().describe("Continue a long section from this block id (the nextBlock of the previous answer)") }),
    execute: async ({ docId, section, fromBlock }) => {
      const doc = documentOf(ctx, docId);
      const found = findSection(doc, section);
      if (!found) return { error: `Section "${section}" not found. Use document_outline to see the numbering.` };
      return { section: sectionLabel(found), ...readBlocks(doc, inSection(doc, found), fromBlock, options.readLimit) };
    },
  });

  const readPage = createTool({
    id: "read_page",
    description: "Read whole pages of a document by page number (up to 5 pages at a time).",
    inputSchema: z.object({ docId: z.string(), page: z.number().int().min(1), toPage: z.number().int().min(1).optional(),
      fromBlock: z.string().optional().describe("Continue from this block id (the nextBlock of the previous answer)") }),
    execute: async ({ docId, page, toPage, fromBlock }) => {
      const doc = documentOf(ctx, docId);
      const last = Math.min(toPage ?? page, page + 4);
      const pages = doc.pageBreaks.length;
      if (!pages || doc.blocks.every(b => b.page === null)) return { error: "This document has no page numbers. Use document_outline and read_section." };
      if (page > pages) return { error: `The document has ${pages} pages.` };
      const ids = doc.blocks.filter(b => b.page !== null && b.page >= page && b.page <= last).map(b => b.id);
      return { pages: last > page ? `${page}-${last}` : String(page), ...readBlocks(doc, ids, fromBlock),
        ...(toPage && toPage > last ? { note: `Only up to page ${last} was read; ask for the next pages separately.` } : {}) };
    },
  });

  const searchDocument = createTool({
    id: "search_document",
    description: "Find the blocks of a document that best match some words (e.g. 'termination notice', 'limitation of liability'). " +
      "Put an exact phrase in double quotes to require it. Ranked by how many of the words a block contains.",
    inputSchema: z.object({ docId: z.string(), query: z.string(), limit: z.number().int().min(1).max(20).optional() }),
    execute: async ({ docId, query, limit }) => {
      const doc = documentOf(ctx, docId);
      const phrases = [...query.matchAll(/"([^"]{2,})"/g)].map(m => m[1]!.toLowerCase().replace(/\s+/g, " "));
      const terms = [...new Set(query.replace(/"[^"]*"/g, " ").toLowerCase().split(/[^a-z0-9À-￿-]+/).filter(t => t.length >= 3))];
      const hits = doc.blocks.filter(b => b.kind !== "furniture").map(b => {
        const text = doc.text.slice(b.start, b.end).toLowerCase().replace(/\s+/g, " ");
        if (!phrases.every(p => text.includes(p))) return { b, score: 0 };
        return { b, score: phrases.length * 3 + terms.filter(t => text.includes(t)).length };
      }).filter(h => h.score > 0).sort((x, y) => y.score - x.score).slice(0, limit ?? 8);
      return { results: hits.map(({ b }) => ({ blockId: b.id, page: b.page, section: label(doc, b.sectionId),
        text: doc.text.slice(b.start, b.end).slice(0, 600) })) };
    },
  });

  const findPhrases = createTool({
    id: "find_phrases",
    description: "List every place a document uses certain words or phrases (e.g. 'notwithstanding', 'sole discretion'). " +
      "Exact phrases, any letter case, line breaks ignored. Use it to make complete lists; use search_document to find the best match.",
    inputSchema: z.object({ docId: z.string(), phrases: z.array(z.string().min(2).max(120)).min(1).max(10) }),
    execute: async ({ docId, phrases }) => {
      const doc = documentOf(ctx, docId);
      const wanted = phrases.map(p => p.toLowerCase().replace(/\s+/g, " ").trim());
      const found: { phrase: string; blockId: string; page: number | null; section: string | null; text: string }[] = [];
      let total = 0;
      for (const b of doc.blocks) {
        if (b.kind === "furniture") continue;
        const text = doc.text.slice(b.start, b.end).replace(/\s+/g, " ");
        const lower = text.toLowerCase();
        for (const [i, p] of wanted.entries()) {
          for (let at = lower.indexOf(p); at >= 0; at = lower.indexOf(p, at + p.length)) {
            total++;
            if (found.length < 60) found.push({ phrase: phrases[i]!, blockId: b.id, page: b.page, section: label(doc, b.sectionId),
              text: `${at > 120 ? "…" : ""}${text.slice(Math.max(0, at - 120), at + p.length + 120)}${at + p.length + 120 < text.length ? "…" : ""}` });
          }
        }
      }
      const counts = Object.fromEntries(phrases.map((p, i) => [p, found.filter(f => f.phrase === p).length]));
      return { total, counts, places: found, ...(total > found.length ? { note: `${total} places in all; the first ${found.length} are listed.` } : {}) };
    },
  });

  const readDefinitions = createTool({
    id: "read_definitions",
    description: "The terms a document defines and what they mean. Give terms to look up only those, or none for all.",
    inputSchema: z.object({ docId: z.string(), terms: z.array(z.string()).optional() }),
    execute: async ({ docId, terms }) => {
      const doc = documentOf(ctx, docId);
      const wanted = (terms ?? []).map(t => t.toLowerCase());
      const defs = doc.definitions.filter(d => !wanted.length || wanted.some(w => d.term.toLowerCase().includes(w)));
      if (!doc.definitions.length) return { definitions: [], note: "No defined terms were recognised. Search for the word with search_document." };
      // A reader that re-sends its context every step gets the list of terms first and the meanings of the ones it asks for.
      if (options.readLimit && !wanted.length) return { terms: defs.slice(0, 120).map(d => d.term),
        note: "Call again with the terms you need to read their definitions." };
      return { definitions: defs.slice(0, 80).map(d => ({ term: d.term, section: label(doc, d.sectionId), text: d.text.slice(0, 1_500) })),
        ...(wanted.length && !defs.length ? { note: "None of these terms is defined in a way the reader recognised. Try search_document." } : {}),
        ...(defs.length > 80 ? { more: defs.length - 80 } : {}) };
    },
  });

  const followReferences = createTool({
    id: "follow_references",
    description: "The cross-references of one section: the clauses, schedules or other documents it points to, and the clauses that point to it.",
    inputSchema: z.object({ docId: z.string(), section: z.string() }),
    execute: async ({ docId, section }) => {
      const doc = documentOf(ctx, docId);
      const found = findSection(doc, section);
      if (!found) return { error: `Section "${section}" not found. Use document_outline to see the numbering.` };
      const inside = new Set(doc.sections.filter(s => s.start >= found.start && s.end <= found.end).map(s => s.id));
      const target = (id: string | null) => id ? { section: label(doc, id), firstBlock: doc.sections.find(s => s.id === id)?.blockIds[0] ?? null } : null;
      return {
        pointsTo: doc.references.filter(r => inside.has(r.fromSectionId)).map(r => ({ mention: r.mention,
          ...(r.external ? { outsideThisDocument: true } : target(r.targetSectionId) ?? { unresolved: true }) })),
        pointedFrom: doc.references.filter(r => r.targetSectionId && inside.has(r.targetSectionId) && !inside.has(r.fromSectionId))
          .map(r => ({ mention: r.mention, from: label(doc, r.fromSectionId) })),
      };
    },
  });

  const fetchReference = createTool({
    id: "fetch_reference",
    description: "Fetch a page or file that a document links to (e.g. terms, a policy or a schedule it incorporates) so it can be read. " +
      "Only links listed by document_outline can be fetched. The text is saved as a dated snapshot and read as a reference document.",
    inputSchema: z.object({ url: z.string() }),
    execute: async ({ url }) => {
      const uploads = ctx.documents.filter(d => !d.fetched);
      const source = uploads.find(d => (d.links ?? []).some(l => linkKey(l.url) === linkKey(url)));
      if (!source) return { error: "Only links that appear in the uploaded documents can be fetched. See the links in document_outline." };
      const linked = ctx.links.list;
      const previous = linked.find(l => linkKey(l.url) === linkKey(url));
      if (previous) return previous.status === "fetched" ? { docId: previous.docId, note: "Already fetched." }
        : { error: `Already tried: ${previous.reason}` };
      if (linked.length >= MAX_FETCHES) return { error: `At most ${MAX_FETCHES} links can be fetched.` };
      const host = hostOf(url);
      const stepId = `link-${linkKey(url)}`;
      ctx.onTrace?.(makeTraceStep(stepId, `Fetching linked page (${host})`, "running", { stage: "lead" }));
      const result = await ctx.fetcher(url);
      const now = new Date().toISOString();
      // `"reason" in` rather than `!result.ok`: the main (non-strict) tsconfig does not narrow on the boolean.
      if ("reason" in result) {
        linked.push({ url, linkedFrom: source.id, status: "failed", docId: null, reason: result.reason, fetchedAt: now, sha256: null });
        await ctx.links.save();
        ctx.onTrace?.(makeTraceStep(stepId, `Could not open linked page (${host})`, "warn", {
          stage: "lead", detail: result.reason,
        }));
        return { fetched: false, reason: result.reason,
          effect: "Anything that depends on this page cannot be confirmed (needs review). Tell the user they can upload it." };
      }
      const finalHost = new URL(result.finalUrl).host;
      const doc = buildDocument({ id: `link-${result.sha256.slice(0, 10)}`, sessionId: ctx.sessionId,
        name: `Linked: ${finalHost}${new URL(result.finalUrl).pathname}`.slice(0, 120), order: 1000 + linked.length, text: result.text,
        ...(result.pageBreaks ? { pageBreaks: result.pageBreaks } : {}), ...(result.links ? { links: result.links } : {}),
        fetched: { url, finalUrl: result.finalUrl, fetchedAt: result.fetchedAt, sha256: result.sha256, contentType: result.contentType, linkedFrom: source.id } });
      await ctx.store.saveDocument(doc);
      if (!ctx.documents.some(d => d.id === doc.id)) ctx.documents.push(doc);
      linked.push({ url, linkedFrom: source.id, status: "fetched", docId: doc.id, reason: null, fetchedAt: result.fetchedAt, sha256: result.sha256 });
      await ctx.links.save();
      ctx.onTrace?.(makeTraceStep(stepId, `Fetched linked page (${finalHost})`, doc.warnings.length ? "warn" : "done", {
        stage: "lead",
        detail: doc.warnings.length ? doc.warnings[0] : "Added as reference document for review",
      }));
      return { fetched: true, docId: doc.id, name: doc.name, tokens: doc.tokenEstimate, warnings: doc.warnings,
        outline: outline(doc).slice(0, 25).map(o => `${o.ref ?? "·"} ${o.heading.slice(0, 80)}`),
        ...(options.fetchNote?.() ? { note: options.fetchNote() } : {}) };
    },
  });

  return { documents_list: documentsList, document_outline: documentOutline, read_section: readSection, read_page: readPage,
    search_document: searchDocument, find_phrases: findPhrases, read_definitions: readDefinitions,
    follow_references: followReferences, fetch_reference: fetchReference };
}

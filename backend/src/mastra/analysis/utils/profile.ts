import { z } from "zod";
import type { SessionContext } from "../context.js";
import { cardsFor } from "../context.js";
import { vocabularyOf } from "../catalog.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import type { AnalysisDocument, DocumentProfile } from "../schemas/document.js";
import { DocumentProfileSchema } from "../schemas/document.js";
import type { ModelQuote } from "../schemas/common.js";
import { callForJson } from "./assess.js";
import type { ModelCall } from "./assess.js";
import { checkQuote } from "./quote.js";
import { outline, renderBlocks, wrapUntrusted } from "./render.js";

/** Characters of opening text the profiler reads: enough for title, parties, recitals and definitions. */
const PROFILE_CHARACTERS = 40_000;
const profileSchema = z.toJSONSchema(DocumentProfileSchema) as Record<string, unknown>;
const PROFILE_FAILED = "The document could not be profiled";

/** Keeps only what the document really says: a signal, activity or reference whose quote is not in it is dropped. */
export function checkProfile(doc: AnalysisDocument, profile: DocumentProfile): DocumentProfile {
  const real = (q: ModelQuote | null) => !!q && checkQuote(doc, q).status !== "missing";
  return { ...profile,
    parties: profile.parties.map(p => ({ ...p, quote: real(p.quote) ? p.quote : null })),
    regimeSignals: profile.regimeSignals.filter(s => real(s.quote)),
    activities: profile.activities.filter(a => real(a.quote)),
    externalReferences: profile.externalReferences.filter(r => real(r.quote)) };
}

/**
 * One cheap call per uploaded document: what it is, who the parties are, which laws it signals. The lead agent uses
 * it to pick laws ("is this compliant?") and the scope safety net uses documentType. The vocabulary offered comes from
 * the KB's own tags, so a new law brings its own document types and roles.
 */
export async function profileDocument(call: ModelCall, doc: AnalysisDocument, offer: { regimes: { id: string; name: string }[];
  documentTypes: string[]; roles: string[] }): Promise<{ profile: DocumentProfile; usage: { inputTokens: number; outputTokens: number } }> {
  const ids: string[] = [];
  let size = 0;
  for (const b of doc.blocks) {
    if (b.kind === "furniture") continue;
    if (size + (b.end - b.start) > PROFILE_CHARACTERS) break;
    ids.push(b.id); size += b.end - b.start;
  }
  const prompt = [
    `# Offered vocabulary\nRegimes: ${offer.regimes.map(r => `${r.id} (${r.name})`).join("; ") || "(none)"}`,
    `Document types: ${offer.documentTypes.join("; ") || "(none offered: name the type yourself)"}`,
    `Roles: ${offer.roles.join("; ") || "(none offered)"}`,
    `# Outline of the whole document\n${outline(doc).filter(o => o.level <= 2).map(o => `${o.ref ?? "·"} ${o.heading.slice(0, 80)}`).join("\n")}`,
    `# Opening text${ids.length < doc.blocks.filter(b => b.kind !== "furniture").length ? " (the document continues)" : ""}\n` +
      wrapUntrusted(doc, renderBlocks(doc, ids)),
  ].join("\n\n");
  const { output, usage } = await callForJson<DocumentProfile>(call, { system: PROFILER_PROMPT, prompt, schema: profileSchema }, DocumentProfileSchema);
  return { profile: checkProfile(doc, output), usage };
}

/**
 * Profiles the session's uploaded documents that have no profile yet (fetched pages and what-if copies are not
 * profiled: a copy keeps its original's profile). A failed profile is a warning, never a stop.
 */
export async function ensureProfiles(ctx: SessionContext, call: ModelCall): Promise<{ calls: number; inputTokens: number; outputTokens: number }> {
  const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  // A document that failed once is not retried on every message (that would charge for the same failure each turn).
  const todo = ctx.documents.filter(d => !d.profile && !d.fetched && !d.derivedFrom && d.text.trim() &&
    !d.warnings.some(w => w.startsWith(PROFILE_FAILED)));
  if (!todo.length) return usage;
  const regimes = await ctx.catalog.listRegimes(ctx.actorId);
  const cards = (await Promise.all(regimes.map(r => cardsFor(ctx, r.id)))).flat();
  const vocabulary = vocabularyOf(cards);
  for (const doc of todo) {
    usage.calls++;
    try {
      const { profile, usage: u } = await profileDocument(call, doc, { regimes: regimes.map(r => ({ id: r.id, name: r.name })),
        documentTypes: vocabulary.documentTypes, roles: vocabulary.addressees });
      usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens;
      doc.profile = profile;
    } catch (error) {
      doc.warnings = [...doc.warnings, `${PROFILE_FAILED} (${String(error).slice(0, 120)}); its type is unknown.`];
    }
    await ctx.store.saveDocument(doc);
  }
  return usage;
}

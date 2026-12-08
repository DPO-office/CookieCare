import { z } from "zod";

export const IdSchema = z.string().trim().min(1);
export const TextSchema = z.string().refine(text => text.trim().length > 0, "Text must not be blank");

/** A verbatim span of an uploaded document. Offsets are character positions in AnalysisDocument.text. */
export const QuoteSchema = z.strictObject({
  docId: IdSchema,
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  text: TextSchema,
}).refine(q => q.end > q.start, "Quote range must be non-empty");

/** What a model returns: it names the block and copies the words; code finds the offsets. */
export const ModelQuoteSchema = z.strictObject({
  blockId: IdSchema.describe("The [b..] id of the block the words come from"),
  text: TextSchema.describe("Words copied exactly from that block"),
});

export const VerdictSchema = z.enum(["met", "partial", "not_met", "not_applicable", "needs_review"]);

export type Quote = z.infer<typeof QuoteSchema>;
export type ModelQuote = z.infer<typeof ModelQuoteSchema>;
export type Verdict = z.infer<typeof VerdictSchema>;

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

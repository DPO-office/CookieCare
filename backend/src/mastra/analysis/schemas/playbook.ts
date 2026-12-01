import { z } from "zod";
import { ModelQuoteSchema, TextSchema } from "./common.js";

/**
 * What the playbook reader returns for one position in a company playbook. Every position must quote the playbook,
 * so a rule the company never wrote cannot enter the check.
 */
export const PlaybookPositionSchema = z.strictObject({
  topic: TextSchema.describe("Short name of the issue, e.g. 'Liability cap', 'Termination notice'"),
  preferred: TextSchema.describe("The company's preferred position, in the playbook's words"),
  fallback: z.string().nullable().describe("An acceptable fallback position, or null if the playbook gives none"),
  unacceptable: z.string().nullable().describe("What the company never accepts, or null if not stated"),
  quotes: z.array(ModelQuoteSchema).min(1).describe("The playbook text this position comes from"),
  checklist: z.array(z.string()).default([]).describe("Concrete things a clause must contain to meet the preferred position"),
  relatedLaw: z.array(z.string()).default([]).describe("Law citations the playbook ties this position to, as written"),
});

export const PlaybookExtractionSchema = z.strictObject({
  title: z.string().nullable(),
  appliesTo: z.array(z.string()).default([]).describe("Document types the playbook is for, as the playbook names them"),
  positions: z.array(PlaybookPositionSchema),
});

export type PlaybookPosition = z.infer<typeof PlaybookPositionSchema>;
export type PlaybookExtraction = z.infer<typeof PlaybookExtractionSchema>;

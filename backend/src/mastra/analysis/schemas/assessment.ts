import { z } from "zod";
import { ModelQuoteSchema, VerdictSchema } from "./common.js";

export const PositionSchema = z.enum(["preferred", "fallback", "unacceptable", "not_covered"]);
export type Position = z.infer<typeof PositionSchema>;

/** What the Assessor returns for one group of checklist items. Code checks every quote afterwards. */
export const AssessorOutputSchema = z.object({
  elements: z.array(z.object({
    elementId: z.string().describe("The id of the checklist item, exactly as given"),
    status: VerdictSchema.describe("met = the document clearly does it; partial = some of it, or with a weakening condition; " +
      "not_met = nothing in the document does it; not_applicable = the item does not apply to this document; " +
      "needs_review = you cannot decide from the text"),
    quotes: z.array(ModelQuoteSchema).describe("Exact words from the document that support the status. Empty only for not_met"),
    reasoning: z.string().describe("Two or three sentences: what the requirement asks, what the document says, why this status"),
    position: PositionSchema.nullable().optional()
      .describe("Playbook items only: which company position the document matches. Leave out for other items"),
    conflict: z.string().nullable().optional()
      .describe("Only when the document contradicts a fact the user stated: what the document says instead"),
  })),
});
export type AssessorOutput = z.infer<typeof AssessorOutputSchema>;

/** What the Verifier returns: its own status per item, after looking for evidence the Assessor missed. */
export const VerifierOutputSchema = z.object({
  elements: z.array(z.object({
    elementId: z.string(),
    agree: z.boolean().describe("True when your own status is the same as the Assessor's"),
    status: VerdictSchema.describe("Your own status for the item"),
    quotes: z.array(ModelQuoteSchema).describe("Exact words supporting your status, especially anything the Assessor missed"),
    note: z.string().describe("One or two sentences: why you agree, or what the Assessor got wrong"),
  })),
});
export type VerifierOutput = z.infer<typeof VerifierOutputSchema>;

/** What the Locator returns for one window of a long document: where each item is dealt with. It never judges. */
export const LocatorOutputSchema = z.object({
  items: z.array(z.object({
    itemId: z.string().describe("The id of the checklist item, exactly as given"),
    blockIds: z.array(z.string()).describe("The [b..] ids of blocks in this excerpt that deal with the item (grant it, limit it, " +
      "exclude it, define a term it depends on). Empty when nothing here deals with it"),
  })),
});
export type LocatorOutput = z.infer<typeof LocatorOutputSchema>;

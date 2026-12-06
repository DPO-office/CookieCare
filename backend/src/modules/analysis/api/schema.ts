import { z } from "zod";
import { mastraAnalysisEnabled } from "../../../mastra/analysis/app/services.js";

export const AnalysisSettingsSchema = z.strictObject({
  ourSide: z.string().trim().max(120).nullable().optional(),
  ourRole: z.string().trim().max(80).nullable().optional(),
  country: z.string().trim().max(80).nullable().optional(),
  strictness: z.enum(["lenient", "standard", "strict"]).nullable().optional(),
  playbookDocId: z.string().trim().min(1).max(200).nullable().optional(),
});

export const AnalysisRequestSchema = z
  .object({
    instruction: z.string().min(1),
    // Continued sessions recover documents from state; Mastra sessions can also answer pure law questions or pasted text without an upload.
    documentIds: z.array(z.string().min(1)).optional(),
    /** Path A - library category or prompt id when user picks from prompt library. */
    promptLibraryId: z.string().optional(),
    organizationId: z.string().nullable().optional(),
    sessionId: z.string().min(1).optional(),
    documentRoles: z.record(z.string(), z.enum(["target", "reference"])).optional(),
    settings: AnalysisSettingsSchema.optional(),
    answerStyle: z.enum(["narrative", "tabular"]).optional(),
    /** A skill the user picked in Analyze (personal or default); run by the skill runner. */
    skillId: z.string().min(1).max(100).optional(),
    /** Compute / verification budget - orthogonal to report depth. */
    thinkingMode: z.enum(["lite", "deep"]).optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.sessionId && !value.documentIds?.length && !mastraAnalysisEnabled()) {
      ctx.addIssue({
        code: "custom",
        path: ["documentIds"],
        message: "At least one document is required for a new analysis session",
      });
    }
  });

export const ResumeAskRequestSchema = z.object({
  sessionId: z.string().min(1),
  answers: z.record(z.string(), z.string()),
});

export type AnalysisRequest = z.infer<typeof AnalysisRequestSchema>;

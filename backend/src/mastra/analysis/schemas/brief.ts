import { z } from "zod";
import { IdSchema } from "./common.js";

/**
 * The typed form the supervisor fills for one compliance check. Each part is delivered by code only to the step
 * that uses it: scope → scoping, standard/focus/verbatim → assessors, output → writer.
 */
export const RegimeRequestSchema = z.strictObject({
  id: IdSchema.describe("Regime id from list_regimes (a KB law or a playbook)"),
  memberState: z.string().optional().describe("Country whose national rules the user asked for, if any"),
});

export const BriefDocumentSchema = z.strictObject({
  docId: IdSchema,
  role: z.enum(["subject", "reference", "playbook"]).default("subject")
    .describe("subject = checked; reference = read for evidence only (e.g. a master agreement the checked document points to); playbook = rule source"),
  sectionRefs: z.array(z.string()).default([]).describe("Only these sections are checked, e.g. ['9', 'Annex 2']. Empty = whole document"),
});

/**
 * A requirement that does not come from the knowledge base. Its source is always shown with every result:
 *  - user: a rule the user states ("breach notice within 48 hours");
 *  - document / skill: the wording of a section of an uploaded document (a template, a master agreement, a team's
 *    review steps). Code reads that text from the document; nobody retells it;
 *  - unverified_law: a law that is not in the knowledge base, written from general knowledge and labelled unverified.
 */
export const CriterionSchema = z.strictObject({
  title: z.string().min(1).max(120).describe("Short name of the requirement"),
  source: z.enum(["user", "document", "skill", "skill_rule", "unverified_law"])
    .describe("skill_rule: a rule written in the skill being followed, copied word for word into text (code checks it is there)"),
  text: z.string().optional().describe("The requirement in words, for 'user', 'skill_rule' (exact words from the skill) and 'unverified_law'. Not used for 'document' and " +
    "'skill': their text is read from the document"),
  docId: z.string().optional().describe("For 'document' and 'skill': the document the requirement is written in"),
  sectionRef: z.string().optional().describe("For 'document' and 'skill': the section that states it, e.g. '7.2' or 'Step 3'"),
  law: z.string().optional().describe("For 'unverified_law': the law and provision as the user named them"),
  checklist: z.array(z.string()).default([]).describe("Optional: the concrete things a document must contain to meet it"),
});
export type Criterion = z.infer<typeof CriterionSchema>;

export const BriefSchema = z.strictObject({
  task: z.literal("compliance").default("compliance"),
  documents: z.array(BriefDocumentSchema).min(1),
  regimes: z.array(RegimeRequestSchema).default([]),
  regimeSource: z.enum(["user", "document_signals", "recipe"]).default("user")
    .describe("Where the regimes came from: named by the user, detected from the document, or a review recipe"),
  playbookDocId: z.string().optional().describe("A playbook document used as an extra (or the only) rule source"),
  criteria: z.array(CriterionSchema).default([])
    .describe("Requirements that are not in the knowledge base: the user's own rules, another document's clauses, a skill's steps, " +
      "or a law the knowledge base does not have (labelled unverified)"),
  facts: z.strictObject({
    ourSide: z.string().optional().describe("Which party the user represents, as named in the document"),
    ourRole: z.string().optional().describe("Our legal role in the user's words, e.g. supplier, licensee, employer"),
    statements: z.array(z.string()).default([]).describe("Facts the user stated that the document may not show"),
  }).default({ statements: [] }),
  scope: z.strictObject({
    mode: z.enum(["auto", "explicit"]).default("auto")
      .describe("explicit = only the provisions in include; auto = the system decides and include adds to it"),
    include: z.array(z.string()).default([]).describe("Citations or topics the user asked for, e.g. 'Section 8', 'termination'"),
    exclude: z.array(z.string()).default([]),
    focus: z.array(z.string()).default([]).describe("Checked more deeply; never excludes anything else"),
  }).default({ mode: "auto", include: [], exclude: [], focus: [] }),
  standard: z.strictObject({
    strictness: z.enum(["lenient", "standard", "strict"]).default("standard"),
  }).default({ strictness: "standard" }),
  output: z.strictObject({
    mode: z.enum(["verdict", "gaps", "full", "fix"]).default("full")
      .describe("verdict = short answer; gaps = only problems; full = full report; fix = report plus suggested clause text"),
    audience: z.enum(["lawyer", "business", "layperson"]).default("lawyer"),
    language: z.string().default("en"),
    format: z.string().optional().describe("Free-text presentation wishes, e.g. 'one table', 'executive summary first'"),
  }).default({ mode: "full", audience: "lawyer", language: "en" }),
  hypothetical: z.strictObject({
    docId: IdSchema,
    sectionRef: z.string().optional().describe("One section to replace (use edits to change several sections together)"),
    replacementText: z.string().min(1).optional().describe("New wording for sectionRef"),
    edits: z.array(z.strictObject({
      sectionRef: z.string(),
      replacementText: z.string().min(1),
    })).min(1).max(10).optional().describe("Several section replacements applied together"),
  }).optional().describe("What-if: check the document as if one or more sections read differently"),
  confirmScope: z.boolean().default(true).describe("Pause after scoping so the user can confirm. False when the user named the provisions or asked not to be asked"),
  assumptions: z.array(z.string()).default([]),
  verbatim: z.string().describe("The user's own words, unchanged"),
});

export type Brief = z.infer<typeof BriefSchema>;
export type BriefInput = z.input<typeof BriefSchema>;

/** Extracts the list of section edits from a brief's hypothetical block (supports single or multi-edit form). */
export function hypotheticalEdits(h: NonNullable<Brief["hypothetical"]>): { sectionRef: string; replacementText: string }[] {
  if (h.edits?.length) return h.edits;
  if (h.sectionRef && h.replacementText) return [{ sectionRef: h.sectionRef, replacementText: h.replacementText }];
  throw new Error("A hypothetical check needs either sectionRef and replacementText, or edits.");
}

/**
 * What the lead agent fills to start a compliance check (the run_compliance_check tool's input). Not part of it:
 * the user's words (code attaches the real message, so nothing is lost in retelling), the task (the tool is the task)
 * and the presentation (the writer's concern).
 */
export const ComplianceCheckInputSchema = BriefSchema.omit({ task: true, verbatim: true, output: true }).extend({
  standard: BriefSchema.shape.standard.removeDefault().optional(),
});
export type ComplianceCheckInput = z.input<typeof ComplianceCheckInputSchema>;

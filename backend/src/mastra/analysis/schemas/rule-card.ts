import { z } from "zod";

/**
 * When a rule applies, in facts the document can answer. Fact keys come from the KB, not from code, so a new law
 * brings its own questions.
 */
export type TriggerExpression =
  | { fact: string; question?: string }
  | { all: TriggerExpression[] }
  | { any: TriggerExpression[] }
  | { not: TriggerExpression };

export const TriggerExpressionSchema: z.ZodType<TriggerExpression> = z.lazy(() => z.union([
  z.strictObject({ fact: z.string().min(1), question: z.string().optional() }),
  z.strictObject({ all: z.array(TriggerExpressionSchema).min(1) }),
  z.strictObject({ any: z.array(TriggerExpressionSchema).min(1) }),
  z.strictObject({ not: TriggerExpressionSchema }),
]));

export interface ChecklistItem {
  id: string;
  description: string;
  kind: "mandatory" | "conditional" | "alternative" | "optional";
  proofGuidance: string | null;
  traps: string[];
}

export interface RuleRelation {
  kind: "any_of" | "fallback" | "requires" | "exception" | "reference";
  targetRuleId: string;
}

/**
 * Where a rule comes from. law = locked KB text; playbook = the company's playbook (quotes checked); custom = a
 * requirement from the request (the user's words, another document's clause, a skill step); unverified_law = a law
 * the KB does not have, from general knowledge. Every result carries it, so the report can label it.
 */
/** issue = a risk the issue spotter found outside the standard (utils/issues), quoted from the document. */
export type RuleSource = "law" | "playbook" | "custom" | "unverified_law" | "issue";

/** One checkable rule, from the law (approved KB records), a playbook, or the request itself. */
export interface RuleCard {
  id: string;
  regimeId: string;
  regimeName: string;
  source: RuleSource;
  citation: { label: string; path: string[] };
  title: string;
  /** Exact text of the rule. For a law, the provision text from the locked KB. */
  text: string;
  /** Text of the enclosing provision, so a point is read with its lead-in. */
  parentText: string | null;
  definitions: { term: string; text: string }[];
  /** Locked law text the rule must be read with: carve-outs aimed at it and provisions it points to. */
  linked: { reason: "exception" | "reference" | "penalty"; citation: string; text: string }[];
  tags: {
    /** Who the rule binds, in the law's words (controller, processor, business, supervisory authority…). Empty = not tagged. */
    addressees: string[];
    /** Which kinds of document must show it. Empty = not tagged. */
    documentTypes: string[];
    triggers: TriggerExpression | null;
    /** False = cannot be checked in a document (internal records, regulator powers). Null = not tagged. */
    checkable: boolean | null;
  };
  relations: RuleRelation[];
  checklist: ChecklistItem[];
  traps: string[];
  /** Playbook positions; law cards leave this null. */
  positions: { preferred: string; fallback: string | null; unacceptable: string | null } | null;
  provenance: {
    publicationId: string | null;
    record: { kind: "provision" | "requirement"; id: string; revision: number } | null;
    playbookQuote: { docId: string; start: number; end: number } | null;
  };
  /** approved = reviewed KB requirement with checklist; provision = locked law text only, no reviewed checklist. */
  reviewStatus: "approved" | "provision" | "playbook" | "request";
}

export interface RegimeInfo {
  id: string;
  name: string;
  shortName: string;
  jurisdiction: string | null;
  publicationId: string | null;
  ruleCount: number;
  /** Rules with all three tags, so code can scope them without the model. */
  taggedRuleCount: number;
  checklistRuleCount: number;
}

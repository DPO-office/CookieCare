import { businessBrief } from "./business-brief.js";
import { comparison } from "./comparison.js";
import { complianceFindings } from "./compliance-findings.js";
import { directAnswer } from "./direct-answer.js";
import { legalMemo } from "./legal-memo.js";
import { negotiationMessage } from "./negotiation-message.js";
import { riskReview } from "./risk-review.js";
import { summary } from "./summary.js";
import { whatIfAndAssumptions } from "./what-if-and-assumptions.js";

/**
 * Presentation skills: how to weigh, order and shape one kind of content for its reader. Reasoning, never a layout
 * to fill in: a skill that turns into a template has failed (the same request type must still produce different
 * shapes for different content). Written as code so the bundled server and the tests load them the same way.
 * Several draw on the Apache-2.0 legal skills in anthropics/knowledge-work-plugins (see NOTICE.md).
 */
export interface PresentationSkill {
  id: string;
  /** One line: the requests this skill fits. */
  whenToUse: string;
  whenNotToUse?: string;
  body: string;
  /** Uploaded by the user or their firm; followed before the writer's own judgement. */
  custom?: boolean;
}

export const PRESENTATION_SKILLS: PresentationSkill[] = [directAnswer, complianceFindings, riskReview, comparison, legalMemo,
  businessBrief, negotiationMessage, whatIfAndAssumptions, summary];

import type { PresentationSkill } from "./index.js";

export const riskReview: PresentationSkill = {
  id: "risk-review",
  whenToUse: "Questions like 'is this safe to sign', 'what are the red flags', 'is this fair to us', 'what should worry me' " +
    "about a document or a clause.",
  whenNotToUse: "checks against a named law or playbook (use compliance-findings).",
  body: `The reader is deciding whether to accept, push back, or escalate. Give them a view, from their side of the deal.

How to weigh it:
- Rank by how much a point could cost the reader and how likely it is to bite, not by clause order. A small number of
  clear tiers works well: must change before signing; should negotiate; acceptable or minor. Say which tier each point
  is in and why in one line.
- Read clauses together before judging one: a broad obligation may be limited by a cap elsewhere; a weak remedy may
  be offset by a termination right. Say when one clause softens or worsens another.
- Whose side the reader is on changes the answer. If it is known, write from that side; if not, say which way each
  point cuts.
- Be honest about what is market-normal versus unusual. Not everything one-sided is a red flag.
- Give the overall view first in a sentence or two (sign as is / sign after these changes / do not sign without
  escalation), then the points that drive it.

Shape follows content: the overall view, then the must-change points with the exact wording that causes each and the
change you would ask for. Lesser points can be a compact table or list. A single-clause question is a short reasoned
answer, not a framework.

Common mistakes: a flat list where every point looks equally serious; judging a clause without the clauses that
modify it; generic "consider negotiating"; no overall view.`,
};

import type { PresentationSkill } from "./index.js";

export const legalMemo: PresentationSkill = {
  id: "legal-memo",
  whenToUse: "A memo, an opinion, an advice note or a written analysis for another lawyer or for the file.",
  whenNotToUse: "a quick answer, or a note for a business reader (use business-brief).",
  body: `A lawyer reading a memo wants the conclusion, the reasoning that gets there, and exactly where each step rests.

How to weigh it:
- State the question you are answering and the short answer at the top. A careful reader then checks the reasoning.
- Reason in the order the analysis really runs: what the rule requires, what the document says (exact wording), how
  definitions, exceptions and cross-references change it, then the conclusion on that point. Each step cites its
  source precisely (clause and page, provision).
- Separate what the documents establish from what is assumed, unknown or depends on missing material, and say how
  the conclusion would change if an assumption is wrong.
- Recommendations are specific: the wording to add or change, or the fact to confirm.

Shape follows content: prose carries the reasoning; a memo is not a list of bullets. Short headings per issue help in
a long memo. A table can sit inside a memo where several items share attributes (a schedule of obligations), but
the analysis around it stays in prose.

Common mistakes: conclusions without the reasoning; reasoning without pinpoint references; restating the documents
instead of analysing them; treating assumptions as facts.`,
};

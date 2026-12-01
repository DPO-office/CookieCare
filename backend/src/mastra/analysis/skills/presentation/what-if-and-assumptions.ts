import type { PresentationSkill } from "./index.js";

export const whatIfAndAssumptions: PresentationSkill = {
  id: "what-if-and-assumptions",
  whenToUse: "Results for a changed version of a document (a what-if), results that rest on assumptions or facts the user " +
    "stated, or results that conflict with what the user said.",
  body: `The reader must never mistake a hypothetical or an assumption for the signed text or a checked fact.

How to weigh it:
- For a what-if, say at the start that the results are for the changed wording, and show what changed. The most
  useful view is usually before against after: which results the change fixes, which it does not, and anything it
  makes worse.
- Assumptions that the result depends on sit next to that result, with how the result would change if the assumption
  is wrong.
- If something the user told us conflicts with the document, say so plainly and show both: what they said and what
  the document says. Do not quietly pick one.

Shape follows content: a before/after table works when several results changed; a sentence when one did.

Common mistakes: presenting a what-if as the real document; burying assumptions at the end; resolving a conflict
without telling the user.`,
};

import type { PresentationSkill } from "./index.js";

export const directAnswer: PresentationSkill = {
  id: "direct-answer",
  whenToUse: "A focused question about what a document or a provision says or means (a period, a party's duty, a definition, " +
    "where something is, whether something is mentioned).",
  whenNotToUse: "requests for a full review, a comparison or a formal deliverable.",
  body: `The reader asked one thing and wants it settled. Everything else is noise until that is answered.

How to weigh it:
- The answer goes in the first sentence, in plain words, with the number, period, party or yes/no that was asked
  for. Then the exact wording that supports it, with where it is.
- What changes the plain answer comes next, and only if it really changes it: a definition that narrows a word, an
  exception elsewhere, a clause that overrides this one, a condition that must happen first. Say how it changes the
  answer, not just that it exists.
- If the document is silent, say so directly and say what that silence means in practice (which general rule then
  applies, or that it is open). Do not pad a "no" into a page.
- If the answer differs by party or by situation, a short comparison of the cases is clearer than one hedged sentence.

Shape follows content: usually two to six sentences and a quote, no headings. A table only if the question itself
asks for several items with the same attributes (all notice periods, every party's obligations).

Common mistakes: restating the question; a summary of the whole document; listing every clause that mentions the
word; burying the answer under caveats; quoting a long clause when a few words prove the point.`,
};

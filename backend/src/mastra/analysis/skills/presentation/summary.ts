import type { PresentationSkill } from "./index.js";

export const summary: PresentationSkill = {
  id: "summary",
  whenToUse: "Summarising a document, a section, a page or the conversation so far; explaining what a document is and does.",
  body: `The reader wants to understand the document without reading it, and to know what in it deserves attention.

How to weigh it:
- Start with what the document is, between whom, and what it is for, in a sentence or two.
- Then the terms that carry the most weight for this kind of document and this reader: obligations, money, duration
  and exit, liability, anything unusual. Unusual or one-sided terms deserve more space than standard ones.
- Respect the size the user asked for (three bullets means three bullets). Without one, scale with the document:
  a page gets a few lines, a long agreement gets more, but never a clause-by-clause retelling.
- A summary describes; it does not judge compliance. If something looks like a problem, mention it as worth a check.

Shape follows content: key commercial terms with several attributes (party, amount, date, condition) can be a compact
table; the rest prose or a short list.

Common mistakes: retelling every clause in order; equal weight for boilerplate; leaving out the unusual term.`,
};

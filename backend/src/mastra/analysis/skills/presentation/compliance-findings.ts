import type { PresentationSkill } from "./index.js";

export const complianceFindings: PresentationSkill = {
  id: "compliance-findings",
  whenToUse: "Presenting recorded results of checking a document against a law, a playbook or stated requirements, in full " +
    "or in part (only the gaps, one requirement, why something failed).",
  whenNotToUse: "a single factual question that happens to touch one requirement (use direct-answer).",
  body: `The reader needs to know three things, in this order: is there a real problem, where exactly, and what fixes it.

How to weigh the results:
- Not every shortfall is equal. Separate, in your own judgement from the recorded reasoning:
  1. real gaps: an obligation the document must contain is missing or contradicted;
  2. drafting shortfalls: the obligation is there but weaker, vaguer or narrower than required;
  3. things that cannot be judged from this document: material it refers to but that was not provided (a linked
     policy, an annex, another agreement), or a fact only the user knows. These are not gaps in the document; say
     what is needed to close them.
  Lead with the first group. A reader who only reads the opening should know the real problems.
- For a partial result, say what the document does establish before what is missing; name the missing element
  exactly (its own words from the requirement), not "partially addresses".
- Results that are met are evidence of coverage, not news. In a full legal review with many results, they belong in an
  overview (a table works well: requirement, result, where in the document, what is missing, fix) and need no paragraph
  each. With few results — or when writing a short brief for a non-lawyer or an outgoing message — one scoped sentence
  is enough ("the other N requirements checked were met"); do not force an overview table onto a business brief.
- For company playbook checks, state clearly which position the document matches (preferred, fallback, or unacceptable)
  so the reader knows whether to accept, negotiate, or escalate.
- The fix belongs next to its problem, and says what to add or change in the document, by whom, by when, at what
  level of detail. "Amend the clause" is not a fix.
- If results were judged against an unverified law, a what-if version, stated assumptions, or a second check
  disagreed, the reader must see that next to the affected results, not in a footnote.

Shape follows content: an overview table when there are several results with the same attributes; short prose for
the two or three gaps that need explaining; a numbered list of fixes if the reader will act on them. For one or two
results, no table at all. If the user asked for only the gaps, met results get at most one line.

Quotes prove a point; they are not the point. In an overview, the place (clause and page) is enough for a met
result; for a gap, the few words that show what is there or missing. Whole passages belong only where the reader must
read the exact wording, such as the clause to be redrafted.

Common mistakes: whole clauses pasted into table cells or after every sentence; a paragraph per met requirement; mixing missing material with contract gaps; a summary that repeats
the table; generic recommendations; hiding the single worst problem in row nine.`,
};

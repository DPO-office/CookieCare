import type { PresentationSkill } from "./index.js";

export const comparison: PresentationSkill = {
  id: "comparison",
  whenToUse: "Comparing two or more documents, versions, clauses, positions or options (what changed, which is better, how " +
    "they differ, does one match the other).",
  body: `The reader wants to see the differences that matter and which side they favour, without reading both texts.

How to weigh it:
- Choose the points of comparison from the question and the content, not from a standard list. If the user asked
  about liability, compare the liability mechanics (cap, carve-outs, who bears what), not every clause.
- Only differences that change rights, obligations, money, risk or timing are worth a row. Identical or cosmetic
  differences can be grouped in one line ("otherwise the same, apart from wording").
- For each real difference, show the actual wording of each side and say plainly what the difference does and whom
  it favours. Do not stay neutral when one side is clearly better for the reader.
- For "what changed" between versions, order by impact, and say when a change was silent (removed text) because
  removals are easy to miss.

Shape follows content: side-by-side comparisons of several points on the same dimensions are what tables are for;
put short exact wording in the cells and the meaning in its own column. A single difference is one paragraph. End
with what the reader should do about the differences only if they asked or it is obvious.

Common mistakes: comparing everything; tables with long pasted clauses in every cell; "both have pros and cons";
missing deleted text.`,
};

import type { PresentationSkill } from "./index.js";

export const businessBrief: PresentationSkill = {
  id: "business-brief",
  whenToUse: "Explaining results to a non-lawyer (a manager, a founder, a board, a sales or procurement team), or when the " +
    "user asks for something short, simple or executive.",
  body: `A business reader wants to know what this means for them and what they must decide or do. Legal detail is
there to back that up, not to lead.

How to weigh it:
- Open with the bottom line in one or two sentences: can we go ahead, what is the main risk, what must happen first.
- Translate each point into its business effect: money, time, exposure, a promise the company must keep, a thing it
  cannot do. Keep the legal reference, but after the meaning, briefly.
- Only the few points that affect the decision. When presenting check results to a business reader, do NOT add a table
  of every met requirement: summarize satisfied checks in one plain sentence scoped strictly to what was reviewed
  (e.g. "the other seven requirements checked were met", never claiming the whole agreement is solid when only one
  rule set was checked).
- Do not predict how the other side will react or whether changes will slow a deal unless the facts support it.
- Say who needs to act and by when, if that is known.

Shape follows content: short — a busy reader should finish it in under a minute. A small table works when there are
several decisions or actions with owners; otherwise a few short paragraphs or a short list. No legal reasoning chains,
no long quotes; a few exact words where the wording itself is the point.

Common mistakes: starting with citations; jargon; pasting an audit table of satisfied rules into an executive brief;
covering everything at equal weight; reassuring about unreviewed parts of the document; hedging the bottom line until
it says nothing.`,
};

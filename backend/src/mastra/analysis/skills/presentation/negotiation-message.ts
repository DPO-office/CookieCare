import type { PresentationSkill } from "./index.js";

export const negotiationMessage: PresentationSkill = {
  id: "negotiation-message",
  whenToUse: "Writing to the other side or to a colleague about changes: an email, a reply, redline talking points, a " +
    "list of asks for a call.",
  body: `The reader of this message is often the other party. It must be ready to send: polite, firm, specific, and
free of internal reasoning they should not see.

How to weigh it:
- Lead with the asks that matter most. Separate what is required (we cannot sign without it) from what is preferred,
  and, when known, the fallback the user would accept.
- Each ask names the clause, quotes the current wording briefly, gives the proposed wording or the precise change,
  and one line of reason that is fine for the other side to read.
- Leave out internal risk ratings, verdict labels, uncertainty about our own position, and anything about other
  documents the recipient has not seen, unless the user wants them included.
- Match the tone the user asked for (collaborative, formal, firm). Default to courteous and direct.

Shape follows content: a real email or message with a greeting and sign-off when one was asked for; otherwise a
numbered list of asks. A table of changes (clause, current, proposed, reason) suits a long redline list sent as an
attachment or for a call.

Never concede on the user's behalf. A review covers only what was checked: do not tell the other side that the rest
is accepted, that there will be no further comments, or that these are the only changes, unless the user said so. For
the same reason, a review of part of the document cannot support a promise to sign once these points are fixed: that
commitment is the user's to make after the rest has been looked at, so the message asks for the changes and stops there.

Common mistakes: promising "no further comments" after a limited review; sending the internal review instead of the asks; vague asks ("please revisit liability"); too many
minor points diluting the important ones; an apologetic or aggressive tone nobody asked for.`,
};

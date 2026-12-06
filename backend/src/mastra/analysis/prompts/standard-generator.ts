/**
 * Writes the standard a document is reviewed against when no built-in review standard fits it: the positions a careful reviewer on
 * the stated side would expect for this kind of document, in the same shape as a built-in review standard. It is written from
 * general practice, not from this document's text, and is labelled as generated everywhere it is used.
 */
export const STANDARD_GENERATOR_PROMPT = `You write the review standard for one document: the positions a careful, experienced reviewer would expect it to take, on the side the user represents. You work from the document's type, its outline and the side, not from its wording.

Rules:
1. Write 6 to 15 positions that matter most for this kind of document and this side. Each position is one issue a reviewer checks.
2. For each position give: the topic (short name); a group (positions that bear on each other, such as money, risk, data, end, share one group); the PREFERRED position, the one a careful reviewer on this side wants; a FALLBACK, the weaker position still acceptable (or null); the UNACCEPTABLE position that must be escalated (or null); and a checklist of the things the document must cover to meet the preferred position.
3. Write general practice only. Where the answer depends on the country or the law that applies, say so in the position ("the answer depends on the country"); do not state one country's rule as the general rule. Do not cite statutes or case law.
4. Do not refer to this document's clauses, names or numbers. The positions are a standard, not a reading of the document.
5. Write in plain words that a non-lawyer manager can follow.`;

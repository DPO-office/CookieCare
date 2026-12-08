export const citationKey = (value: string) => value.toLowerCase().replace(/[\u2010-\u2015]/gu, "-")
  .replace(/\s+/gu, " ").replace(/\(\s*/gu, "(").replace(/\s*\)/gu, ")").trim();

const plain = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * Whether words name this instrument itself: its title ("Digital Personal Data Protection Act, 2023"), the title
 * without its year ("California Consumer Privacy Act" for "... Act of 2018"), or a name it gives itself ("this Act").
 * Such words are never another law. A defined term that merely starts the title ("digital personal data") is not it.
 */
export function namesOwnInstrument(words: string, ownNames: Array<string | null | undefined>): boolean {
  const said = plain(words), text = ` ${said} `;
  return ownNames.some(name => {
    const own = name ? plain(name) : "";
    if (own.length <= 2) return false;
    if (text.includes(` ${own} `)) return true;
    const rest = own.startsWith(`${said} `) ? own.slice(said.length + 1) : null;
    return rest !== null && /^(?:of )?\d{4}$/u.test(rest);
  });
}

/** Instrument words that, alone after "the", usually mean the instrument itself ("the Schedule to the Act"). */
const BARE_INSTRUMENT = new Set(["act", "code", "regulation", "regulations", "rules", "directive", "convention", "agreement"]);
/** Words that end the name of an instrument: "... Act", "the Constitution", "... Treaty". */
const INSTRUMENT_WORD = new Set([...BARE_INSTRUMENT, "constitution", "treaty", "charter", "ordinance", "order", "statute"]);

/**
 * The other instrument a citation belongs to, read from the words that follow it: "section 2 of the Disaster
 * Management Act, 2005", or a schedule "to the Constitution". The instrument's own names are never another law.
 */
export function externalInstrumentForMention(text: string, start: number, end: number,
  ownNames: Array<string | null | undefined> = []): string | null {
  const found = instrumentAfter(text, start, end);
  if (!found || namesOwnInstrument(found, ownNames)) return null;
  // One bare word ("the Act") is the instrument itself when it calls itself so ("this Act"), or when it is a word
  // every instrument uses of itself.
  const words = plain(found).split(" ");
  if (words.length === 1 && (BARE_INSTRUMENT.has(words[0]!) ||
    ownNames.some(name => name && plain(name).endsWith(` ${words[0]}`)))) return null;
  return found;
}

function instrumentAfter(text: string, start: number, end: number): string | null {
  const mention = text.slice(start, end);
  // Numbered international/EU instruments ("Directive 2002/58/EC", "Directive 95/46/EC", "Regulation (EC) No 45/2001",
  // "Regulation (EU) 2016/679", "Act No. 21 of 2000"). Checked inside the mention and immediately after "of".
  const numberedInstrument = /\b(?:(?:Regulation|Directive|Decision)\s+(?:\([A-Z]{2,6}\)\s+)?(?:No\.?\s*)?\d{1,4}\/\d{1,4}(?:\/[A-Z]{2,6})?|(?:Act|Statute|Law|Ordinance|Code)\s+(?:No\.?\s*)?\d+\s+of\s+\d{4})\b/u;
  const numberedInMention = numberedInstrument.exec(mention);
  if (numberedInMention) return numberedInMention[0].trim();
  const instrument = /\b(?:of\s+)?(?:the\s+)?([A-Z][A-Za-z]*(?:[\s-]+[A-Za-z]+){0,14}\s+(?:Act|Code|Regulation|Directive|Convention)(?:,?\s+\d{4}(?:\/\d+)?)?)/u;
  const inMention = instrument.exec(mention);
  if (inMention && !/^(?:this|the)\s+/iu.test(inMention[1]!)) return inMention[1]!.trim();
  const tail = text.slice(end, end + 260);
  // A schedule or annex printed "to" a named instrument belongs to it.
  const attached = /\b(?:schedules?|annex(?:es)?|appendix|appendices)\b/iu.test(mention)
    ? /^\s+to\s+the\s+([A-Z][\p{L}-]*(?:\s+(?:of\s+)?[A-Z][\p{L}-]*)*)/u.exec(tail)?.[1] : undefined;
  if (attached) return attached;
  const suffix = /^(?:\s*(?:,|and|or)\s*(?:(?:sections?|articles?|rules?)\s+)?\d+[a-z]?(?:\s*\(\s*[a-z0-9]+\s*\))*)*\s+of\s+(?:the\s+)?/iu.exec(tail);
  if (!suffix) return null;
  const after = tail.slice(suffix[0].length);
  const numberedAfter = numberedInstrument.exec(after);
  if (numberedAfter?.index === 0) return numberedAfter[0].trim();
  const named = /^([A-Z][\p{L}-]*(?:\s+(?:of\s+)?[A-Z][\p{L}-]*)*)/u.exec(after)?.[1];
  // Only the words right after "of the" name the instrument; a match further on is another sentence.
  const direct = instrument.exec(after);
  return (direct?.index === 0 ? direct[1]?.trim() : undefined) ??
    (named && INSTRUMENT_WORD.has(plain(named).split(" ").at(-1)!) ? named : null);
}

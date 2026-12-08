/**
 * Turns a citation written by a person or a model ("Art 28(3)(a) GDPR", "Articles 44-49", "§1798.100(d)",
 * "Section 8(2)", "Chapter V") into tokens that can be matched against KB citation paths. Grammar only; no tables of
 * law names, so a new law needs no code change.
 */

const GROUPING = /^(chapter|title|part|division|book|subchapter)\s+([0-9]+|[IVXLC]+|[A-Z])\b/i;
const LEADING_WORDS = /^(?:articles?|arts?\.?|sections?|secs?\.?|ss?\.|§+|clauses?|rules?|regulations?|paragraphs?|paras?\.?|points?|subsections?|subparagraphs?|items?|letters?)\s*/i;

export interface ParsedCitation { tokens: string[]; grouping: string | null }

export function parseCitation(raw: string): ParsedCitation[] {
  const text = raw.replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
  const grouping = GROUPING.exec(text);
  if (grouping) return [{ tokens: [], grouping: `${grouping[1]!.toLowerCase()}:${grouping[2]!.toLowerCase()}` }];
  // "Article 28, 3.(a)" is one provision written with a comma: what follows the comma is a paragraph number with its
  // own dot ("1.", "3.(a)"), not a second article. A comma before a plain number ("Articles 28, 29") is still a list,
  // and "1798.100, 1798.105" keeps its decimal numbers.
  const body = text.replace(LEADING_WORDS, "").replace(/,\s*([0-9]+[a-z]?)\.(?![0-9])\s*/gi, "($1)");
  const range = /^([0-9]+)\s*(?:-|to)\s*([0-9]+)\b/.exec(body);
  if (range) {
    const from = Number(range[1]), to = Number(range[2]);
    if (to >= from && to - from <= 60) return Array.from({ length: to - from + 1 }, (_, i) => ({ tokens: [String(from + i)], grouping: null }));
  }
  const list = body.split(/\s*(?:,|\band\b|&)\s*/).filter(Boolean);
  if (list.length > 1 && list.every(part => /^[0-9]/.test(part))) return list.flatMap(part => parseCitation(part));
  const head = /^([0-9]+[A-Za-z]?(?:\.[0-9]+[A-Za-z]?)*)/.exec(body);
  if (!head) return [];
  const tokens = [head[1]!.toLowerCase()];
  for (const m of body.slice(head[0].length).matchAll(/\(\s*([0-9]+[a-z]?|[a-z]{1,4}|[ivx]+)\s*\)/gi)) tokens.push(m[1]!.toLowerCase());
  return [{ tokens, grouping: null }];
}

/** KB path elements like "Article 28", "28", "(3)", "Chapter IV" become comparable tokens. */
export function kbPathTokens(path: string[]): { tokens: string[]; groupings: string[] } {
  const tokens: string[] = [], groupings: string[] = [];
  // The provision number starts at the LAST element that names a provision ("Article 58", "Section 1798.145"). Named
  // elements above it are headings that group provisions (a "Section 2" holding Articles 57–59), not part of its number.
  const named = path.map(e => LEADING_WORDS.test(e.trim()) && /\d/.test(e));
  const start = named.lastIndexOf(true);
  path.forEach((element, i) => {
    const g = GROUPING.exec(element.trim());
    if (g) { groupings.push(`${g[1]!.toLowerCase()}:${g[2]!.toLowerCase()}`); return; }
    if (start > 0 && i < start) {
      const word = /^([a-z]+)\.?\s+([0-9]+|[ivxlc]+)\b/i.exec(element.trim());
      if (word) groupings.push(`${word[1]!.toLowerCase()}:${word[2]!.toLowerCase()}`);
      return;
    }
    // "3." and "(a)" are paragraph and point numbers; the dot and brackets are layout.
    const cleaned = element.trim().replace(LEADING_WORDS, "").replace(/^\(|\)$/g, "").replace(/\.$/, "").toLowerCase();
    if (cleaned) tokens.push(...cleaned.split(/\)\s*\(/).map(t => t.replace(/\.$/, "")));
  });
  return { tokens, groupings };
}

/** True when the card's path is the cited provision or lies inside it. */
export function citationCovers(cited: ParsedCitation, path: string[]): boolean {
  const kb = kbPathTokens(path);
  if (cited.grouping) return kb.groupings.includes(cited.grouping);
  if (!cited.tokens.length || cited.tokens.length > kb.tokens.length) return false;
  return cited.tokens.every((t, i) => kb.tokens[i] === t);
}

type Citable = { id: string; citation: { label: string; path: string[] } };

/**
 * Every card a citation names: the cited provision and everything inside it ("Art 28(3)" = the lead-in and points
 * (a)–(h)). A lead-in is itself a duty, so it is never dropped in favour of its points.
 */
export function matchCitation<T extends Citable>(raw: string, cards: T[]): T[] {
  // A citation that is exactly a card's own label names that card and what lies inside it, whatever the label's style.
  const byLabel = cards.filter(c => normalizeLabel(c.citation.label) === normalizeLabel(raw));
  if (byLabel.length) {
    const within = (inner: string[], outer: string[]) => outer.length <= inner.length && outer.every((e, i) => inner[i] === e);
    return cards.filter(c => byLabel.some(l => within(c.citation.path, l.citation.path)));
  }
  const parsed = parseCitation(raw);
  if (!parsed.length) return byLabel;
  const covered = cards.filter(c => parsed.some(p => citationCovers(p, c.citation.path)));
  return covered.length ? covered : byLabel;
}

/** The one card a citation names exactly (no descendants), or the shallowest covered card. */
export function exactCitation<T extends Citable>(raw: string, cards: T[]): T | null {
  const covered = matchCitation(raw, cards);
  const depth = (c: T) => kbPathTokens(c.citation.path).tokens.length;
  return covered.sort((a, b) => depth(a) - depth(b))[0] ?? null;
}

export function isAncestor(parent: string[], child: string[]): boolean {
  const a = kbPathTokens(parent).tokens, b = kbPathTokens(child).tokens;
  return a.length < b.length && a.every((t, i) => b[i] === t);
}

function normalizeLabel(label: string): string {
  return label.toLowerCase().replace(LEADING_WORDS, "").replace(/[^a-z0-9.()]/g, "");
}

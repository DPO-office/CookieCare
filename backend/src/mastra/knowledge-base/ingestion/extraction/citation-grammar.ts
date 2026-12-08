import type { DraftProvision } from "./reconstruct.js";

/**
 * One reading of legal citations for every drafting style:
 *   "Section 1798.185(a)(3)", "Sections 1798.100, 1798.105, and 1798.106", "Articles 15 to 22",
 *   "paragraph (2) of subdivision (m) of Section 1798.145", "clause (i) of sub-section (2) of section 40",
 *   "point (a) of Article 6(1)", "subparagraph (A) of paragraph (1) of subdivision (a)", "this section".
 * A citation is read outside-in: an anchor (a numbered unit, "this <unit>", or none when the mention is relative to
 * where it is printed), then the printed labels to descend through. Resolution walks the provision tree by those
 * labels. Nothing here knows any one instrument's numbering.
 */

/** Units cited by their own number ("Section 4", "Article 6", "Title 1.81.5"). */
const UNITS = new Set(["article", "section", "rule", "regulation", "chapter", "part", "title", "division",
  "schedule", "annex", "appendix", "recital"]);
/** Levels cited by their label inside a unit ("sub-section (2)", "subdivision (m)", "point (a)"). */
const LEVELS = new Set(["subsection", "subdivision", "paragraph", "subparagraph", "clause", "subclause", "point",
  "item", "indent"]);
const ORDINALS: Record<string, string> = { first: "1", second: "2", third: "3", fourth: "4", fifth: "5",
  sixth: "6", seventh: "7", eighth: "8", ninth: "9", tenth: "10" };

export type CitationAnchor = { kind: string; number: string | null } | { self: string } | null;
/** levels names the level word printed for each path label ("subdivision" for "(m)"), null for bare "(a)(3)". */
export interface CitationTarget {
  anchor: CitationAnchor;
  path: string[];
  levels: Array<string | null>;
  /** True at index i when path[i] came from an ordinal ("second subparagraph") rather than a printed label. */
  ordinals?: boolean[];
  hint: string;
}
export interface CitationRange { from: CitationTarget; to: CitationTarget; hint: string }
export interface ParsedCitation { targets: CitationTarget[]; ranges: CitationRange[] }

/** "Sub-sections" -> "subsection", "annexes" -> "annex"; null when the word names no unit or level. */
function wordKind(word: string): string | null {
  const base = word.toLowerCase().replace(/-/gu, "");
  for (const candidate of [base, base.replace(/es$/u, ""), base.replace(/s$/u, "")])
    if (UNITS.has(candidate) || LEVELS.has(candidate)) return candidate;
  return null;
}

const UNIT_NUMBER = String.raw`\d+(?:\.\d+)*[A-Za-z]{0,3}|[IVXLCDM]+`;
const LABEL = String.raw`\(\s*[A-Za-z0-9]{1,6}\s*\)|\d+[A-Za-z]?`;
const SUBPOINTS = String.raw`(?:\s*\(\s*[A-Za-z0-9]{1,6}\s*\))*`;
const SUBPOINT_CONT = /^\s*(?:\(\s*[A-Za-z0-9]{1,6}\s*\))+/u;
const LIST_SEPARATOR = /^\s*(?:,\s*(?:and|or)\s+|,\s*|\s+and\s+|\s+or\s+)/iu;
const RANGE_SEPARATOR = /^\s*(?:to|through|[-‐-―])\s*/iu;

const bare = (label: string) => label.replace(/[()\s]/gu, "").replace(/\.$/u, "");
const subpoints = (text: string) => [...text.matchAll(/\(\s*([A-Za-z0-9]{1,6})\s*\)/gu)].map(match => match[1]!);

interface Item { value: string; sub: string[] }
interface Segment { kind: string; self: boolean; ordinal?: boolean; items: Array<Item | { from: Item; to: Item }> }

/**
 * "1798.100, 1798.105, and 1798.106", "15 to 22", "22(1) and (4)", or "6(1)(a) to (f)":
 * items in order, each optionally a range. Bare subpoint continuations like "(4)" inherit the preceding unit anchor.
 */
function readItems(text: string, unit: boolean): Segment["items"] | null {
  const item = new RegExp(`^(?:${unit ? `(${UNIT_NUMBER})(${SUBPOINTS})` : `(${LABEL})()`})`, "u");
  const items: Segment["items"] = [];
  let rest = text.trim();
  let last: Item | null = null;
  const take = (): Item | null => {
    const match = item.exec(rest);
    if (match) {
      rest = rest.slice(match[0].length);
      const parsed = { value: unit ? match[1]! : bare(match[1]!), sub: subpoints(match[2] ?? "") };
      last = parsed;
      return parsed;
    }
    if (unit && last && last.sub.length > 0) {
      const cont = SUBPOINT_CONT.exec(rest);
      if (cont) {
        const subs = subpoints(cont[0]);
        if (subs.length > 0 && subs.length <= last.sub.length) {
          rest = rest.slice(cont[0].length);
          const inherited: Item = { value: last.value, sub: [...last.sub.slice(0, last.sub.length - subs.length), ...subs] };
          last = inherited;
          return inherited;
        }
      }
    }
    return null;
  };
  for (let first = true; rest.length; first = false) {
    if (!first) {
      const separator = LIST_SEPARATOR.exec(rest);
      if (!separator) return null;
      rest = rest.slice(separator[0].length);
    }
    const from = take();
    if (!from) return null;
    const range = RANGE_SEPARATOR.exec(rest);
    if (range) {
      rest = rest.slice(range[0].length);
      const to = take();
      if (!to) return null;
      items.push({ from, to });
    } else items.push(from);
  }
  return items.length ? items : null;
}

function readSegment(text: string): Segment | null {
  const segment = text.trim().replace(/^the\s+/iu, "");
  const ordinal = /^(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+([A-Za-z-]+)$/iu.exec(segment);
  if (ordinal) {
    const kind = wordKind(ordinal[2]!);
    if (kind === "schedule" || kind === "annex") {
      return { kind, self: false, items: [{ value: ORDINALS[ordinal[1]!.toLowerCase()]!, sub: [] }] };
    }
    if (kind && LEVELS.has(kind)) {
      return { kind, self: false, ordinal: true, items: [{ value: ORDINALS[ordinal[1]!.toLowerCase()]!, sub: [] }] };
    }
    return null;
  }
  const self = /^this\s+([A-Za-z-]+)$/iu.exec(segment);
  if (self) { const kind = wordKind(self[1]!); return kind ? { kind, self: true, items: [] } : null; }
  const match = /^([A-Za-z-]+)(?:\s+(.*))?$/u.exec(segment);
  const kind = match ? wordKind(match[1]!) : null;
  if (!match || !kind) return null;
  if (!match[2]) return ["schedule", "annex"].includes(kind) ? { kind, self: false, items: [] } : null;
  const items = readItems(match[2], UNITS.has(kind));
  return items ? { kind, self: false, items } : null;
}

const hintOf = (target: Omit<CitationTarget, "hint">) => {
  const anchor = !target.anchor ? "" : "self" in target.anchor ? `this ${target.anchor.self}` :
    `${target.anchor.kind} ${target.anchor.number ?? ""}`.trim();
  return [anchor, ...target.path.map(label => `(${label})`)].filter(Boolean).join(" ");
};
const withHint = (target: Omit<CitationTarget, "hint">): CitationTarget => ({ ...target, hint: hintOf(target) });

/**
 * Reads one mention. Null when any part of it is not a citation the grammar knows (the caller then matches the
 * mention's words exactly), so a misread never becomes a confident target.
 */
/** "this section", "this subdivision", or "the first subparagraph of this paragraph": cites its own containing unit. */
export function isSelfCitation(mention: string): boolean {
  const parsed = parseCitation(mention);
  return !!parsed && parsed.targets.length > 0 && !parsed.ranges.length &&
    parsed.targets.every(target => !!target.anchor && "self" in target.anchor &&
      (!target.path.length || Boolean(target.ordinals?.length && target.ordinals.every(Boolean))));
}

export function parseCitation(mention: string): ParsedCitation | null {
  const text = mention.replace(/\s+/gu, " ").trim()
    .replace(/^(?:for the purposes of|for purposes of|pursuant to|under|in|of|by|to|see)\s+/iu, "")
    .replace(/\s*,?\s*inclusive$/iu, "");
  const segments = text.split(/\s+of\s+/iu).map(readSegment);
  if (!segments.length || segments.some(segment => !segment)) return null;
  // Outermost first: "paragraph (2) of subdivision (m) of Section 1798.145" is read from Section 1798.145 inwards.
  let bases: Array<Omit<CitationTarget, "hint">> = [{ anchor: null, path: [], levels: [], ordinals: [] }];
  const ranges: CitationRange[] = [];
  const ordered = [...segments].reverse() as Segment[];
  for (const [index, segment] of ordered.entries()) {
    const innermost = index === ordered.length - 1;
    if (segment.self) {
      if (index !== 0) return null;
      bases = [{ anchor: { self: segment.kind }, path: [], levels: [], ordinals: [] }];
      continue;
    }
    // A unit inside a unit ("Section 5 of Chapter II") is named by its own number.
    const unit = UNITS.has(segment.kind);
    const extend = (base: Omit<CitationTarget, "hint">, item: Item) => unit
      ? { anchor: { kind: segment.kind, number: item.value }, path: item.sub, levels: item.sub.map(() => null),
        ordinals: item.sub.map(() => false) }
      : { anchor: base.anchor, path: [...base.path, item.value, ...item.sub],
        levels: [...base.levels, segment.kind, ...item.sub.map(() => null)],
        ordinals: [...(base.ordinals ?? []), Boolean(segment.ordinal), ...item.sub.map(() => false)] };
    const next: typeof bases = [];
    if (!segment.items.length) next.push(...bases.map(() => ({ anchor: { kind: segment.kind, number: null }, path: [], levels: [], ordinals: [] })));
    for (const base of bases) for (const item of segment.items) {
      if ("from" in item) {
        // A range must be the innermost part: "Articles 15 to 22", "paragraphs (1) to (3) of Article 5".
        if (!innermost) return null;
        const from = withHint(extend(base, item.from)), to = withHint(extend(base, item.to));
        ranges.push({ from, to, hint: `${from.hint} to ${to.hint}` });
      } else next.push(extend(base, item));
    }
    bases = next;
  }
  const targets = bases.filter(base => base.anchor || base.path.length).map(withHint);
  return targets.length || ranges.length ? { targets, ranges } : null;
}

/** What one target of a citation resolved to. */
export interface ResolvedTarget {
  hint: string;
  ids: string[];
  /** Set for a range: its printed ends and whether every member it names was found. */
  range?: { kind: string; from: string; to: string; complete: boolean };
  /** The mention is relative to where it is printed ("paragraph (2)", "this section"). */
  relative: boolean;
}

interface TreeIndex { byId: Map<string, DraftProvision>; children: Map<string, DraftProvision[]> }
const indexes = new WeakMap<DraftProvision[], TreeIndex>();
function indexOf(provisions: DraftProvision[]): TreeIndex {
  let index = indexes.get(provisions);
  if (!index) {
    const children = new Map<string, DraftProvision[]>();
    for (const provision of [...provisions].sort((a, b) => a.start - b.start))
      children.set(provision.parentId ?? "", [...(children.get(provision.parentId ?? "") ?? []), provision]);
    index = { byId: new Map(provisions.map(provision => [provision.id, provision])), children };
    indexes.set(provisions, index);
  }
  return index;
}

function parseAddressComponent(component: string): { kind: string; label: string } | null {
  // "Third Schedule" is schedule 3; "THE SCHEDULE" is a schedule without a number.
  const named = /^(?:the\s+)?(?:(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+)?(schedule|annex)$/iu.exec(component);
  if (named) return { kind: named[2]!.toLowerCase(), label: named[1] ? ORDINALS[named[1].toLowerCase()]! : "" };
  const match = /^([A-Za-z][A-Za-z-]*)\s+(.+)$/u.exec(component);
  const kind = match ? wordKind(match[1]!) : null;
  return kind ? { kind, label: bare(match![2]!) } : null;
}

/**
 * A provision's printed identity: "Section 1798.105" -> section / 1798.105, "(a)" -> a, "1." -> 1.
 * When a unit's address appends its heading title (["Chapter III", "Rights of the data subject"] or
 * ["Chapter III", "Section 1", "Transparency and modalities"]), walk back to the numbered component of the same kind.
 */
export function printedIdentity(provision: DraftProvision): { kind: string | null; label: string } {
  const component = (provision.address?.at(-1) ?? provision.label ?? "").trim();
  const parsed = parseAddressComponent(component);
  if (parsed) return parsed;
  const provKind = wordKind(provision.kind);
  if (provKind && UNITS.has(provKind) && provision.address && provision.address.length > 1 &&
      !new RegExp(`^(?:${UNIT_NUMBER})$`, "u").test(bare(component))) {
    for (let i = provision.address.length - 2; i >= 0; i--) {
      const candidate = parseAddressComponent(provision.address[i]!.trim());
      if (candidate && candidate.kind === provKind) return candidate;
    }
  }
  return { kind: provKind && UNITS.has(provKind) ? provKind : null, label: bare(component) };
}

/** Labels compare exactly, so "(a)" and "(A)" stay different levels; unit numbers ignore case ("5A", "5a"). */
function isAnchor(provision: DraftProvision, anchor: { kind: string; number: string | null }): boolean {
  const identity = printedIdentity(provision);
  if (identity.kind !== anchor.kind && provision.kind !== anchor.kind) return false;
  return anchor.number === null || identity.label.toLowerCase() === anchor.number.toLowerCase();
}

function descend(index: TreeIndex, from: DraftProvision, target: Pick<CitationTarget, "path" | "levels" | "ordinals">): DraftProvision[] {
  let nodes = [from];
  for (let i = 0; i < target.path.length; i++) {
    const label = target.path[i]!;
    const isOrdinal = Boolean(target.ordinals?.[i]);
    const levelKind = target.levels[i] ?? null;
    nodes = nodes.flatMap(node => {
      const kids = index.children.get(node.id) ?? [];
      const byLabel = kids.filter(child => printedIdentity(child).label === label);
      if (byLabel.length) return byLabel;
      if (!isOrdinal) return [];
      const matchingKind = levelKind ? kids.filter(child => wordKind(child.kind) === levelKind) : [];
      const ordinalIdx = Number(label) - 1;
      if (matchingKind.length) return ordinalIdx >= 0 && ordinalIdx < matchingKind.length ? [matchingKind[ordinalIdx]!] : [];
      // Unnumbered subparagraphs often remain inside their enclosing paragraph rather than splitting into child nodes.
      // Staying at the enclosing node lets both "second subparagraph of Article 49(1)" and
      // "point (g) of the first subparagraph of paragraph 1" resolve cleanly without losing the link.
      return levelKind === "subparagraph" ? [node] : [];
    });
  }
  return nodes;
}

function ancestry(index: TreeIndex, owner: DraftProvision): DraftProvision[] {
  const chain: DraftProvision[] = [];
  for (let node: DraftProvision | undefined = owner; node && !chain.includes(node);
    node = node.parentId ? index.byId.get(node.parentId) : undefined) chain.push(node);
  return chain;
}

/** Steps below the nearest numbered unit: a section is 0, its "(a)" is 1, that item's "(1)" is 2. */
function depthBelowUnit(index: TreeIndex, node: DraftProvision): number {
  return ancestry(index, node).findIndex(item => UNITS.has(printedIdentity(item).kind ?? ""));
}

/**
 * The level each level word names in this instrument ("subdivision" -> 1, "paragraph" -> 2), learned from its own
 * citations that resolve: "paragraph (2) of subdivision (m) of Section 1798.145" proves both. A word the citations
 * place at different levels is left out, so it never decides a target.
 */
export type LevelDepths = Map<string, number>;
export function learnLevels(mentions: string[], provisions: DraftProvision[]): { depths: LevelDepths; conflicts: string[] } {
  const votes = new Map<string, Map<number, number>>();
  for (const mention of mentions) for (const target of parseCitation(mention)?.targets ?? []) {
    if (!target.anchor || !("kind" in target.anchor) || !target.levels.some(Boolean)) continue;
    if (target.ordinals?.some(Boolean)) continue;
    if (resolveTarget(target, null, provisions).length !== 1) continue;
    target.levels.forEach((word, i) => {
      if (!word) return;
      const counts = votes.get(word) ?? new Map<number, number>();
      counts.set(i + 1, (counts.get(i + 1) ?? 0) + 1);
      votes.set(word, counts);
    });
  }
  const depths: LevelDepths = new Map(), conflicts: string[] = [];
  for (const [word, counts] of votes) {
    if (counts.size === 1) depths.set(word, [...counts.keys()][0]!);
    else conflicts.push(`"${word}" is cited at levels ${[...counts].map(([depth, n]) => `${depth} (${n}x)`).join(", ")}`);
  }
  return { depths, conflicts };
}

/**
 * Level depths from the instrument's own citations, completed by the outline's profile (its sub-unit levels, outermost
 * first). Top-level container units (chapter, section, article...) are filtered out before assigning 1-based depths so
 * a profile like ["chapter", "section", "article", "paragraph", "point"] still assigns paragraph=1, point=2.
 * Where the two disagree neither is used: the word then decides no target, and the conflict is reported.
 */
export function documentLevels(mentions: string[], provisions: DraftProvision[],
  profileLevels: string[]): { depths: LevelDepths; conflicts: string[] } {
  const learned = learnLevels(mentions, provisions);
  const conflicted = new Set(learned.conflicts.map(conflict => /^"([^"]+)"/u.exec(conflict)?.[1]));
  const subLevels: string[] = [];
  for (const name of profileLevels) {
    const word = wordKind(name);
    if (word && LEVELS.has(word) && !subLevels.includes(word)) subLevels.push(word);
  }
  subLevels.forEach((word, i) => {
    if (conflicted.has(word)) return;
    const depth = i + 1;
    const shown = learned.depths.get(word);
    if (shown === undefined) learned.depths.set(word, depth);
    else if (shown !== depth) {
      learned.depths.delete(word);
      learned.conflicts.push(`the outline names "${word}" level ${depth}, but the instrument's citations show level ${shown}`);
    }
  });
  return learned;
}

function resolveTarget(target: CitationTarget, owner: DraftProvision | null, provisions: DraftProvision[],
  depths: LevelDepths = new Map()): DraftProvision[] {
  const index = indexOf(provisions);
  const { anchor } = target;
  if (anchor && "self" in anchor) {
    // "this section" by kind; "this subdivision" by the level the instrument's citations show it to be.
    const depth = depths.get(anchor.self);
    const container = owner ? ancestry(index, owner).find(node => depth !== undefined && !UNITS.has(anchor.self)
      ? depthBelowUnit(index, node) === depth : printedIdentity(node).kind === anchor.self || node.kind === anchor.self) : undefined;
    return container ? descend(index, container, target) : [];
  }
  if (anchor && "kind" in anchor) {
    const unit = anchor;
    const units = provisions.filter(provision => isAnchor(provision, unit));
    // "The Schedule" names the instrument's only schedule; with several it is ambiguous.
    return units.flatMap(unit => descend(index, unit, target));
  }
  // Relative: the nearest enclosing unit, starting at the mention's own provision, that holds the whole path.
  // With a known level ("paragraph" is level 2), only a container one level above it can hold the item.
  const level = target.levels[0] ? depths.get(target.levels[0]) : undefined;
  for (const container of owner ? ancestry(index, owner) : []) {
    if (level !== undefined && depthBelowUnit(index, container) !== level - 1) continue;
    const found = descend(index, container, target);
    if (found.length) return found;
  }
  return [];
}

const integerOf = (value: string) => /^\d+$/u.test(value) ? Number(value) : null;
const letterOf = (value: string) => /^[a-z]$/iu.test(value) ? value.charCodeAt(0) : null;

function resolveRange(range: CitationRange, owner: DraftProvision | null, provisions: DraftProvision[],
  depths: LevelDepths): ResolvedTarget {
  const index = indexOf(provisions);
  const fromMatches = resolveTarget(range.from, owner, provisions, depths);
  const toMatches = resolveTarget(range.to, owner, provisions, depths);
  const [from] = fromMatches, [to] = toMatches;
  const ends = { from: range.from.path.at(-1) ?? (range.from.anchor && "number" in range.from.anchor ? range.from.anchor.number ?? "" : ""),
    to: range.to.path.at(-1) ?? (range.to.anchor && "number" in range.to.anchor ? range.to.anchor.number ?? "" : "") };
  const relative = !range.from.anchor || "self" in range.from.anchor;
  const named = range.from.anchor && "kind" in range.from.anchor ? range.from.anchor.kind : "relative";
  if (fromMatches.length !== 1 || toMatches.length !== 1 || !from || !to || from.start > to.start)
    return { hint: range.hint, ids: [], range: { kind: named, ...ends, complete: false }, relative };
  const kind = printedIdentity(from).kind;
  // Document-wide numbered units (e.g. "Articles 15 to 20" crossing Section 2 and Section 3 in GDPR, or
  // "Sections 4 to 10" crossing Chapters) keep continuous numbering across parent containers when both endpoints
  // are globally unique. Relative/sub-level ranges ("paragraphs (1) to (3)") stay sibling-scoped.
  const documentWide = !relative && !range.from.path.length && !range.to.path.length &&
    !!kind && UNITS.has(kind);
  if (!documentWide && from.parentId !== to.parentId)
    return { hint: range.hint, ids: [], range: { kind: named, ...ends, complete: false }, relative };
  const pool = documentWide
    ? [...provisions].sort((a, b) => a.start - b.start)
    : (index.children.get(from.parentId ?? "") ?? []);
  const between = pool.filter(node => node.start >= from.start &&
    node.start <= to.start && (printedIdentity(node).kind === kind || (documentWide && node.kind === kind)));
  // Whole numbers and single letters are checked member by member: "Articles 4 to 6" without Article 5 is
  // incomplete, while inserted statutory amendments like Section 15A between 15 and 16 stay complete.
  // Dotted numbers ("1798.100 to 1798.199.100") have no fixed members; what is printed between counts.
  const [a, b] = [ends.from, ends.to];
  const step = integerOf(a) !== null && integerOf(b) !== null ? integerOf : letterOf(a) !== null && letterOf(b) !== null ? letterOf : null;
  const complete = !step || (() => {
    const startVal = step(a)!, endVal = step(b)!;
    if (endVal < startVal) return false;
    const present = new Set(between.map(node => step(printedIdentity(node).label)).filter((v): v is number => v !== null));
    for (let value = startVal; value <= endVal; value++) if (!present.has(value)) return false;
    return true;
  })();
  return { hint: range.hint, ids: between.map(node => node.id), range: { kind: named, ...ends, complete }, relative };
}

/** One printed address component: "Section 1798.185" -> section / 1798.185, "(a)" -> a, "a" -> a, "1." -> 1. */
function componentOf(component: string): { kind: string | null; label: string } {
  return printedIdentity({ address: [component], kind: "unknown" } as unknown as DraftProvision);
}

/** Same printed unit: labels equal (unit numbers ignore case), kinds equal or one of them not written. */
export function sameComponent(a: string, b: string): boolean {
  const [x, y] = [componentOf(a), componentOf(b)];
  if (x.kind && y.kind && x.kind !== y.kind) return false;
  const unit = UNITS.has(x.kind ?? y.kind ?? "");
  return unit ? x.label.toLowerCase() === y.label.toLowerCase() : x.label === y.label;
}

/**
 * The one candidate whose address ends with the target, compared component by component, so a model's
 * ["1798.185", "a", "3"] finds ["Title 1.81.5", "Section 1798.185", "(a)", "(3)"]. Null when none or several match.
 */
export function matchAddress<T extends { address: string[] }>(target: string[], candidates: T[]): T | null {
  const matches = candidates.filter(candidate => candidate.address.length >= target.length &&
    target.every((part, i) => sameComponent(part, candidate.address[candidate.address.length - target.length + i]!)));
  const exact = matches.filter(candidate => candidate.address.length === target.length);
  return exact.length === 1 ? exact[0]! : matches.length === 1 ? matches[0]! : null;
}

/** Every target and range of a citation, resolved against the provision tree. */
export function resolveCitation(parsed: ParsedCitation, owner: DraftProvision | null,
  provisions: DraftProvision[], depths: LevelDepths = new Map()): ResolvedTarget[] {
  return [...parsed.targets.map(target => ({ hint: target.hint, relative: !target.anchor || "self" in target.anchor,
    ids: [...new Set(resolveTarget(target, owner, provisions, depths).map(node => node.id))] })),
  ...parsed.ranges.map(range => resolveRange(range, owner, provisions, depths))];
}

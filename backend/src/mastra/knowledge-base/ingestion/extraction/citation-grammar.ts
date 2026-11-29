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
export interface CitationTarget { anchor: CitationAnchor; path: string[]; levels: Array<string | null>; hint: string }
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
const LIST_SEPARATOR = /^\s*(?:,\s*(?:and|or)\s+|,\s*|\s+and\s+|\s+or\s+)/iu;
const RANGE_SEPARATOR = /^\s*(?:to|through|[-‐-―])\s*/iu;

const bare = (label: string) => label.replace(/[()\s]/gu, "").replace(/\.$/u, "");
const subpoints = (text: string) => [...text.matchAll(/\(\s*([A-Za-z0-9]{1,6})\s*\)/gu)].map(match => match[1]!);

interface Item { value: string; sub: string[] }
interface Segment { kind: string; self: boolean; items: Array<Item | { from: Item; to: Item }> }

/** "1798.100, 1798.105, and 1798.106" or "15 to 22": items in order, each optionally a range. */
function readItems(text: string, unit: boolean): Segment["items"] | null {
  const item = new RegExp(`^(?:${unit ? `(${UNIT_NUMBER})(${SUBPOINTS})` : `(${LABEL})()`})`, "u");
  const items: Segment["items"] = [];
  let rest = text.trim();
  const take = (): Item | null => {
    const match = item.exec(rest);
    if (!match) return null;
    rest = rest.slice(match[0].length);
    return { value: unit ? match[1]! : bare(match[1]!), sub: subpoints(match[2] ?? "") };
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
  const ordinal = /^(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+(schedule|annex)$/iu.exec(segment);
  if (ordinal) return { kind: ordinal[2]!.toLowerCase(), self: false, items: [{ value: ORDINALS[ordinal[1]!.toLowerCase()]!, sub: [] }] };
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
/** "this section", "this subdivision": a citation of the provision it is printed in, or of one containing it. */
export function isSelfCitation(mention: string): boolean {
  const parsed = parseCitation(mention);
  return !!parsed && parsed.targets.length > 0 && !parsed.ranges.length &&
    parsed.targets.every(target => !!target.anchor && "self" in target.anchor && !target.path.length);
}

export function parseCitation(mention: string): ParsedCitation | null {
  const text = mention.replace(/\s+/gu, " ").trim()
    .replace(/^(?:for the purposes of|for purposes of|pursuant to|under|in|of|by|to|see)\s+/iu, "");
  const segments = text.split(/\s+of\s+/iu).map(readSegment);
  if (!segments.length || segments.some(segment => !segment)) return null;
  // Outermost first: "paragraph (2) of subdivision (m) of Section 1798.145" is read from Section 1798.145 inwards.
  let bases: Array<Omit<CitationTarget, "hint">> = [{ anchor: null, path: [], levels: [] }];
  const ranges: CitationRange[] = [];
  const ordered = [...segments].reverse() as Segment[];
  for (const [index, segment] of ordered.entries()) {
    const innermost = index === ordered.length - 1;
    if (segment.self) {
      if (index !== 0) return null;
      bases = [{ anchor: { self: segment.kind }, path: [], levels: [] }];
      continue;
    }
    // A unit inside a unit ("Section 5 of Chapter II") is named by its own number.
    const unit = UNITS.has(segment.kind);
    const extend = (base: Omit<CitationTarget, "hint">, item: Item) => unit
      ? { anchor: { kind: segment.kind, number: item.value }, path: item.sub, levels: item.sub.map(() => null) }
      : { anchor: base.anchor, path: [...base.path, item.value, ...item.sub],
        levels: [...base.levels, segment.kind, ...item.sub.map(() => null)] };
    const next: typeof bases = [];
    if (!segment.items.length) next.push(...bases.map(() => ({ anchor: { kind: segment.kind, number: null }, path: [], levels: [] })));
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

/** A provision's printed identity: "Section 1798.105" -> section / 1798.105, "(a)" -> a, "1." -> 1. */
export function printedIdentity(provision: DraftProvision): { kind: string | null; label: string } {
  const component = (provision.address?.at(-1) ?? provision.label ?? "").trim();
  // "Third Schedule" is schedule 3; "THE SCHEDULE" is a schedule without a number.
  const named = /^(?:the\s+)?(?:(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+)?(schedule|annex)$/iu.exec(component);
  if (named) return { kind: named[2]!.toLowerCase(), label: named[1] ? ORDINALS[named[1].toLowerCase()]! : "" };
  const match = /^([A-Za-z][A-Za-z-]*)\s+(.+)$/u.exec(component);
  const kind = match ? wordKind(match[1]!) : null;
  return { kind: kind ?? (UNITS.has(provision.kind) ? provision.kind : null), label: bare(kind ? match![2]! : component) };
}

/** Labels compare exactly, so "(a)" and "(A)" stay different levels; unit numbers ignore case ("5A", "5a"). */
function isAnchor(provision: DraftProvision, anchor: { kind: string; number: string | null }): boolean {
  const identity = printedIdentity(provision);
  if (identity.kind !== anchor.kind && provision.kind !== anchor.kind) return false;
  return anchor.number === null || identity.label.toLowerCase() === anchor.number.toLowerCase();
}

function descend(index: TreeIndex, from: DraftProvision, path: string[]): DraftProvision[] {
  let nodes = [from];
  for (const label of path) nodes = nodes.flatMap(node =>
    (index.children.get(node.id) ?? []).filter(child => printedIdentity(child).label === label));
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
 * Level depths from the instrument's own citations, completed by the outline's profile (its levels, outermost
 * first). Where the two disagree neither is used: the word then decides no target, and the conflict is reported.
 */
export function documentLevels(mentions: string[], provisions: DraftProvision[],
  profileLevels: string[]): { depths: LevelDepths; conflicts: string[] } {
  const learned = learnLevels(mentions, provisions);
  const conflicted = new Set(learned.conflicts.map(conflict => /^"([^"]+)"/u.exec(conflict)?.[1]));
  profileLevels.forEach((name, i) => {
    const word = wordKind(name);
    if (!word || !LEVELS.has(word) || conflicted.has(word)) return;
    const shown = learned.depths.get(word);
    if (shown === undefined) learned.depths.set(word, i + 1);
    else if (shown !== i + 1) {
      learned.depths.delete(word);
      learned.conflicts.push(`the outline names "${word}" level ${i + 1}, but the instrument's citations show level ${shown}`);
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
    return container ? descend(index, container, target.path) : [];
  }
  if (anchor && "kind" in anchor) {
    const unit = anchor;
    const units = provisions.filter(provision => isAnchor(provision, unit));
    // "The Schedule" names the instrument's only schedule; with several it is ambiguous.
    return units.flatMap(unit => descend(index, unit, target.path));
  }
  // Relative: the nearest enclosing unit, starting at the mention's own provision, that holds the whole path.
  // With a known level ("paragraph" is level 2), only a container one level above it can hold the item.
  const level = target.levels[0] ? depths.get(target.levels[0]) : undefined;
  for (const container of owner ? ancestry(index, owner) : []) {
    if (level !== undefined && depthBelowUnit(index, container) !== level - 1) continue;
    const found = descend(index, container, target.path);
    if (found.length) return found;
  }
  return [];
}

const integerOf = (value: string) => /^\d+$/u.test(value) ? Number(value) : null;
const letterOf = (value: string) => /^[a-z]$/iu.test(value) ? value.charCodeAt(0) : null;

function resolveRange(range: CitationRange, owner: DraftProvision | null, provisions: DraftProvision[],
  depths: LevelDepths): ResolvedTarget {
  const index = indexOf(provisions);
  const [from] = resolveTarget(range.from, owner, provisions, depths), [to] = resolveTarget(range.to, owner, provisions, depths);
  const ends = { from: range.from.path.at(-1) ?? (range.from.anchor && "number" in range.from.anchor ? range.from.anchor.number ?? "" : ""),
    to: range.to.path.at(-1) ?? (range.to.anchor && "number" in range.to.anchor ? range.to.anchor.number ?? "" : "") };
  const relative = !range.from.anchor || "self" in range.from.anchor;
  const named = range.from.anchor && "kind" in range.from.anchor ? range.from.anchor.kind : "relative";
  if (!from || !to || from.parentId !== to.parentId || from.start > to.start)
    return { hint: range.hint, ids: [], range: { kind: named, ...ends, complete: false }, relative };
  const kind = printedIdentity(from).kind;
  const between = (index.children.get(from.parentId ?? "") ?? []).filter(node => node.start >= from.start &&
    node.start <= to.start && printedIdentity(node).kind === kind);
  // Whole numbers and single letters are checked member by member: "Articles 4 to 6" without Article 5 is
  // incomplete. Dotted numbers ("1798.100 to 1798.199.100") have no fixed members; what is printed between counts.
  const [a, b] = [ends.from, ends.to];
  const step = integerOf(a) !== null && integerOf(b) !== null ? integerOf : letterOf(a) !== null && letterOf(b) !== null ? letterOf : null;
  const complete = !step || (() => {
    const values = between.map(node => step(printedIdentity(node).label));
    const expected = step(b)! - step(a)! + 1;
    return values.length === expected && values.every((value, i) => value === step(a)! + i);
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

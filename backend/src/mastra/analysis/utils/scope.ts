import type { Brief } from "../schemas/brief.js";
import type { ChecklistItem, RuleCard } from "../schemas/rule-card.js";
import type { ScopeDecision, ScopeItem } from "../schemas/ledger.js";
import type { Verdict } from "../schemas/common.js";
import { kbPathTokens, matchCitation, parseCitation } from "./citation.js";

export interface ProposedRule { citation: string; reason: string }
export type TopicResolver = (query: string, kind: "include" | "exclude" | "focus") => RuleCard[];

/** Rules judged in one Assessor call. Siblings under one provision share a batch, at most this many per call. */
export const MAX_BATCH = 8;
/** Rule text (with lead-in and linked provisions) in one Assessor batch. */
export const MAX_BATCH_CHARS = 6_000;
/** A scope bigger than this is cut, with a note, so one request cannot run away with cost. */
export const MAX_SCOPE_ITEMS = 120;

const TOPIC_STOP = new Set(("the and for with from that this into onto over under only skip check rule rules " +
  "provision provisions clause clauses requirement requirements law laws about relating related regarding concerning " +
  "all any not").split(" "));

const stemTerm = (w: string) => (w.length >= 5 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);

function topicTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3 && !TOPIC_STOP.has(w)).map(stemTerm))];
}

/**
 * Matches a topic phrase ("international transfers", "breach notice") to rule cards when no KB hybrid search is wired.
 * `titleOnly` matches only card titles (safe for exclusions, avoiding accidental drops from passing mentions in body text).
 */
export function searchCardsByTopic(cards: RuleCard[], query: string, options: { titleOnly?: boolean; limit?: number } = {}): RuleCard[] {
  const terms = topicTerms(query);
  if (!terms.length) return [];
  const limit = options.limit ?? 25;
  if (options.titleOnly) {
    return cards.filter(c => {
      const title = c.title.toLowerCase();
      return terms.every(t => title.includes(t));
    }).slice(0, limit);
  }
  const need = Math.min(2, terms.length);
  return cards.map(c => {
    const title = c.title.toLowerCase();
    const body = `${title} ${c.text.toLowerCase()} ${c.checklist.map(i => i.description.toLowerCase()).join(" ")}`;
    const matched = terms.filter(t => body.includes(t)).length;
    const titleHits = terms.filter(t => title.includes(t)).length;
    return { c, matched, score: matched * 2 + titleHits };
  }).filter(x => x.matched >= need).sort((a, b) => b.score - a.score).slice(0, limit).map(x => x.c);
}

function addPartnerRules(items: Map<string, ScopeItem>, byId: Map<string, RuleCard>,
  add: (card: RuleCard, group: ScopeItem["group"], reason: string, status?: ScopeItem["status"]) => void) {
  for (const item of [...items.values()]) {
    const card = byId.get(item.ruleId);
    if (!card) continue;
    for (const rel of card.relations) {
      const target = byId.get(rel.targetRuleId);
      if (!target) continue;
      if (rel.kind === "requires") add(target, "triggered", `Needed to judge ${card.citation.label}`);
      if (rel.kind === "any_of") {
        add(target, "triggered", `Alternative to ${card.citation.label}`);
        const group = [card.id, target.id].sort().join("|");
        item.anyOfGroup ??= group; items.get(target.id)!.anyOfGroup ??= group;
      }
    }
  }
}

function dropUncheckable(items: Map<string, ScopeItem>, byId: Map<string, RuleCard>, decision: ScopeDecision) {
  for (const item of [...items.values()]) {
    const card = byId.get(item.ruleId);
    if (card?.tags.checkable === false) {
      items.delete(item.ruleId);
      decision.dropped.push({ ruleId: card.id, citationLabel: card.citation.label,
        reason: "Cannot be checked in a document (it binds a regulator or concerns internal records)" });
    }
  }
}

function finalizeScope(items: Map<string, ScopeItem>, byId: Map<string, RuleCard>, decision: ScopeDecision) {
  let list = [...items.values()].sort((a, b) => {
    const ca = byId.get(a.ruleId), cb = byId.get(b.ruleId);
    return ca && cb ? order(ca, cb) : a.citationLabel.localeCompare(b.citationLabel);
  });
  if (list.length > MAX_SCOPE_ITEMS) {
    decision.notes.push(`The scope had ${list.length} rules; only the first ${MAX_SCOPE_ITEMS} are checked. Narrow the request to check the rest.`);
    for (const cut of list.slice(MAX_SCOPE_ITEMS)) decision.dropped.push({ ruleId: cut.ruleId, citationLabel: cut.citationLabel, reason: "Over the size limit for one check" });
    list = list.slice(0, MAX_SCOPE_ITEMS);
  }
  assignBatches(list, byId);
  decision.items = list;
}

/**
 * Code's correction of the AI's proposed scope. The AI proposes from its legal knowledge; code then:
 * matches each citation (or topic) to KB cards (unknown citations are reported, never invented), adds what the user
 * asked for and what the KB tags say a document of this type must contain, drops what can never be checked in a document
 * and what the user excluded, adds required partner rules, marks focus, and groups siblings into batches.
 */
export function decideScope(input: { regimeId: string; cards: RuleCard[]; proposed: ProposedRule[]; brief: Brief;
  /** The profiled type of every document being checked; a rule required for any of them is added. */
  documentTypes: string[];
  /** Optional topic resolver (uses KB hybrid search when wired, or safe title/keyword match). */
  resolveTopic?: TopicResolver }): ScopeDecision {
  const { regimeId, cards, brief } = input;
  const items = new Map<string, ScopeItem>();
  const decision: ScopeDecision = { regimeId, items: [], dropped: [], unmatched: [], notes: [] };
  const add = (card: RuleCard, group: ScopeItem["group"], reason: string, status: ScopeItem["status"] = "in") => {
    const existing = items.get(card.id);
    if (existing) { if (!existing.reasons.includes(reason)) existing.reasons.push(reason); return; }
    items.set(card.id, { ruleId: card.id, regimeId, citationLabel: card.citation.label, group, status, reasons: [reason],
      focus: false, batchKey: "", anyOfGroup: null });
  };
  const resolveCitation = (citation: string, onMissing: string): RuleCard[] => {
    const found = matchCitation(citation, cards);
    if (!found.length) decision.unmatched.push({ citation, reason: onMissing });
    return found;
  };
  const resolveTopic = (entry: string, kind: "include" | "exclude" | "focus"): RuleCard[] =>
    input.resolveTopic ? input.resolveTopic(entry, kind) : kind === "exclude" ? [] : searchCardsByTopic(cards, entry);

  const explicit = brief.scope.mode === "explicit" && brief.scope.include.length > 0;
  if (brief.scope.mode === "explicit" && !brief.scope.include.length)
    decision.notes.push("The request named no provisions, so the proposed scope was used.");
  const unmatchedTopics: string[] = [];
  for (const entry of brief.scope.include) {
    if (parseCitation(entry).length) {
      for (const card of resolveCitation(entry, "Not found in this law")) add(card, "user", "Requested by the user");
      continue;
    }
    const direct = matchCitation(entry, cards);
    const matched = direct.length ? direct : resolveTopic(entry, "include");
    if (matched.length) {
      for (const card of matched) add(card, "user", `Requested by the user (topic: "${entry}")`);
      if (!direct.length) decision.notes.push(`Matched topic "${entry}" to ${matched.length} provision(s): ${matched.slice(0, 6).map(c => c.citation.label).join(", ")}${matched.length > 6 ? "…" : ""}.`);
    } else unmatchedTopics.push(entry);
  }
  if (!explicit) {
    for (const topic of unmatchedTopics) decision.unmatched.push({ citation: topic, reason: "No provision matched this topic in this law" });
    for (const p of input.proposed) for (const card of resolveCitation(p.citation, "Not found in this law; it was not checked")) add(card, "core", p.reason);
    // KB tags: rules a document of this type must contain, whoever proposed what.
    const types = new Map(input.documentTypes.filter(Boolean).map(t => [t.toLowerCase(), t]));
    if (types.size) for (const card of cards) {
      const type = card.tags.documentTypes.map(t => types.get(t.toLowerCase())).find(Boolean);
      if (card.tags.checkable !== true || !type) continue;
      if (card.tags.triggers) add(card, "triggered", "Required for this document type when its condition applies", "conditional");
      else add(card, "expected", `The KB marks this as required in a ${type}`);
    }
  } else if (unmatchedTopics.length && input.proposed.length) {
    // Explicit topic(s) had no direct text match (e.g. synonyms before hybrid search): accept the specialist's researched citations.
    let addedFromProposal = 0;
    for (const p of input.proposed) {
      for (const card of resolveCitation(p.citation, "Not found in this law; it was not checked")) {
        add(card, "user", p.reason);
        addedFromProposal++;
      }
    }
    if (addedFromProposal) decision.notes.push(`Used the specialist's proposed provisions for topic(s): ${unmatchedTopics.join(", ")}.`);
    else for (const topic of unmatchedTopics) decision.unmatched.push({ citation: topic, reason: "No provision matched this topic in this law" });
  } else {
    for (const topic of unmatchedTopics) decision.unmatched.push({ citation: topic, reason: "No provision matched this topic in this law" });
    if (input.proposed.length) decision.notes.push("Only the provisions the user named were checked.");
  }

  // Partner rules: a requirement that needs another, or alternatives judged together.
  const byId = new Map(cards.map(c => [c.id, c]));
  addPartnerRules(items, byId, add);
  dropUncheckable(items, byId, decision);

  for (const entry of brief.scope.exclude) {
    const matched = parseCitation(entry).length ? matchCitation(entry, cards) : resolveTopic(entry, "exclude");
    if (!matched.length) {
      if (!parseCitation(entry).length) decision.notes.push(`Could not match the exclusion "${entry}" to a provision; nothing was excluded for it.`);
      continue;
    }
    const droppedNow: string[] = [];
    for (const card of matched) if (items.delete(card.id)) {
      const reason = parseCitation(entry).length ? "Excluded by the user" : `Excluded by the user (topic: "${entry}")`;
      decision.dropped.push({ ruleId: card.id, citationLabel: card.citation.label, reason });
      droppedNow.push(card.citation.label);
    }
    if (!parseCitation(entry).length && droppedNow.length)
      decision.notes.push(`Excluded ${droppedNow.length} provision(s) for topic "${entry}": ${droppedNow.slice(0, 6).join(", ")}${droppedNow.length > 6 ? "…" : ""}.`);
  }
  for (const entry of brief.scope.focus) {
    const direct = matchCitation(entry, cards);
    const matched = direct.length || parseCitation(entry).length ? direct : resolveTopic(entry, "focus");
    for (const card of matched) {
      // When the user explicitly named focus provisions alongside include, don't silently drop them from the run.
      if (explicit && !items.has(card.id) && direct.length) {
        add(card, "user", "Requested by the user (focus)");
      }
      const item = items.get(card.id);
      if (item) item.focus = true;
    }
  }

  finalizeScope(items, byId, decision);
  return decision;
}

/**
 * Applies user edits (add, remove, focus — citations or topics) to an already-built scope decision, keeping the same
 * checkable/partner/limit/batching guarantees as `decideScope`.
 */
export function editScopeDecision(input: {
  decision: ScopeDecision;
  cards: RuleCard[];
  add?: string[];
  remove?: string[];
  focus?: string[];
  resolveTopic?: TopicResolver;
}): { decision: ScopeDecision; added: string[]; removed: string[]; focused: string[]; matchedAdd: Set<string>; matchedRemove: Set<string> } {
  const { cards } = input;
  const decision: ScopeDecision = {
    regimeId: input.decision.regimeId,
    items: input.decision.items.map(i => ({ ...i, reasons: [...i.reasons] })),
    dropped: [...input.decision.dropped],
    unmatched: [...input.decision.unmatched],
    notes: [...input.decision.notes],
  };
  const items = new Map(decision.items.map(i => [i.ruleId, i]));
  const byId = new Map(cards.map(c => [c.id, c]));
  const added: string[] = [], removed: string[] = [], focused: string[] = [];
  const matchedAdd = new Set<string>(), matchedRemove = new Set<string>();
  const resolve = (entry: string, kind: "include" | "exclude" | "focus"): RuleCard[] => {
    const direct = matchCitation(entry, cards);
    if (direct.length || parseCitation(entry).length) return direct;
    return input.resolveTopic ? input.resolveTopic(entry, kind) : kind === "exclude" ? searchCardsByTopic(cards, entry, { titleOnly: true }) : searchCardsByTopic(cards, entry);
  };
  const addItem = (card: RuleCard, group: ScopeItem["group"], reason: string, status: ScopeItem["status"] = "in") => {
    const existing = items.get(card.id);
    if (existing) { if (!existing.reasons.includes(reason)) existing.reasons.push(reason); return; }
    items.set(card.id, { ruleId: card.id, regimeId: decision.regimeId, citationLabel: card.citation.label, group, status, reasons: [reason],
      focus: false, batchKey: "", anyOfGroup: null });
    added.push(card.citation.label);
  };

  for (const entry of input.add ?? []) {
    const matched = resolve(entry, "include");
    if (!matched.length) continue;
    matchedAdd.add(entry);
    const reason = parseCitation(entry).length ? "Added by the user" : `Added by the user (topic: "${entry}")`;
    for (const card of matched) addItem(card, "user", reason);
  }
  addPartnerRules(items, byId, addItem);
  dropUncheckable(items, byId, decision);

  for (const entry of input.remove ?? []) {
    const matched = resolve(entry, "exclude");
    if (!matched.length) continue;
    matchedRemove.add(entry);
    const reason = parseCitation(entry).length ? "Excluded by the user" : `Excluded by the user (topic: "${entry}")`;
    for (const card of matched) {
      if (items.delete(card.id)) {
        decision.dropped.push({ ruleId: card.id, citationLabel: card.citation.label, reason });
        removed.push(card.citation.label);
      }
    }
  }
  for (const entry of input.focus ?? []) {
    for (const card of resolve(entry, "focus")) {
      const item = items.get(card.id);
      if (item && !item.focus) { item.focus = true; focused.push(item.citationLabel); }
    }
  }

  finalizeScope(items, byId, decision);
  return { decision, added, removed, focused, matchedAdd, matchedRemove };
}

function order(a: RuleCard, b: RuleCard): number {
  const ta = kbPathTokens(a.citation.path).tokens, tb = kbPathTokens(b.citation.path).tokens;
  for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
    const x = ta[i], y = tb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = Number.parseFloat(x), ny = Number.parseFloat(y);
    const c = !Number.isNaN(nx) && !Number.isNaN(ny) && nx !== ny ? nx - ny : x.localeCompare(y);
    if (c) return c;
  }
  return 0;
}

/** Siblings (same parent provision) are judged together, at most MAX_BATCH per call; alternatives stay together. */
function assignBatches(items: ScopeItem[], byId: Map<string, RuleCard>): void {
  const parentKey = (item: ScopeItem) => {
    if (item.regimeId === "criteria" || item.regimeId.startsWith("playbook:")) return item.regimeId;
    const card = byId.get(item.ruleId);
    if (!card) return item.regimeId;
    const tokens = kbPathTokens(card.citation.path).tokens;
    return `${item.regimeId}:${(tokens.length > 1 ? tokens.slice(0, -1) : tokens).join("/")}`;
  };
  // A batch closes at MAX_BATCH rules or MAX_BATCH_CHARS of rule text, whichever comes first: eight long paragraphs in
  // one call is where the model starts returning empty answers. Alternatives (anyOf) always stay together.
  const open = new Map<string, { batch: number; count: number; chars: number }>();
  const size = (item: ScopeItem) => {
    const card = byId.get(item.ruleId);
    return card ? card.text.length + (card.parentText?.length ?? 0) + card.linked.reduce((n, l) => n + l.text.length, 0) : 0;
  };
  for (const item of items) {
    const base = item.anyOfGroup ? `${item.regimeId}:any:${item.anyOfGroup}` : parentKey(item);
    const chars = size(item);
    const current = open.get(base) ?? { batch: 1, count: 0, chars: 0 };
    if (current.count >= MAX_BATCH || (!item.anyOfGroup && current.count > 0 && current.chars + chars > MAX_BATCH_CHARS))
      Object.assign(current, { batch: current.batch + 1, count: 0, chars: 0 });
    current.count++; current.chars += chars;
    open.set(base, current);
    item.batchKey = `${base}#${current.batch}`;
  }
}

/** A law card without a reviewed checklist is judged as one item: does the document give effect to the text. */
export function checklistOf(card: RuleCard): ChecklistItem[] {
  if (card.checklist.length) return card.checklist;
  return [{ id: `${card.id}#text`, kind: "mandatory", traps: [], proofGuidance: null,
    description: card.source === "playbook"
      ? `The document meets the company's preferred position on "${card.title}" (say which position it matches)`
      : card.source === "law" ? `The document gives effect to ${card.citation.label} as written`
      : `The document meets this requirement: ${card.title}` }];
}

/** One verdict for a rule from its checklist items. Unclear beats a guess; one missing item makes it partial. */
export function aggregate(statuses: Verdict[]): Verdict {
  if (!statuses.length) return "needs_review";
  if (statuses.every(s => s === "not_applicable")) return "not_applicable";
  const relevant = statuses.filter(s => s !== "not_applicable");
  if (relevant.every(s => s === "met")) return "met";
  if (relevant.every(s => s === "not_met")) return "not_met";
  if (relevant.includes("needs_review") && !relevant.includes("met") && !relevant.includes("partial")) return "needs_review";
  return "partial";
}

import { z } from "zod";
import { LOCATOR_PROMPT } from "../prompts/locator.js";
import { LocatorOutputSchema } from "../schemas/assessment.js";
import type { LocatorOutput } from "../schemas/assessment.js";
import type { AnalysisDocument } from "../schemas/document.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { assessGroup, callForJson, verifyGroup } from "./assess.js";
import type { CheckedElement, ModelCall, ReadingContext, RequestContext } from "./assess.js";
import { buildEvidencePack } from "./evidence.js";
import { findSection, renderBlocks, wrapUntrusted } from "./render.js";
import { checklistOf } from "./scope.js";

/**
 * Long documents (readingMode "windowed"). One Locator pass per window finds where each checklist item is dealt
 * with, for every item in scope at once, so the cost grows with document length, not with the number of rules.
 * Each Assessor call then reads an evidence pack built from those places, not the whole document.
 */

export interface LocatedEvidence {
  /** itemId → block ids, for items already located (an empty list means "looked, found nothing"). */
  items: Map<string, string[]>;
  /** itemId → windows whose Locator call failed for it: "found nothing" cannot be trusted for these. */
  failedWindows: Map<string, number[]>;
}

export interface LocatorItem { id: string; description: string; citation: string }

export function locatorItems(cards: RuleCard[]): LocatorItem[] {
  return cards.flatMap(card => checklistOf(card).map(item => ({ id: item.id, description: item.description, citation: card.citation.label })));
}

type Usage = { calls: number; inputTokens: number; outputTokens: number };
const locatorSchema = z.toJSONSchema(LocatorOutputSchema) as Record<string, unknown>;
const LOCATOR_CONCURRENCY = 4;
/** Evidence pack sizes, in characters (about 4 per token). */
/** Read at call time so an evaluation can shrink the pack (ANALYSIS_PACK_CHARACTERS) to test the long-document route on a short file. */
const subjectPack = () => Number(process.env.ANALYSIS_PACK_CHARACTERS ?? 60_000);
const referencePack = () => Math.round(subjectPack() / 2);

/** Locates the items not yet located in `evidence` (mutated). A failed window is recorded, never retried forever. */
export async function locate(call: ModelCall, doc: AnalysisDocument, items: LocatorItem[], evidence: LocatedEvidence): Promise<Usage> {
  const todo = items.filter(i => !evidence.items.has(i.id));
  const usage: Usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  if (!todo.length || !doc.windows.length) return usage;
  for (const item of todo) evidence.items.set(item.id, []);
  const list = todo.map(i => `- [${i.id}] ${i.description} (${i.citation})`).join("\n");
  const run = async (window: AnalysisDocument["windows"][number]) => {
    const ids = doc.blocks.filter(b => b.kind !== "furniture" && b.start >= window.start && b.end <= window.end).map(b => b.id);
    const inWindow = new Set(ids);
    try {
      const { output, usage: u } = await callForJson<LocatorOutput>(call, { system: LOCATOR_PROMPT, schema: locatorSchema,
        prompt: `# Checklist items\n${list}\n\n# Excerpt ${window.index + 1} of ${doc.windows.length}\n${wrapUntrusted(doc, renderBlocks(doc, ids))}` },
      LocatorOutputSchema);
      usage.calls++; usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens;
      for (const hit of output.items) {
        const found = evidence.items.get(hit.itemId);
        // Ids outside this window, or for items not asked, are ignored: the model cannot point anywhere else.
        if (!found || !todo.some(t => t.id === hit.itemId)) continue;
        for (const id of hit.blockIds) if (inWindow.has(id) && !found.includes(id)) found.push(id);
      }
    } catch {
      usage.calls++;
      for (const item of todo) evidence.failedWindows.set(item.id, [...(evidence.failedWindows.get(item.id) ?? []), window.index]);
    }
  };
  for (let i = 0; i < doc.windows.length; i += LOCATOR_CONCURRENCY) await Promise.all(doc.windows.slice(i, i + LOCATOR_CONCURRENCY).map(run));
  return usage;
}

const STOP = new Set(("the and for with that this from such any all are its their which shall must may will not where when " +
  "other than into under upon each been have has had more less only also within without about".split(" ")));

/** Word stems of an item, cut to 6 letters so "instruct" finds instructions/instructed. */
function stems(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 4 && !STOP.has(w)).map(w => w.slice(0, 6)))];
}

/**
 * Safety net for a Locator that overlooked oddly worded text: blocks NOT shown that share at least two distinctive
 * words with the item (words found in under 15% of the document's blocks, so "processor" in a DPA does not count).
 */
export function missedBlocks(doc: AnalysisDocument, description: string, shown: Set<string>, max = 12): string[] {
  const blocks = doc.blocks.filter(b => b.kind !== "furniture");
  const texts = new Map(blocks.map(b => [b.id, doc.text.slice(b.start, b.end).toLowerCase()]));
  const terms = stems(description);
  const share = (t: string) => blocks.filter(b => texts.get(b.id)!.includes(t)).length / Math.max(1, blocks.length);
  const distinctive = terms.filter(t => { const s = share(t); return s > 0 && s < 0.15; });
  if (!distinctive.length) return [];
  const need = Math.min(2, distinctive.length);
  return blocks.filter(b => !shown.has(b.id))
    .map(b => ({ id: b.id, n: distinctive.filter(t => texts.get(b.id)!.includes(t)).length }))
    .filter(x => x.n >= need).sort((a, b) => b.n - a.n).slice(0, max).map(x => x.id);
}

export interface ReadingInput {
  call: ModelCall;
  cards: RuleCard[];
  subject: AnalysisDocument;
  references: AnalysisDocument[];
  unavailable: { url: string; reason: string }[];
  /** Located evidence per document id; filled by locate() before this is called. */
  evidence: Map<string, LocatedEvidence>;
  note?: string;
  /** What the user asked for beyond the rules: side, facts, strictness, focus, the sections to check. */
  request?: RequestContext;
  /** Run the independent second check on gaps (not_met, repaired quotes; partial too when strict). */
  verify?: boolean;
}

type Pack = ReturnType<typeof buildEvidencePack> & { kind: "located" | "sections" };

function packFor(doc: AnalysisDocument, ids: string[], evidence: LocatedEvidence | undefined, maxCharacters: number, extra: string[] = []): Pack {
  const seeds = [...new Set([...ids.flatMap(id => evidence?.items.get(id) ?? []), ...extra])];
  return { ...buildEvidencePack(doc, seeds, maxCharacters), kind: "located" };
}

/**
 * "Check only section 9": the named sections whole, with the definitions they use and the clauses they point to.
 * Unknown refs are returned so the caller can report them; never guessed.
 */
export function sectionExcerpt(doc: AnalysisDocument, refs: string[]): { pack: Pack | null; unknown: string[] } {
  const unknown: string[] = [];
  const seeds: string[] = [];
  for (const ref of refs) {
    const section = findSection(doc, ref);
    if (!section) { unknown.push(ref); continue; }
    seeds.push(...doc.blocks.filter(b => b.kind !== "furniture" && b.start >= section.start && b.end <= section.end).map(b => b.id));
  }
  return { pack: seeds.length ? { ...buildEvidencePack(doc, seeds, Number.MAX_SAFE_INTEGER), kind: "sections" } : null, unknown };
}

/**
 * Assesses one batch against one subject document, reading long documents through evidence packs.
 * Guard against false gaps in long documents: an item judged not_met is looked for again by word search in the parts
 * not shown; if candidates exist, one more Assessor call reads them. An item whose search could not run in full
 * (a failed Locator window) cannot end as not_met. When the user limited the check to some sections, the Assessor
 * reads exactly those (with their definitions and cross-references), whatever the document's length.
 */
export async function assessWithReading(input: ReadingInput): Promise<AssessResult> {
  const { cards, subject } = input;
  const itemIds = cards.flatMap(c => checklistOf(c).map(i => i.id));
  if (input.request?.sections?.length) {
    const { pack } = sectionExcerpt(subject, input.request.sections);
    if (!pack) throw new Error(`None of the sections ${input.request.sections.join(", ")} was found in ${subject.name}`);
    return assessPart(input, pack);
  }
  const windowed = subject.readingMode === "windowed";
  const pack = windowed ? packFor(subject, itemIds, input.evidence.get(subject.id), subjectPack()) : null;
  // A batch whose evidence does not fit is split, so each part gets its own whole pack. Without this the Assessor is
  // told material is missing and can only answer needs_review (live gate 2026-11-30: 7 of 8 rules in one batch).
  // One rule whose own evidence does not fit stays whole; the omitted material is then named in its prompt.
  // "Does not fit" = something was left out, or located clauses were forced in past the budget (the pack always
  // includes located blocks, so it can overrun silently). The halves are independent, so they run at the same time.
  if (pack && (pack.omitted.length || pack.characters > subjectPack()) && cards.length > 1) {
    const half = Math.ceil(cards.length / 2);
    const parts = await Promise.all([assessWithReading({ ...input, cards: cards.slice(0, half) }), assessWithReading({ ...input, cards: cards.slice(half) })]);
    const elements = parts.flatMap(p => p.elements);
    return { elements: itemIds.map(id => elements.find(e => e.elementId === id)!).filter(Boolean),
      usage: parts.reduce((u, p) => ({ calls: u.calls + p.usage.calls, inputTokens: u.inputTokens + p.usage.inputTokens,
        outputTokens: u.outputTokens + p.usage.outputTokens }), { calls: 0, inputTokens: 0, outputTokens: 0 }),
      secondLook: parts.some(p => p.secondLook), verified: parts.reduce((n, p) => n + p.verified, 0), parts: parts.reduce((n, p) => n + p.parts, 0) };
  }
  return assessPart(input, pack);
}

export interface AssessResult { elements: CheckedElement[]; usage: Usage; secondLook: boolean;
  /** Items the independent second check looked at. */ verified: number;
  /** Assessor groups the batch was split into. */ parts: number }

async function assessPart(input: ReadingInput, pack: Pack | null): Promise<AssessResult> {
  const { call, cards, subject } = input;
  const usage: Usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
  const add = (u: { inputTokens: number; outputTokens: number }) => { usage.calls++; usage.inputTokens += u.inputTokens; usage.outputTokens += u.outputTokens; };
  const itemIds = cards.flatMap(c => checklistOf(c).map(i => i.id));
  const references: NonNullable<ReadingContext["references"]> = input.references.map(doc => doc.readingMode === "full" ? { doc }
    : { doc, blockIds: packFor(doc, itemIds, input.evidence.get(doc.id), referencePack()).blockIds });
  const located = pack?.kind === "located";
  const context = (p: Pack | null): ReadingContext => ({ references, unavailable: input.unavailable,
    ...(input.request ? { request: input.request } : {}),
    ...(p ? { excerpt: { blockIds: p.blockIds, omitted: p.omitted, kind: p.kind } } : {}) });

  const first = await assessGroup(call, cards, subject, input.note, context(pack));
  add(first.usage);
  let elements = first.elements;

  // An item answered with no reasoning (or not at all) is a failed answer, usually from a batch of long rules. Ask
  // again once for those rules only, in halves, before it can become "needs review" (live runs 2026-12-01: 2 of 5).
  const blankIds = new Set(elements.filter(e => e.blank).map(e => e.elementId));
  if (blankIds.size) {
    const blankCards = cards.filter(c => checklistOf(c).some(i => blankIds.has(i.id)));
    const half = Math.ceil(blankCards.length / 2);
    const groups = blankCards.length > 1 ? [blankCards.slice(0, half), blankCards.slice(half)] : [blankCards];
    const retried = await Promise.all(groups.map(g => assessGroup(call, g, subject, input.note, context(pack)).catch(() => null)));
    for (const r of retried) {
      if (!r) continue;
      add(r.usage);
      elements = elements.map(e => {
        const again = blankIds.has(e.elementId) ? r.elements.find(a => a.elementId === e.elementId) : undefined;
        return again && !again.blank ? again : e;
      });
    }
  }
  let secondLook = false;
  const descriptions = new Map(cards.flatMap(c => checklistOf(c).map(i => [i.id, i.description] as const)));
  /** A wider excerpt for a second reading of some items: their located passages plus word-search candidates not shown. */
  const widerFor = (ids: string[]) => {
    if (!located || !pack) return pack;
    const shown = new Set(pack.blockIds);
    const extra = [...new Set(ids.flatMap(id => missedBlocks(subject, descriptions.get(id) ?? "", shown)))];
    return packFor(subject, itemIds, input.evidence.get(subject.id), Math.round(subjectPack() * 4 / 3), extra);
  };

  if (located && pack) {
    const shown = new Set(pack.blockIds);
    const gaps = elements.filter(e => e.status === "not_met");
    const extra = [...new Set(gaps.flatMap(e => missedBlocks(subject, descriptions.get(e.elementId) ?? "", shown)))];
    if (extra.length) {
      secondLook = true;
      const gapIds = new Set(gaps.map(g => g.elementId));
      const gapCards = cards.filter(c => checklistOf(c).some(i => gapIds.has(i.id)));
      try {
        const again = await assessGroup(call, gapCards, subject,
          "Second look: some items were judged not met. The excerpt now also includes passages found by a word search that the first excerpt did not show.",
          context(widerFor([...gapIds])));
        add(again.usage);
        elements = elements.map(e => gapIds.has(e.elementId) ? again.elements.find(a => a.elementId === e.elementId) ?? e : e);
      } catch {
        elements = elements.map(e => gapIds.has(e.elementId) ? { ...e, status: "needs_review",
          reasoning: `${e.reasoning} [Possible evidence elsewhere in this long document could not be re-checked, so this needs review.]` } : e);
      }
    }
    const failed = input.evidence.get(subject.id)?.failedWindows;
    elements = elements.map(e => e.status === "not_met" && failed?.get(e.elementId)?.length ? { ...e, status: "needs_review",
      reasoning: `${e.reasoning} [Part of this long document could not be searched for this item (excerpt ${failed.get(e.elementId)!.map(w => w + 1).join(", ")}), so "not met" cannot be confirmed.]` } : e);
  }

  let verified = 0;
  if (input.verify) {
    const strict = input.request?.strictness === "strict";
    // A shortfall on a requirement that does not ask the document for content (an option, a rule that applies by law,
    // a public body's power, a party's own conduct) is a likely misreading, so a second lawyer looks at it too.
    const notContent = (e: CheckedElement) => !!e.asks && e.asks !== "content" && (e.status === "not_met" || e.status === "partial");
    const chosen = elements.filter(e => e.status === "not_met" || e.rejectedQuotes.length > 0 || (strict && e.status === "partial") ||
      notContent(e) || turnsOnPermission(e));
    if (chosen.length) {
      verified = chosen.length;
      const ids = new Set(chosen.map(e => e.elementId));
      const chosenCards = cards.filter(c => checklistOf(c).some(i => ids.has(i.id)));
      try {
        const second = await verifyGroup(call, chosenCards, subject, chosen, context(widerFor([...ids])));
        add(second.usage);
        elements = elements.map(e => {
          const v = second.elements.find(x => x.elementId === e.elementId);
          if (!ids.has(e.elementId) || !v) return e;
          if (v.agree) return { ...e, verification: { agree: true, status: v.statedStatus, note: v.reasoning } };
          // Two readings disagree: shown as needs review with both views, never silently resolved either way.
          const quotes = [...e.quotes, ...v.quotes.filter(q => !e.quotes.some(o => o.docId === q.docId && o.start === q.start))];
          return { ...e, status: "needs_review", quotes, verification: { agree: false, status: v.statedStatus, note: v.reasoning },
            reasoning: `${e.reasoning} [A second, independent check disagreed (${v.statedStatus}): ${v.reasoning}]` };
        });
      } catch {
        elements = elements.map(e => ids.has(e.elementId) ? { ...e, reasoning: `${e.reasoning} [The independent second check could not run.]` } : e);
      }
    }
  }
  return { elements, usage, secondLook, verified, parts: 1 };
}

/**
 * Tier 1-I (live 2026-12-02: "permits use with consent" when the consent applied to disclosure only). A met or partial
 * result whose reasoning rests on what a clause permits, allows or makes subject to consent is a reading that is easy to
 * get wrong (which act the permission covers, who gives it), so the independent check reads it too. Costs a little more
 * per check; not_met results were already checked.
 */
const PERMISSION = /\b(permit(s|ted|ting)?|allow(s|ed|ing)?|authori[sz](e|es|ed|ing|ation)|consent|prior (written )?approval|entitled to|at (its|their) (sole )?discretion)\b/i;
export function turnsOnPermission(e: Pick<CheckedElement, "status" | "reasoning">): boolean {
  return (e.status === "met" || e.status === "partial") && PERMISSION.test(e.reasoning);
}

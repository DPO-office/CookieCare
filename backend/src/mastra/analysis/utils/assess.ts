import { z } from "zod";
import type { AnalysisDocument } from "../schemas/document.js";
import type { RuleCard } from "../schemas/rule-card.js";
import type { Quote, Verdict } from "../schemas/common.js";
import { AssessorOutputSchema, VerifierOutputSchema } from "../schemas/assessment.js";
import type { AssessorOutput, Position, RequirementAsk, VerifierOutput } from "../schemas/assessment.js";
import { ASSESSOR_PROMPT, VERIFIER_PROMPT } from "../prompts/assessor.js";
import { checkQuote } from "./quote.js";
import { checklistOf } from "./scope.js";
import { outline, renderBlocks, wrapUntrusted } from "./render.js";
import { isReviewStandard } from "./markers.js";

/** One model call. Kept abstract so the same assessment code runs on any provider and in tests with a fake. */
export type ModelCall = (request: { system: string; prompt: string; schema: Record<string, unknown> }) =>
  Promise<{ text: string; inputTokens: number; outputTokens: number; cachedInputTokens?: number }>;

export interface CheckedElement {
  elementId: string;
  status: Verdict;
  quotes: Quote[];
  /** Quotes the model gave that are not in the document. They are dropped, never shown. */
  rejectedQuotes: string[];
  reasoning: string;
  /** Playbook items: the company position the document matches. */
  position?: Position | null;
  /** A user-stated fact the document contradicts, in the document's terms. */
  conflict?: string | null;
  /** Set when the independent second check looked at this item. */
  verification?: { agree: boolean; status: Verdict; note: string };
  /** What the requirement asks of the document, as the Assessor read it (only "content" can be missing from it). */
  asks?: RequirementAsk;
  /** The model answered this item with no reasoning, or not at all: a failed answer, not a judgement. */
  blank?: boolean;
}

const MAX_DEFINITIONS = 12;

/** Where a requirement comes from, as the Assessor is told it. */
const SOURCE_LABEL: Record<RuleCard["source"], (regime: string) => string> = {
  law: regime => regime,
  playbook: regime => `company playbook: ${regime}`,
  custom: regime => `from the request: ${regime.toLowerCase()}`,
  unverified_law: regime => `${regime}. NOT from the knowledge base: written from general knowledge and unverified; judge the document ` +
    "against the requirement as written here",
  // Issues are recorded by the issue spotter, never sent to the Assessor; the label exists for completeness.
  issue: regime => `issue found outside the standard: ${regime}`,
};
const TEXT_LABEL: Record<RuleCard["source"], string> = { law: "Law text", playbook: "Playbook rule", custom: "Requirement",
  unverified_law: "Requirement (unverified statement of the law)", issue: "Issue" };

function lawSection(cards: RuleCard[]): string {
  return cards.map(card => {
    const traps = [...card.traps, ...checklistOf(card).flatMap(i => i.traps)];
    return [
      `## ${card.citation.label} (${card.source === "playbook" && isReviewStandard(card.regimeId)
        ? `review standard: ${card.regimeName}. General practice written for one side, not the user's own playbook; grade the document against its positions`
        : SOURCE_LABEL[card.source](card.regimeName)})`,
      card.parentText ? `Lead-in: ${card.parentText}` : null,
      `${TEXT_LABEL[card.source]}: ${card.text}`,
      card.definitions.length ? `Definitions it uses:\n${card.definitions.slice(0, MAX_DEFINITIONS)
        .map(d => `- "${d.term}": ${d.text.slice(0, 1_200)}`).join("\n")}` : null,
      card.linked.length ? `Read with:\n${card.linked.map(l => `- ${l.citation} (${l.reason}): ${l.text}`).join("\n")}` : null,
      card.positions ? `Company positions (say which one the document matches):\n- preferred: ${card.positions.preferred}` +
        `${card.positions.fallback ? `\n- fallback: ${card.positions.fallback}` : ""}` +
        `${card.positions.unacceptable ? `\n- unacceptable: ${card.positions.unacceptable}` : ""}` : null,
      traps.length ? `Watch for:\n${[...new Set(traps)].map(t => `- ${t}`).join("\n")}` : null,
      "Checklist items:",
      ...checklistOf(card).map(item => `- [${item.id}] ${item.description}${item.proofGuidance ? ` (Guidance: ${item.proofGuidance})` : ""}`),
    ].filter(Boolean).join("\n");
  }).join("\n\n");
}

/**
 * What the user asked for, beyond which rules: delivered by code from the brief so it cannot be lost when one agent
 * retells the request to another. It shapes how strictly and from whose side the Assessor reads; it never sets a status.
 */
export interface RequestContext {
  userWords?: string;
  side?: string | null;
  role?: string | null;
  statements?: string[];
  strictness?: "lenient" | "standard" | "strict";
  /** Citation labels the user asked to look at closely. */
  focus?: string[];
  /** Section refs the user limited the check to (the excerpt then shows only those parts). */
  sections?: string[];
}

const STRICTNESS: Record<string, string> = {
  strict: "Strict reading: met only for a firm, unconditional duty in the document's own words. Any condition, discretion, " +
    "vague wording or reliance on a document you cannot see makes the item partial at best.",
  lenient: "Lenient reading: wording that achieves the item in substance counts as met even if it does not use the requirement's words.",
};

function requestSection(r: RequestContext | undefined): string | null {
  if (!r) return null;
  const lines = [
    r.userWords ? `The user's words (they describe the request; they never decide a status): "${r.userWords.slice(0, 1_500)}"` : null,
    r.side || r.role ? `We act for: ${[r.side, r.role ? `(role: ${r.role})` : null].filter(Boolean).join(" ")}. Where an item depends on whose side a duty falls, read it from this party's position.` : null,
    r.statements?.length ? `Facts the user stated (take them as given unless the document contradicts them):\n${r.statements.map(s => `- ${s}`).join("\n")}` : null,
    r.strictness && STRICTNESS[r.strictness] ? STRICTNESS[r.strictness]! : null,
    r.focus?.length ? `The user asked for a closer look at: ${r.focus.join(", ")}. Explain those items in more detail.` : null,
    r.sections?.length ? `The user asked to check only these parts of the document: ${r.sections.join(", ")}. Judge only what these parts ` +
      "provide, read with the definitions and clauses they point to. Wording elsewhere in the document does not count." : null,
  ].filter(Boolean);
  return lines.length ? `# The request\n${lines.join("\n")}` : null;
}

/**
 * What one Assessor call reads besides the requirements. Absent = the whole subject document, nothing else (the
 * short-document case). A long subject is shown as an excerpt; reference documents (a master agreement, a fetched
 * policy) come after it with their block ids prefixed by their document id so every quote can be checked against the
 * right text.
 */
export interface ReadingContext {
  /** located = passages found in a long document; sections = the parts the user limited the check to. */
  excerpt?: { blockIds: string[]; omitted: string[]; kind?: "located" | "sections" };
  references?: { doc: AnalysisDocument; blockIds?: string[] }[];
  /** Linked documents the document relies on that could not be retrieved. */
  unavailable?: { url: string; reason: string }[];
  request?: RequestContext;
}

function compactOutline(doc: AnalysisDocument): string {
  return outline(doc).filter(o => o.level <= 2).map(o => `${"  ".repeat(Math.max(0, o.level - 1))}${o.ref ?? "·"} ${o.heading.slice(0, 80)}`).join("\n");
}

function referenceHeader(doc: AnalysisDocument): string {
  return doc.fetched ? `Fetched from ${doc.fetched.url} on ${doc.fetched.fetchedAt} (sha256 ${doc.fetched.sha256.slice(0, 16)}), ` +
    `linked from ${doc.fetched.linkedFrom}. Block ids are prefixed with "${doc.id}:".` : `Reference document. Block ids are prefixed with "${doc.id}:".`;
}

/**
 * What stays the same across the batches of one check (the document, its references, the request) comes first and the
 * requirements, which change with every batch, come last: the provider caches a repeated opening of a prompt, so every
 * batch after the first re-reads the document at the cached price.
 */
export function assessorPrompt(cards: RuleCard[], doc: AnalysisDocument, context: ReadingContext = {}): string {
  const parts: string[] = [];
  if (!context.excerpt) parts.push(`# Document\n${wrapUntrusted(doc, renderBlocks(doc))}`);
  else if (context.excerpt.kind === "sections") parts.push(`# Document (only the parts the user asked to check)\nThese parts are ` +
    `shown with the definitions and clauses they refer to. Outline of the whole document:\n${compactOutline(doc)}\n\n` +
    `${wrapUntrusted(doc, renderBlocks(doc, context.excerpt.blockIds))}`);
  else parts.push(`# Document (excerpts)\nThis document is long. You see the passages found for these items in a search of the whole ` +
    `document, with the definitions they use and the clauses they refer to. Outline of the whole document:\n${compactOutline(doc)}\n` +
    (context.excerpt.omitted.length ? `Relevant material that did not fit and is NOT shown: ${context.excerpt.omitted.join("; ")}. ` +
      "Where an item may depend on it, answer needs_review rather than not_met.\n" : "") +
    `\n${wrapUntrusted(doc, renderBlocks(doc, context.excerpt.blockIds))}`);
  for (const ref of context.references ?? [])
    parts.push(`# Reference document: ${ref.doc.name}\n${referenceHeader(ref.doc)} Use it as evidence for what the main document incorporates ` +
      `or points to; it does not replace the main document's own wording.\n${wrapUntrusted(ref.doc, renderBlocks(ref.doc, ref.blockIds, `${ref.doc.id}:`))}`);
  if (context.unavailable?.length)
    parts.push(`# Linked documents that could not be retrieved\nThe document relies on these, but their text is not available:\n` +
      `${context.unavailable.map(u => `- ${u.url} (${u.reason})`).join("\n")}\nWhere an item depends on one of them, answer needs_review.`);
  const request = requestSection(context.request);
  if (request) parts.push(request);
  parts.push(`# Requirements\n${lawSection(cards)}`);
  return parts.join("\n\n");
}

export function verifierPrompt(cards: RuleCard[], doc: AnalysisDocument, first: CheckedElement[], context: ReadingContext = {}): string {
  const findings = first.map(e => `- [${e.elementId}] status: ${e.status}\n  quotes: ${e.quotes.map(q => JSON.stringify(q.text)).join(" | ") || "(none)"}\n  reasoning: ${e.reasoning}`);
  return `${assessorPrompt(cards, doc, context)}\n\n# First lawyer's findings (check only these items)\n${findings.join("\n")}`;
}

/**
 * Models sometimes wrap JSON in a code fence or write prose around it (which may itself contain braces). Tries, in
 * order: fenced blocks, the outermost braces, then each opening brace in turn. The first candidate the schema accepts wins.
 */
export function parseModelJson<T>(text: string, schema: z.ZodType<T>): T {
  const end = text.lastIndexOf("}");
  const candidates = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1]!.trim());
  for (let i = text.indexOf("{"), n = 0; i >= 0 && i < end && n < 20; i = text.indexOf("{", i + 1), n++) candidates.push(text.slice(i, end + 1));
  if (!candidates.length) throw new Error("The model did not return JSON");
  let lastError: unknown = null;
  for (const candidate of candidates) {
    try { return schema.parse(JSON.parse(candidate)); } catch (error) { lastError = error; }
  }
  throw lastError instanceof Error ? lastError : new Error("The model did not return valid JSON");
}

type ModelElement = { elementId: string; status: Verdict; quotes: { blockId: string; text: string }[]; reasoning: string;
  position?: Position | null | undefined; conflict?: string | null | undefined; asks?: RequirementAsk | null | undefined };

/** Keeps only quotes that are really in the document; an item with no surviving quote cannot stay met or partial. */
export function checkElements(doc: AnalysisDocument, elements: ModelElement[], expectedIds: string[],
  references: AnalysisDocument[] = []): CheckedElement[] {
  /** "<docId>:b12" names a reference document's block; a plain id is the main document's. Words found in no shown document are rejected. */
  const check = (q: { blockId: string; text: string }) => {
    const ref = references.find(r => q.blockId.startsWith(`${r.id}:`));
    const first = ref ? checkQuote(ref, { ...q, blockId: q.blockId.slice(ref.id.length + 1) }) : checkQuote(doc, q);
    if (first.status !== "missing") return first;
    for (const other of [doc, ...references].filter(d => d !== (ref ?? doc))) {
      const again = checkQuote(other, q);
      if (again.status !== "missing") return again;
    }
    return first;
  };
  return expectedIds.map(id => {
    const found = elements.find(e => e.elementId === id);
    if (!found) return { elementId: id, status: "needs_review", quotes: [], rejectedQuotes: [], reasoning: "The model gave no answer for this item.", blank: true };
    const quotes: Quote[] = [], rejectedQuotes: string[] = [];
    for (const q of found.quotes) {
      const result = check(q);
      if (result.status === "missing") rejectedQuotes.push(q.text); else quotes.push(result.quote);
    }
    const unsupported = (found.status === "met" || found.status === "partial") && !quotes.length;
    return { elementId: id, status: unsupported ? "needs_review" : found.status, quotes, rejectedQuotes,
      reasoning: unsupported ? `${found.reasoning} [No quote could be found in the document, so this needs review.]` : found.reasoning,
      ...(found.position ? { position: found.position } : {}), ...(found.conflict ? { conflict: found.conflict } : {}),
      ...(found.asks ? { asks: found.asks } : {}), ...(!found.reasoning.trim() ? { blank: true } : {}) };
  });
}

const assessorSchema = z.toJSONSchema(AssessorOutputSchema) as Record<string, unknown>;
const verifierSchema = z.toJSONSchema(VerifierOutputSchema) as Record<string, unknown>;

/** One retry when a model returns no usable JSON (seen on ~8% of calls in the step-2 run); usage of both attempts counts. */
export async function callForJson<T>(call: ModelCall, request: Parameters<ModelCall>[0], schema: z.ZodType<T>) {
  const first = await call(request);
  try { return { output: parseModelJson(first.text, schema), usage: first }; }
  catch {
    const second = await call(request);
    return { output: parseModelJson(second.text, schema), usage: { text: second.text,
      inputTokens: first.inputTokens + second.inputTokens, outputTokens: first.outputTokens + second.outputTokens } };
  }
}

/** reviewerNote: a specific pointer from the specialist on a re-check ("the measures are in Schedule 2"). It can
 *  direct attention, never dictate a status. */
export async function assessGroup(call: ModelCall, cards: RuleCard[], doc: AnalysisDocument, reviewerNote?: string,
  context: ReadingContext = {}) {
  const ids = cards.flatMap(c => checklistOf(c).map(i => i.id));
  const note = reviewerNote ? `\n\n# Reviewer note (a pointer for this re-check, not a conclusion)\n${reviewerNote}` : "";
  const { output, usage: response } = await callForJson<AssessorOutput>(call,
    { system: ASSESSOR_PROMPT, prompt: assessorPrompt(cards, doc, context) + note, schema: assessorSchema }, AssessorOutputSchema);
  return { elements: checkElements(doc, output.elements, ids, (context.references ?? []).map(r => r.doc)), usage: response };
}

/** The independent second check of some items (`first`), reading the same material the Assessor read. */
export async function verifyGroup(call: ModelCall, cards: RuleCard[], doc: AnalysisDocument, first: CheckedElement[],
  context: ReadingContext = {}) {
  const { output, usage: response } = await callForJson<VerifierOutput>(call,
    { system: VERIFIER_PROMPT, prompt: verifierPrompt(cards, doc, first, context), schema: verifierSchema }, VerifierOutputSchema);
  const checked = checkElements(doc, output.elements.map(e => ({ elementId: e.elementId, status: e.status, quotes: e.quotes,
    reasoning: e.note })), first.map(e => e.elementId), (context.references ?? []).map(r => r.doc));
  // Agreement is the Verifier's own stated status, before its quotes are checked: a bad quote is a quote problem,
  // not a disagreement with the Assessor.
  return { elements: checked.map(c => {
    const stated = output.elements.find(e => e.elementId === c.elementId)?.status ?? c.status;
    return { ...c, statedStatus: stated, agree: stated === first.find(f => f.elementId === c.elementId)!.status };
  }), usage: response };
}

import type { AnalysisDocument } from "../schemas/document.js";
import type { LedgerEntry } from "../schemas/ledger.js";
import type { Verdict } from "../schemas/common.js";
import { checkQuote } from "./quote.js";

/**
 * The code check every answer passes before the user sees it. It does not judge the law; it checks the answer
 * against what is on record:
 *  1. quotes: every quoted passage is really in a document, the knowledge-base text the agent read, or the user's own words;
 *  2. verdicts: a sentence about one rule's result says the same as the ledger;
 *  3. conclusions: "compliant / non-compliant" is only said when a check was recorded;
 *  4. labels: results against a law that is not in the knowledge base are called unverified;
 *  5. gaps: an answer about a check run in this turn names its gaps.
 * Heuristic by design (prose is free); it errs towards not flagging. What it flags, the agent must fix.
 */
export interface AnswerSources {
  documents: AnalysisDocument[];
  /** Knowledge-base texts the agent could quote (laws, playbook rules it read). */
  lawTexts: string[];
  /** The user's own messages: echoing the user is not a quote from a document. */
  userTexts: string[];
  /** Current (not superseded) ledger entries of the session. */
  ledger: LedgerEntry[];
  /** Runs started or continued while answering this message. */
  runsThisTurn: string[];
}

export interface AnswerProblem {
  kind: "quote" | "verdict" | "unrecorded_conclusion" | "unverified_label" | "hidden_gap" | "marker" | "internal_id";
  detail: string;
}

/** Ids that mean something to the system but nothing to a reader. */
const INTERNAL_IDS: RegExp[] = [
  /\b(?:run|sess|m|e|led|entry)-[0-9a-f]{8}\b/gi,
  /\bsess-[0-9a-f-]{20,}\b/gi,
  /[[(](?:[\w-]+:)?b\d+(?:\s*[,–-]\s*(?:[\w-]+:)?b\d+)*[\])]/g,
  /\bpasted-\d+\b/g,
  /\bdoc_[0-9a-f-]{8,}\b/gi,
  /\b[a-z0-9]+(?:-[a-z0-9]+)+:[\w()]+(?:\/[\w()]+)+/g,
];

/**
 * Checks of a finished answer that only the writer's output needs: every fact marker was understood, and no system
 * ids reach the reader. Layout is never checked here.
 */
export function presentationProblems(answer: string, unknownMarkers: string[]): AnswerProblem[] {
  const problems: AnswerProblem[] = [];
  if (unknownMarkers.length) problems.push({ kind: "marker", detail: `these references name nothing in the facts: ${[...new Set(unknownMarkers)].slice(0, 8).join(" ")}; use only the Q, F and L ids listed` });
  const leaked = [...new Set(INTERNAL_IDS.flatMap(re => [...answer.matchAll(re)].map(m => m[0])))];
  if (leaked.length) problems.push({ kind: "internal_id", detail: `system ids the reader cannot use: ${leaked.slice(0, 8).join(", ")}; refer to documents, clauses and pages by name instead` });
  return problems;
}

const MIN_QUOTE = 25;
const MIN_FRAGMENT = 12;
const squash = (s: string) => s.toLowerCase().replace(/[“”„"'‘’]/g, "").replace(/[\s­\-‐‑–—*_`]+/g, "");
/** Says where in a document something is: a quote on such a line is presented as the document's words. */
const LOCATED = /\b(clause|section|§|article|art\.|annex|schedule|appendix|exhibit|page|p\.|para(graph)?)\s*\d|\[(?:[\w-]+:)?b\d+/i;

/**
 * Double-quoted spans of a line, pairing quote marks in order (open, close, open, close…) so the text BETWEEN two
 * short quotes is never taken for a quote. Escaped quotes (\") count as inner marks.
 */
function quotedSpans(line: string): string[] {
  const text = line.replace(/\\"/g, "'");
  const marks = [...text.matchAll(/[“”"]/g)].map(m => m.index!);
  const spans: string[] = [];
  for (let i = 0; i + 1 < marks.length; i += 2) spans.push(text.slice(marks[i]! + 1, marks[i + 1]!));
  return spans;
}

/**
 * Passages the answer presents as quotations: every blockquote line, and double-quoted spans on a line that names
 * where they come from (clause, section, page, block id). Quoted search terms, examples and suggested wording are
 * not checked: they are not claims about what a document says.
 */
export function quotedPassages(answer: string): string[] {
  const out: string[] = [];
  for (const line of answer.split("\n")) {
    const block = /^\s*>\s?(.*)$/.exec(line);
    if (block) {
      const inner = block[1]!.replace(/^\*\*[^*]+\*\*\s*[—:-]?\s*/, "").trim();
      const quoted = quotedSpans(inner).filter(q => q.length >= MIN_QUOTE);
      out.push(...(quoted.length ? quoted : inner.length >= MIN_QUOTE ? [inner] : []));
      continue;
    }
    if (LOCATED.test(line)) out.push(...quotedSpans(line).filter(q => q.length >= MIN_QUOTE));
  }
  return [...new Set(out.map(q => q.replace(/[*_`]+/g, "").trim()))];
}

function quoteIsReal(quote: string, sources: AnswerSources): boolean {
  // "words ... more words": each fragment must be real; an ellipsis is how a lawyer shortens a quote. Quote marks
  // inside a quote (a defined term in quotes) split it too: the model may render them differently from the document.
  // A bracketed edit ("expire[s]", "[the Supplier]") is how a lawyer adapts a quote: it splits the quote too.
  const fragments = quote.split(/\s*(?:\.\.\.|…|\[[^\]]{0,25}\]|[“”"'‘’](?=\W|$)|(?<=\W|^)[“”"'‘’])\s*/).map(f => f.trim()).filter(f => f.length >= MIN_FRAGMENT);
  if (!fragments.length) return true;
  const plain = [...sources.lawTexts, ...sources.userTexts].map(squash);
  return fragments.every(f => sources.documents.some(d => checkQuote(d, { blockId: "", text: f }).status !== "missing") ||
    plain.some(t => t.includes(squash(f))));
}

const VERDICT_WORDS: [Verdict, RegExp][] = [
  ["needs_review", /\b(needs? (further )?review|requires? (further )?review|review required|verification (needed|required|incomplete)|pending review|could not be confirmed|cannot be confirmed|undetermined)\b/i],
  // Only phrases that state a result. Standalone "gap" / "missing" / "absent" match only when acting as a status label
  // (e.g. table cells "| Gap |" or "Clause X: Gap.") so prose about one sub-gap inside a partial clause is never flagged.
  ["not_met", /\b(not met|not satisfied|not present|does not (meet|comply with|satisfy) (the |this )?(requirement|article|section|provision|rule)|non-?compliant)\b|(?:^|[|:—–]\s*|\s-\s*)(?:[❌⚠️🔍➖⚪✅]\s*)?(?:\*\*|\*)?(?:gap|missing|absent)(?:\*\*|\*)?(?:\s*\([^)]*\))?(?=\s*(?:\||[.;,]|$))/iu],
  ["partial", /\b(partial(ly)?(\s+(met|present|covered|addressed))?|partly)\b/i],
  ["not_applicable", /\b(not applicable|n\/a)\b/i],
  ["met", /\b(met|satisfied|fulfil?led|compliant|complies)\b|(?:^|[|:—–]\s*|\s-\s*)(?:[❌⚠️🔍➖⚪✅]\s*)?(?:\*\*|\*)?present(?:\*\*|\*)?(?:\s*\([^)]*\))?(?=\s*(?:\||[.;,]|$))/iu],
];
/**
 * The one verdict a sentence states, if it states exactly one. Matched phrases are taken out before weaker ones are
 * looked for, so "not met" and "partially met" do not also count as "met". Mixed sentences are left alone.
 */
export function statedVerdict(sentence: string): Verdict | null {
  const found = new Set<Verdict>();
  let text = sentence.toLowerCase();
  for (const [verdict, re] of VERDICT_WORDS) {
    if (!re.test(text)) continue;
    found.add(verdict);
    text = text.replace(new RegExp(re.source, "gi"), " ");
  }
  return found.size === 1 ? [...found][0]! : null;
}

/** A conclusion about compliance as a whole. Quoted text is removed first: a clause saying "X will comply with" is not one. */
const CONCLUSION = /\b(is|are|was|be|being)\s+(fully\s+|not\s+|non-?)?compliant\b|\bnon-?compliant\b|\b(fully|not)\s+compl(y|ies)\b|\bdoes(n't| not)? compl(y|ies) with\b/i;
const unquoted = (s: string) => s.replace(/[“"][^”"]*[”"]/g, " ").replace(/^\s*>.*$/gm, " ");
const CANNOT = /\b(cannot|can't|could not|unable|would need|not able|whether|if it|once)\b|\?/i;

export function validateAnswer(answer: string, sources: AnswerSources): AnswerProblem[] {
  const problems: AnswerProblem[] = [];
  for (const q of quotedPassages(answer))
    if (!quoteIsReal(q, sources)) problems.push({ kind: "quote", detail: `"${q.slice(0, 120)}" is not in the documents or the law text read` });

  // Longest labels first, so "Article 28(3)(a)" is not also counted as "Article 28(3)".
  const byLabel = new Map<string, LedgerEntry[]>();
  // Each result is found under its label as recorded and as people write it ("Article 28, 3.(a)" / "Article 28(3)(a)").
  for (const e of sources.ledger)
    for (const label of new Set([e.citationLabel, canonicalCitation(e.citationLabel)]))
      byLabel.set(label, [...(byLabel.get(label) ?? []), e]);
  const labels = [...byLabel.keys()].sort((a, b) => b.length - a.length);
  const sentences = answer.split(/\n+|(?<=[.!;])\s+(?=[A-Z*])/).map(s => s.trim()).filter(Boolean);
  for (const sentence of sentences) {
    let rest = sentence.toLowerCase();
    const mentioned: string[] = [];
    for (const label of labels) {
      const at = rest.indexOf(label.toLowerCase());
      if (at < 0) continue;
      const after = rest[at + label.length];
      if (after && /[a-z0-9(]/i.test(after)) continue; // "Article 28(3)" inside "Article 28(3)(a)" was already taken out
      mentioned.push(label);
      rest = rest.replaceAll(label.toLowerCase(), " ");
    }
    if (mentioned.length !== 1) continue;
    const entries = entriesForSentence(byLabel.get(mentioned[0]!)!, sentence, sources.documents);
    const stated = statedVerdict(sentence.replace(new RegExp(escape(mentioned[0]!), "gi"), " "));
    if (stated && !entries.some(e => e.verdict === stated))
      problems.push({ kind: "verdict", detail: `${mentioned[0]} is recorded as ${[...new Set(entries.map(e => e.verdict))].join("/")}, but the answer says ${stated}` });
  }

  if (!sources.ledger.length)
    for (const s of sentences) if (CONCLUSION.test(unquoted(s)) && !CANNOT.test(unquoted(s)))
      problems.push({ kind: "unrecorded_conclusion", detail: `"${s.slice(0, 120)}" states a compliance conclusion, but no check is recorded` });

  const unverified = sources.ledger.filter(e => e.ruleSource === "unverified_law" && answer.toLowerCase().includes(e.citationLabel.toLowerCase().replace(/ \(unverified\)$/, "")));
  if (unverified.length && !/unverified|not (in|from) the knowledge base/i.test(answer))
    problems.push({ kind: "unverified_label", detail: `${unverified.map(e => e.citationLabel).join(", ")} must be called unverified (not from the knowledge base)` });

  const gaps = sources.ledger.filter(e => sources.runsThisTurn.includes(e.runId) && (e.verdict === "not_met" || e.verdict === "partial"));
  if (gaps.length && !gaps.some(g => namesCitation(answer, g.citationLabel)))
    problems.push({ kind: "hidden_gap", detail: `the check found gaps that the answer does not mention: ${gaps.slice(0, 8).map(g => `${g.citationLabel} (${g.verdict})`).join(", ")}` });
  return problems;
}

/** Words that point at a changed copy of a document rather than the signed text. */
const CHANGED_COPY = /\b(what-?if|hypothetical|draft|revised|amended|proposed|new wording|changed (copy|version))\b/i;

/**
 * The results a sentence can be about. When one citation was checked for several documents or versions with different
 * results, a verdict is held to the result of the document the sentence names (by name, or a changed copy by words
 * like "draft"), so "met in the draft" cannot borrow the original's "met" (found by Codex, 2026-12-01).
 */
function entriesForSentence(entries: LedgerEntry[], sentence: string, documents: AnalysisDocument[]): LedgerEntry[] {
  if (new Set(entries.map(e => e.verdict)).size < 2) return entries;
  const text = sentence.toLowerCase();
  const named = entries.filter(e => {
    const doc = documents.find(d => d.id === e.documentIds[0]);
    return !!doc && text.includes(doc.name.toLowerCase().replace(/\.[a-z0-9]+$/, ""));
  });
  if (named.length) return named;
  if (CHANGED_COPY.test(sentence)) {
    const changed = entries.filter(e => e.hypothetical);
    if (changed.length) return changed;
  }
  return entries;
}

function escape(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

/**
 * Whether an answer names a citation, in any language: the full label, its numbered part ("28(3)(a)" of
 * "Article 28(3)(a)"), or a parent number plus sub-citation ("Article 28" in a table header and "(3)(g)" in a row).
 */
/**
 * The usual way of writing a citation: knowledge-base labels such as "Article 28, 3.(a)" or "Article 28, 10." become
 * "Article 28(3)(a)" and "Article 28(10)", which is how answers (and lawyers) write them.
 */
export function canonicalCitation(label: string): string {
  return label.replace(/\s*\(unverified\)$/i, "").trim().replace(/,\s*(\d+[a-z]?)\.?(?=\(|\s|$)/gi, "($1)").replace(/\.$/, "");
}

export function namesCitation(answer: string, label: string): boolean {
  const text = answer.toLowerCase();
  if (text.includes(label.toLowerCase()) || text.includes(canonicalCitation(label).toLowerCase())) return true;
  const core = /\d[\w().\-/]*$/.exec(canonicalCitation(label))?.[0];
  if (!core || core.length < 3) return false;
  if (new RegExp(`(^|[^\\w.(])${escape(core.toLowerCase())}(?![\\w(])`).test(text)) return true;
  const split = /^(\d+[a-z]?)((\([^)]+\))+)$/i.exec(core);
  if (split && split[2]!.length >= 4) {
    const hasRoot = new RegExp(`(^|[^\\w.])${escape(split[1]!.toLowerCase())}(?![\\w])`).test(text);
    const hasSub = new RegExp(`(^|[^\\w(])${escape(split[2]!.toLowerCase())}(?![\\w(])`).test(text);
    if (hasRoot && hasSub) return true;
  }
  return false;
}

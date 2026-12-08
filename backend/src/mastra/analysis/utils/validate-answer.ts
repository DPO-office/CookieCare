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
  /** What the user asked for that this answer does not deliver (open parts, rule sets a check did not reach). */
  notDone?: string[];
  /** Whole-document searches made while answering this message. */
  searches?: DocumentSearch[];
  /** Citations of the law and playbook text available this turn (rule cards loaded, provisions looked up). */
  lawCitations?: string[];
  /** Documents whose every page the agent read this turn. */
  fullyRead?: string[];
}

/** One search of a whole document (search_document or find_phrases): the words searched and how many places matched. */
export interface DocumentSearch {
  docId: string; terms: string[]; hits: number;
  /** Exact-phrase search (find_phrases): a multi-word phrase not found does not show its topic is absent. */
  exact?: boolean;
}

export interface AnswerProblem {
  kind: "quote" | "verdict" | "unrecorded_conclusion" | "unverified_label" | "hidden_gap" | "hidden_not_done" | "marker" | "internal_id" |
    "format" | "unproven_absence" | "unchecked_citation";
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

// Catch packet labels used as references, without treating "Q1 revenue" or "Schedule F11" as internal IDs.
const BARE_FACT_REFERENCE = /(?<=\b(?:[Ss]ee|[Pp]er|finding|quote|marker)\s+|[([])\b[QFL]\d+\b|\b[QFL]\d+\b(?=\s+(?:covers?|shows?|supports?|records?|confirms?|says?|cites?|establishes)\b)/g;
const DOCUMENT_LABEL = /\b(?:annex|appendix|article|clause|exhibit|form|schedule|section|table)\s+$/i;

/**
 * Checks of a finished answer that only the writer's output needs: every fact marker was understood, and no system
 * ids reach the reader. Layout is never checked here.
 */
export function presentationProblems(answer: string, unknownMarkers: string[]): AnswerProblem[] {
  const problems: AnswerProblem[] = [];
  if (unknownMarkers.length) problems.push({ kind: "marker", detail: `these references name nothing in the facts: ${[...new Set(unknownMarkers)].slice(0, 8).join(" ")}; use only the Q, F and L ids listed` });
  const bareFacts = [...answer.matchAll(BARE_FACT_REFERENCE)]
    .filter(m => !DOCUMENT_LABEL.test(answer.slice(0, m.index))).map(m => m[0]);
  const leaked = [...new Set([...INTERNAL_IDS.flatMap(re => [...answer.matchAll(re)].map(m => m[0])), ...bareFacts])];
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
const CONCLUSION = /\b(is|are|was|be|being)\s+(fully\s+|not\s+|non-?)?compliant\b|\bnon-?compliant\b|\b(fully|not)\s+compl(y|ies)\b|\bdoes(n't| not)? compl(y|ies) with\b|\b(would|does|do|will)(n't| not)\s+(satisfy|meet)\s+(the\s+)?(requirements?|obligations?|article|art\.|section|§|rule|provision|law|regulation)|\bgaps? against\b|\bfails? to (meet|satisfy|comply with)\s+(the\s+)?(requirements?|article|art\.|section|§|rule|provision|law|regulation)/i;
const unquoted = (s: string) => s.replace(/[“"][^”"]*[”"]/g, " ").replace(/^\s*>.*$/gm, " ");
const CANNOT = /\b(cannot|can't|could not|unable|would need|not able|whether|if it|once)\b|\?/i;

export function validateAnswer(full: string, sources: AnswerSources): AnswerProblem[] {
  // A fenced block (an audit trail's JSON, a code sample) is data, not prose: its fields are not quotes or verdicts
  // (Codex 01a2305a: "source_url": "N/A" was read as an unverified quote).
  const answer = full.replace(/^\s*(```|~~~)[^\n]*\n[\s\S]*?\n\s*\1\s*$/gm, " ");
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

  const unchecked = uncheckedCitations(answer, sources);
  if (unchecked.length)
    problems.push({ kind: "unchecked_citation", detail: `${unchecked.slice(0, 6).join("; ")}: not in the law text read for this answer ` +
      "or in a recorded result. Label each one \"(unverified)\" as general knowledge, or leave it out." });

  const unproven = unprovenAbsences(answer, sentences, sources);
  if (unproven.length)
    problems.push({ kind: "unproven_absence", detail: `${unproven.slice(0, 4).map(s => `"${s.slice(0, 140)}"`).join("; ")}: ` +
      `${unproven.length === 1 ? "this says" : "these say"} the document lacks something, but nothing done for this answer shows it ` +
      "(no recorded result and no search of the whole document for it). Narrow each to what was actually read (\"I found no … in " +
      "the sections I read\"), or search the whole document for it first if you can." });

  // Tier 1-D (live 2026-12-02: "ccpa: requested but not checked" was in the trace but not in the answer).
  const hidden = (sources.notDone ?? []).filter(item => !tellsNotDone(answer, item));
  if (hidden.length)
    problems.push({ kind: "hidden_not_done", detail: `the answer must tell the reader what was not done, and why: ${hidden.slice(0, 6).join("; ")}` });
  return problems;
}

/**
 * Tier 1-B (live 2026-12-02: "no security measures at all" and "the only notification provisions…" were stated after
 * a keyword search with 0 hits, though Section 23 and the p. 26 notices said otherwise). A sentence saying the
 * DOCUMENT lacks something must rest on a recorded result (a not-met finding it names or shares a topic with), a
 * search of the whole document this turn that found the places dealing with that topic, or reading every page. A sentence about one named clause ("Section 9 does not
 * require notice") is a reading of that clause, not a claim of absence, and is left alone, as are narrowed sentences
 * ("I found no … in the sections I read"). Only answers mostly in Latin script are checked.
 */
const ABSENCE = /\b(contains? no|includes? no|has no|have no|there (is|are) no|no (express |specific |explicit |separate |dedicated |other )?(provision|clause|term|obligation|requirement|mention|reference|language|wording|section|right|duty|restriction|limit|cap|protection|commitment|undertaking|measure)s?\b|does not (contain|include|address|mention|provide|require|impose|specify|set out|deal with|cover)|do not (contain|include|address|mention|provide|require|impose|specify|set out|deal with|cover)|nowhere|(is|are) silent|silent (on|about|as to)|(is|are) (absent|missing)|lacks?|the only (?:[\w-]+ ){0,2}(provision|clause|section|reference|mention|place|term|wording)s?)\b/i;
const ABOUT_DOCUMENT = /\b(agreement|contract|document|clauses?|sections?|schedules?|annex(es)?|appendix|terms|provisions?|wording|text)\b/i;
const NO_DOCUMENT_TERM = /\bno\s+(?:[\w-]+\s+){0,5}(?:clauses?|provisions?|carve[ -]outs?)\b/i;
const WHOLE_DOCUMENT = /\b(nowhere|anywhere|(the|this) (agreement|contract|document)|no (other )?(provision|clause|section|term)s?|the only|contains? no|(is|are) silent)\b/i;
const NARROWED = /\b(I|we) (found|could find|did not find|didn't find|saw|located)\b|\bfound no\b|\b(read|reviewed|checked|searched)\b.{0,40}\b(found|show)|\bin the (sections?|parts?|pages?|clauses?) (I|we) (read|reviewed|checked)\b|\b(based on|from) (my|our|a|the) (search|review|reading)\b|\bas far as\b|\b(no (matches|results|hits)|returned (no|nothing)|found nothing|did not return)\b/i;
const TOPIC_STOP = new Set(["the", "and", "that", "this", "with", "from", "does", "which", "there", "their", "agreement", "contract",
  "document", "clause", "clauses", "section", "sections", "provision", "provisions", "terms", "party", "parties", "shall", "must",
  "would", "should", "about", "other", "only", "nowhere", "anywhere", "contain", "contains", "include", "includes", "mention", "specific"]);
/** Words compared by their first five letters, so "purposes" meets "purpose" and "limiting" meets "limitation". */
const stem = (w: string) => w.slice(0, 5);
const topicWords = (s: string, min: number) => (s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}-]+/gu) ?? []).filter(w => w.length >= min && !TOPIC_STOP.has(w));

export function unprovenAbsences(answer: string, sentences: string[], sources: AnswerSources): string[] {
  const letters = answer.replace(/[^\p{L}]/gu, "");
  if (letters.length && (letters.match(/[A-Za-z]/g)?.length ?? 0) / letters.length < 0.5) return [];
  // Reading every page of a document this turn backs what it says about that document.
  if (sources.fullyRead?.length) return [];
  // A search that found places shows the agent looked at how the document deals with the topic. A search that found
  // nothing proves only that those words are absent, not the idea (Gemini review 2026-12-04, the user's point: the
  // document may use other words): it backs only the narrowed "a search for X found no matches", never "there is no X".
  const searched = new Set((sources.searches ?? []).filter(s => s.hits > 0).flatMap(s => s.terms
    .filter(t => !s.exact || t.trim().split(/\s+/).length === 1).flatMap(t => topicWords(t, 4)).map(stem)));
  const gaps = sources.ledger.filter(e => e.status !== "superseded" && (e.verdict === "not_met" || e.verdict === "partial"));
  const gapWords = new Set(gaps.flatMap(e => [...topicWords(e.citationLabel, 5), ...(e.elements ?? []).filter(el => el.status !== "met")
    .flatMap(el => topicWords(el.description, 5))]).map(stem));
  return sentences.filter(raw => {
    const s = unquoted(raw);
    const noDocumentTerm = NO_DOCUMENT_TERM.test(s);
    if ((!noDocumentTerm && (!ABSENCE.test(s) || !ABOUT_DOCUMENT.test(s))) || NARROWED.test(s)) return false;
    if (LOCATED.test(s) && !WHOLE_DOCUMENT.test(s)) return false;
    if (gaps.some(g => namesCitation(s, g.citationLabel))) return false;
    const words = topicWords(s, 4);
    return !words.some(w => searched.has(stem(w)) || (w.length >= 5 && gapWords.has(stem(w))));
  });
}

/**
 * Tier 1-C (live 2026-12-02: wrong CCPA citations, §1798.140(ag)(1)(C) for security, and penalty amounts from memory,
 * none labelled). A citation of a law in the answer must be one whose text was available this turn (a rule card, a
 * provision looked up, a recorded result), or a part or parent of one, or be labelled unverified on its line. A fine or
 * penalty amount must appear in that law text or in a document, or be labelled. Parts of the user's own documents
 * ("Article 5" of a contract that has an Article 5) are not law citations.
 */
const LAW_CITATION = /§+\s*\d+[a-z]?(?:\.\d+[a-z]?)*(?:\s*\([a-z0-9]{1,4}\))*|\b(?:Article|Art\.)\s+\d+[a-z]?(?:\s*\(\d+[a-z]?\))*(?:\s*\([a-z]{1,3}\))*|\bSection\s+\d{3,}(?:\.\d+)*[a-z]?(?:\s*\([a-z0-9]{1,4}\))*|\b\d+\s+U\.?\s?S\.?\s?C\.?\s+§*\s*\d+[a-z]?|\b\d+\s+C\.?F\.?R\.?\s+(?:§\s*)?\d+(?:\.\d+)*/gi;
const UNVERIFIED_LABEL = /unverified|not verified|not (?:checked|confirmed) against|general knowledge|not (?:in|from) the knowledge base|from memory/i;
const PENALTY_AMOUNT = /(?:[$€£₹]\s?\d[\d,.]*(?:\s?(?:million|billion|m|bn|k|lakh|crore))?|\b\d[\d,.]*\s?(?:USD|EUR|GBP|INR|dollars|euros|rupees)\b)/gi;
const PENALTY_WORDS = /\b(fines?|penalt(?:y|ies)|sanctions?|per (?:violation|breach|incident)|statutory damages|civil (?:penalty|liability))\b/i;
const digitsOf = (s: string) => s.replace(/[^\d]/g, "");

/** "Article 28(3)(b)" → "28(3)(b)"; "§ 1798.140 (ag)" → "1798.140(ag)": the number and its sub-parts. */
export function citationCore(citation: string): string {
  return canonicalCitation(citation).toLowerCase().replace(/^.*?(?=\d)/, "").replace(/\s+/g, "").replace(/[.,]$/, "");
}

export function uncheckedCitations(answer: string, sources: AnswerSources): string[] {
  const known = [...new Set([...(sources.lawCitations ?? []), ...sources.ledger.map(e => e.citationLabel)].map(citationCore).filter(Boolean))];
  const lawText = sources.lawTexts.join(" ");
  const backed = (core: string) => known.some(k => core === k || core.startsWith(`${k}(`) || k.startsWith(`${core}(`));
  // A citation the law text read or a document itself makes ("…pursuant to Article 32") is reported, not invented.
  const flat = (s: string) => s.toLowerCase().replace(/\s+/g, " ");
  const sourceText = [lawText, ...sources.documents.map(d => d.text)].map(flat);
  const cited = (raw: string) => { const c = flat(raw).replace(/^§+\s*/, "§ "); const bare = c.replace(/^§ /, "§");
    return sourceText.some(t => t.includes(c) || t.includes(bare)); };
  const out: string[] = [];
  let numbers: Set<string> | undefined;
  for (const line of answer.split("\n")) {
    const plain = unquoted(line);
    if (UNVERIFIED_LABEL.test(plain)) continue;
    for (const m of plain.matchAll(LAW_CITATION)) {
      const core = citationCore(m[0]);
      if (!core || backed(core) || cited(m[0])) continue;
      out.push(m[0].trim());
    }
    if (PENALTY_WORDS.test(plain))
      for (const m of plain.matchAll(PENALTY_AMOUNT)) {
        const digits = digitsOf(m[0]);
        if (digits.length < 3) continue;
        numbers ??= new Set([lawText, ...sources.userTexts, ...sources.documents.map(d => d.text)]
          .flatMap(t => (t.match(/\d[\d,.]*\d|\d/g) ?? []).map(digitsOf)));
        if (!numbers.has(digits)) out.push(`${m[0].trim()} (amount)`);
      }
  }
  return [...new Set(out)];
}

/** Words that say something was not done; checked only on answers written mostly in Latin script. */
const NOT_DONE_PHRASE = /\b(not (yet )?(been )?(checked|done|reviewed|assessed|completed|covered|run|finished|included|analy[sz]ed|addressed)|could ?n[o']t|was not able|were not able|unable|did not (get to|finish|complete|check|reach|cover)|stopped before|remaining|still open|pending|outstanding|incomplete|not part of)\b/i;
const GENERIC_WORDS = new Set(["compliance", "check", "checked", "requested", "rule", "rules", "scope", "assessed", "stopped", "before",
  "were", "was", "the", "not", "done", "blocked", "provisions", "proposed", "could", "found", "skill", "phase", "finishing", "which",
  "with", "that", "this", "from", "into", "have", "been", "because", "put", "and", "for", "run", "check's", "part", "parts",
  "but", "not", "nor", "yet", "its", "are", "any", "all", "has", "had", "did", "does", "will", "would", "could", "should", "than",
  "then", "they", "them", "what", "when", "where", "while", "after", "also", "only", "some", "such", "more", "most", "items", "item",
  "legal", "text", "law"]); // regime ids look like "gdpr-legal-text": only the first part names the law

/**
 * The answer says that this item was not done: a "not done" phrase, and a word naming WHAT was not done, matched as a
 * whole word. When the item names its subject before a colon ("ccpa: requested but not checked"), that subject must be
 * named (Gemini review 2026-12-04: any answer with "but" used to pass).
 */
export function tellsNotDone(answer: string, item: string): boolean {
  const letters = answer.replace(/[^\p{L}]/gu, "");
  if (letters.length && (letters.match(/[A-Za-z]/g)?.length ?? 0) / letters.length < 0.5) return true;
  if (!NOT_DONE_PHRASE.test(answer)) return false;
  const body = item.replace(/^(compliance check|skill run|task):\s*/i, "");
  const subject = /^([^:]{2,80}):\s/.exec(body)?.[1];
  const wordsOf = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(t => t.length >= 3 && !GENERIC_WORDS.has(t) && !/^\d+$/.test(t));
  const words = wordsOf(subject ?? body);
  const has = (w: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}])`, "iu").test(answer);
  return !words.length || words.some(has);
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

import type { AnalysisDocument, Section } from "../schemas/document.js";
import { sectionLabel } from "./render.js";

/**
 * Tier 1-A: when the user names a part of a document ("clause 4", "section 9.2(a)", "Annex 2"), code finds it in the
 * document's outline BEFORE any agent reads the message, so "compare with clause 4" can never be read as "the 4th rule
 * of some law" (live MSA test, 2026-12-02: Section 4.0 was never read). The result is a note for the lead and the writer.
 */

export interface ClauseRef {
  /** The words as the user wrote them, e.g. "clause 4". */
  mention: string;
  matches: { docId: string; docName: string; label: string; page: number | null }[];
  /** True when the mention is a part of a contract-style document by its wording (clause, schedule…), not a law's article. */
  documentWord: boolean;
}

/** Words that name a numbered part of a document; the annex-like ones keep their word in the outline ("Annex 2"). */
const NUMBERED = "clause|section|sec\\.|article|art\\.|paragraph|para\\.|§";
const ANNEX_LIKE = "schedule|annex|annexure|appendix|exhibit|attachment";
const MENTION = new RegExp(
  `(?<![\\w])(${NUMBERED}|${ANNEX_LIKE})\\s*((?:\\d+[a-z]?(?:\\.\\d+[a-z]?)*\\.?(?:\\s*\\([a-z0-9]{1,4}\\))*)|(?:[ivxlc]{1,6}|[a-z])\\b)`, "gi");
const AFTER_OF = /^\s*(?:of|under|in)\s+(?:the\s+)?([\w.-]+(?:\s+[\w.-]+){0,3})/;
const LAW_WORDS = /\b(act|regulations?|code|directive|law|statute|convention|ordinance|rules)\b/i;

/**
 * "Article 28 of the GDPR", "section 5 under the Act": a law's provision, not a part of the user's document. "Clause 4
 * of the agreement" or "of the MSA" (an acronym that is in a document's name) stays a document part.
 */
function namesALaw(after: string, docs: AnalysisDocument[], lawNames: Set<string>): boolean {
  const target = AFTER_OF.exec(after)?.[1];
  if (!target) return false;
  if (LAW_WORDS.test(target)) return true;
  const first = target.split(/\s+/)[0]!.replace(/[.,;:]+$/, "");
  // A law the knowledge base has, however it is typed ("of gdpr"); otherwise an acronym that names no document.
  if (lawNames.has(first.toLowerCase())) return true;
  if (!/^[A-Z][A-Z0-9-]{1,}$/.test(first)) return false;
  return !docs.some(d => d.name.toUpperCase().includes(first) || (d.profile?.title ?? "").toUpperCase().includes(first) ||
    (d.profile?.documentType ?? "").toUpperCase().includes(first));
}

const PLURAL: Record<string, string> = { clauses: "clause", sections: "section", articles: "article", paragraphs: "paragraph",
  schedules: "schedule", annexes: "annex", annexures: "annexure", appendices: "appendix", exhibits: "exhibit", attachments: "attachment" };
const LIST = /\b(clauses|sections|articles|paragraphs|schedules|annexes|annexures|appendices|exhibits|attachments)\s+((?:\d+[a-z]?(?:\.\d+[a-z]?)*(?:\([a-z0-9]{1,4}\))*|[A-Z]\b)(?:\s*(?:,|and|or|&|to)\s*(?:\d+[a-z]?(?:\.\d+[a-z]?)*(?:\([a-z0-9]{1,4}\))*|[A-Z]\b))+)/gi;

/** "clauses 4 and 5" → "clause 4, clause 5" (a list of a law's articles is dropped whole). */
function expandLists(message: string, docs: AnalysisDocument[], lawNames: Set<string>): string {
  return message.replace(LIST, (whole, word: string, list: string, offset: number) => {
    if (namesALaw(message.slice(offset + whole.length, offset + whole.length + 40), docs, lawNames)) return " ";
    const one = PLURAL[word.toLowerCase()]!;
    return list.split(/\s*(?:,|and|or|&|to)\s*/i).filter(Boolean).map(n => `${one} ${n}`).join(", ");
  });
}
const DOCUMENT_WORDS = /^(clause|section|sec\.|paragraph|para\.|schedule|annex|annexure|appendix|exhibit|attachment)$/i;
const MAX_MENTIONS = 8;

/** "4", "4.", "4.0", "4.0.0" all name clause 4; "(a)" keeps its brackets; letter case does not matter. */
export function normalizeNumber(raw: string): string {
  let n = raw.toLowerCase().replace(/\s+/g, "").replace(/\.$/, "");
  while (/\.0$/.test(n)) n = n.slice(0, -2);
  return n;
}

const annexKey = (word: string, num: string) => `${word.toLowerCase().replace(/^annexure$/, "annex")} ${normalizeNumber(num)}`;
const ANNEX_START = new RegExp(`^\\s*(${ANNEX_LIKE})\\s+([0-9a-z]+(?:\\.[0-9a-z]+)*)\\b`, "i");

/** The key a section is found under: "4" for "4.0 Limitations", "annex 2" for "ANNEX 2 – Security". */
function sectionKeys(s: Section): string[] {
  const keys: string[] = [];
  const fromRef = s.ref ? ANNEX_START.exec(s.ref) : null;
  const fromHeading = ANNEX_START.exec(s.heading);
  if (fromRef) keys.push(annexKey(fromRef[1]!, fromRef[2]!));
  else if (fromHeading) keys.push(annexKey(fromHeading[1]!, fromHeading[2]!));
  if (s.ref && !fromRef) keys.push(normalizeNumber(s.ref.replace(new RegExp(`^(${NUMBERED})\\s*`, "i"), "")));
  return keys;
}

function firstPage(doc: AnalysisDocument, s: Section): number | null {
  for (const id of s.blockIds) {
    const b = doc.blocks.find(x => x.id === id);
    if (b?.page) return b.page;
  }
  return doc.blocks.find(b => b.start >= s.start && b.end <= s.end && b.page)?.page ?? null;
}

/** Every user-named part of a document in the message, with where it is in each document that has it. */
export function resolveClauseRefs(original: string, documents: AnalysisDocument[], knownLaws: string[] = []): ClauseRef[] {
  // Documents with an outline; their annexes may carry no number of their own (found by heading).
  const docs = documents.filter(d => !d.derivedFrom && d.sections.length > 1);
  if (!docs.length) return [];
  const lawNames = new Set(knownLaws.map(l => l.toLowerCase()).filter(l => l.length >= 2));
  const message = expandLists(original, documents, lawNames);
  const seen = new Set<string>();
  const out: ClauseRef[] = [];
  for (const m of message.matchAll(MENTION)) {
    if (out.length >= MAX_MENTIONS) break;
    const word = m[1]!;
    const num = m[2]!.trim();
    // A letter or Roman numeral counts only in capitals ("Schedule A", "Article IV"): "this clause i think" is not one.
    if (/^[a-z]+$/i.test(num) && num !== num.toUpperCase()) continue;
    const after = message.slice(m.index! + m[0].length, m.index! + m[0].length + 40);
    if (namesALaw(after, documents, lawNames)) continue;
    const annex = new RegExp(`^(${ANNEX_LIKE})$`, "i").test(word);
    const key = annex ? annexKey(word, num) : normalizeNumber(num);
    if (!key || seen.has(`${annex}|${key}`)) continue;
    seen.add(`${annex}|${key}`);
    const matches: ClauseRef["matches"] = [];
    for (const doc of docs) {
      const hits = doc.sections.filter(s => sectionKeys(s).includes(key));
      // A sub-item such as "9.2(a)" may be a block inside a section rather than a section of its own.
      if (!hits.length && !annex) {
        const block = doc.blocks.find(b => b.ref && normalizeNumber(b.ref) === key);
        const s = block ? doc.sections.find(x => x.id === block.sectionId) : undefined;
        if (block && s) matches.push({ docId: doc.id, docName: doc.name, label: `${block.ref} (in ${sectionLabel(s)})`, page: block.page });
      }
      for (const s of hits.slice(0, 3)) matches.push({ docId: doc.id, docName: doc.name, label: sectionLabel(s), page: firstPage(doc, s) });
    }
    out.push({ mention: m[0].trim(), matches, documentWord: DOCUMENT_WORDS.test(word) });
  }
  return out;
}

/**
 * The notes the lead and the writer get. A mention with no match is only reported when it uses a document word
 * ("clause 14"); "Article 5" with no match is most likely a law's article and is left to the agent.
 */
export function clauseRefNotes(refs: ClauseRef[]): string[] {
  const notes: string[] = [];
  for (const r of refs) {
    const short = (s: string) => s.length > 90 ? `${s.slice(0, 87).replace(/\s+\S*$/, "")}…` : s;
    if (r.matches.length) {
      const where = r.matches.map(x => `${short(x.label)}${x.page ? ` (p. ${x.page})` : ""} in ${x.docName}`);
      notes.push(`The user's "${r.mention}" is ${where.length > 1 ? `one of: ${where.join("; ")}` : where[0]}. ` +
        "Read that part of the document for anything the user says about it; if the user meant something else, they will say so.");
    } else if (r.documentWord) {
      notes.push(`The user's "${r.mention}" does not match any numbered part of the documents' outlines. Check the outline; ` +
        "if it does not exist, tell the user and ask which part they mean instead of guessing.");
    }
  }
  return notes;
}

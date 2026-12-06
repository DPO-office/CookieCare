import type { Verdict } from "../schemas/common.js";
import type { RuleSource } from "../schemas/rule-card.js";
import type { EvidenceCitation } from "../schemas/trace.js";

/**
 * Fact markers: the writer decides where and how a fact appears (a table cell, a sentence, a block quote); code puts
 * the fact itself there. A quote placed with {{Q3}} is the document's exact wording and a verdict placed with
 * {{F2|verdict}} is the recorded one, so presentation can be free without a misquote or a changed result.
 *
 *   {{Q3}} “wording” (where)   {{Q3|text}} “wording”   {{Q3|where}} (where)
 *   {{F2}} citation: verdict   {{F2|verdict}} verdict  {{F2|cite}} citation   {{F2|source}} where the rule comes from
 *   {{L1}} “law text” (citation)   {{L1|text}} “law text”   {{L1|cite}} citation
 */
export interface FactQuote { id: string; docName: string; where: string; text: string; citation?: EvidenceCitation }
export interface FactFinding { id: string; citation: string; verdict: Verdict; source: RuleSource; disputed: boolean;
  /** The position a standard's item matched (preferred / fallback / unacceptable / not_covered), when graded against one. */
  position?: string | null;
  /** The rules are a built-in review standard or a generated checklist, not the user's own playbook. */
  standard?: boolean }
export interface FactLaw { id: string; citation: string; text: string }
export interface MarkerFacts { quotes: Map<string, FactQuote>; findings: Map<string, FactFinding>; laws: Map<string, FactLaw> }

export const emptyFacts = (): MarkerFacts => ({ quotes: new Map(), findings: new Map(), laws: new Map() });

/** A standard's position as the reader sees it: green (acceptable), yellow (negotiate), red (escalate), missing. */
export const POSITION_LABEL: Record<string, string> = {
  preferred: "Green (acceptable)",
  fallback: "Yellow (negotiate)",
  unacceptable: "Red (escalate)",
  not_covered: "Missing (not covered)",
};

export const VERDICT_LABEL: Record<Verdict, string> = {
  met: "Present",
  partial: "Partial",
  not_met: "Gap",
  not_applicable: "Not applicable",
  needs_review: "Requires review",
};
const SOURCE_LABEL: Record<RuleSource, string> = { law: "law (knowledge base)", playbook: "company playbook",
  custom: "requirement from the request", unverified_law: "unverified: law not in the knowledge base", issue: "issue found outside the standard (quoted from the document, one reading)" };
export const STANDARD_SOURCE_LABEL = "review standard (general practice, not reviewed by a lawyer)";

/** Rules from a built-in review standard or a generated checklist (documents standard-* and standardgen-*), not a company playbook. */
export const isReviewStandard = (regimeId: string) => /^playbook:standard(gen)?-/.test(regimeId);

/** Where a rule comes from, as the reader sees it. */
export function sourceLabel(f: Pick<FactFinding, "source" | "standard">): string {
  return f.standard ? STANDARD_SOURCE_LABEL : SOURCE_LABEL[f.source];
}

/**
 * The recorded result as the reader sees it. A result graded against a standard reads as its position (Green / Yellow /
 * Red / Missing), so a table never mixes "Gap" with "Red"; results against a law outside the knowledge base say so.
 */
export function verdictLabel(f: FactFinding): string {
  const main = f.position && POSITION_LABEL[f.position] ? POSITION_LABEL[f.position]! : VERDICT_LABEL[f.verdict];
  const base = f.disputed ? `${main} (second check disagreed; requires review)` : main;
  return f.source === "unverified_law" ? `${base} (unverified)` : base;
}

/** {{Q3}}, {{Q3|text}}; inside a table the writer escapes the bar ({{Q3\|text}}), which means the same. */
const MARKER = /\{\{\s*([QFL]\d+)\s*(?:(\\?)\|\s*([a-z]+)\s*)?\}\}/g;

export function usedQuoteCitations(draft: string, facts: MarkerFacts): EvidenceCitation[] {
  const citations = new Map<string, EvidenceCitation>();
  for (const [, id, , part] of draft.matchAll(MARKER)) {
    if (!id?.startsWith("Q") || (part && part !== "text" && part !== "where")) continue;
    const citation = facts.quotes.get(id)?.citation;
    if (citation) citations.set(citation.id, citation);
  }
  return [...citations.values()].slice(0, 50);
}

function expandOne(id: string, part: string | undefined, facts: MarkerFacts): string | null {
  const kind = id[0];
  if (kind === "Q") {
    const q = facts.quotes.get(id);
    if (!q) return null;
    if (part === "text") return `“${q.text}”`;
    if (part === "where") return q.where;
    return part ? null : `“${q.text}” (${q.where})`;
  }
  if (kind === "F") {
    const f = facts.findings.get(id);
    if (!f) return null;
    if (part === "verdict") return verdictLabel(f);
    if (part === "cite") return f.citation;
    if (part === "source") return sourceLabel(f);
    return part ? null : `${f.citation}: ${verdictLabel(f)}`;
  }
  const l = facts.laws.get(id);
  if (!l) return null;
  if (part === "text") return `“${l.text}”`;
  if (part === "cite") return l.citation;
  return part ? null : `“${l.text}” (${l.citation})`;
}

/** True when the line so far has a bracket the writer opened and has not closed yet. */
function insideBracket(line: string): boolean {
  let depth = 0;
  for (const ch of line) {
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
  }
  return depth > 0;
}

/** True when expanded text right before a verdict marker already ends with that same label. */
function endsWithVerdictLabel(expandedBefore: string, value: string): boolean {
  const tail = expandedBefore.replace(/[ \t]+$/, "");
  if (!tail || /[.!?]$/.test(tail)) return false;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:\\*{1,2})?${escaped}(?:\\*{1,2})?$`, "iu").exec(tail);
  if (!match) return false;
  const prefix = tail.slice(0, match.index);
  if (/[\p{L}\p{N}_-]$/u.test(prefix)) return false;
  if (/\bnot[ \t]+$/i.test(prefix)) return false;
  return true;
}

/** Replaces every marker with its fact. Markers that name nothing in the packet are removed and reported. */
export function expandMarkers(text: string, facts: MarkerFacts, context = ""): { text: string; unknown: string[] } {
  const unknown: string[] = [];
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(MARKER)) {
    const [whole, id, escaped, part] = match as unknown as [string, string, string | undefined, string | undefined];
    const offset = match.index!;
    out += text.slice(cursor, offset);
    cursor = offset + whole.length;
    let value = expandOne(id, part, facts);
    if (value === null) {
      unknown.push(whole);
      continue;
    }
    const expandedBefore = context + out;
    const before = expandedBefore.trimEnd();
    const line = expandedBefore.slice(expandedBefore.lastIndexOf("\n") + 1);
    if (part === "verdict" && endsWithVerdictLabel(expandedBefore, value)) {
      if (out.length > 0) out = out.replace(/[ \t]+$/, "");
      continue;
    }
    // "Partial {{F1}}": the writer already wrote the verdict, so the marker adds only the citation, not "Partial Rule: Partial".
    if (!part && id[0] === "F") {
      const f = facts.findings.get(id)!;
      if (endsWithVerdictLabel(expandedBefore, verdictLabel(f))) value = f.citation;
    }
    // A place reads as a reference: "(2.5, p. 4)", unless it already sits inside a bracket the writer opened
    // ("({{Q1|where}}, {{Q2|where}})" must not become "(2.5, (2.5))").
    if (part === "where" && !insideBracket(line)) value = `(${value})`;
    // A citation right after a quotation is its source: “…” (Article 9).
    if (part === "cite" && /[”"]$/.test(before) && !insideBracket(line)) value = `(${value})`;
    // Inside a table row, a bar in the fact would split the cell.
    if (escaped || line.trimStart().startsWith("|")) value = value.replace(/\|/g, "\\|").replace(/\n/g, " ");
    out += value;
  }
  out += text.slice(cursor);
  // The writer sometimes puts its own quotation marks around a quote marker: keep one pair. Two quotes from the same
  // place give the same location twice in one bracket: "(2.5, p. 4, 2.5, p. 4)" reads as "(2.5, p. 4)".
  const cleaned = out.replace(/["“]\s*“/g, "“").replace(/”\s*["”]/g, "”")
    .replace(/([([])([^()[\]\n]+?)(?:\s*[,;]\s*\2)+([)\]])/g, "$1$2$3");
  // Anything still shaped like a marker (a typo such as "{{Q 3}" or "{{ F2 | verdict }") was not understood.
  for (const m of cleaned.matchAll(/\{\{[^}\n]{0,40}\}?\}?/g)) unknown.push(m[0]);
  return { text: cleaned, unknown };
}

/**
 * Marker expansion for a stream of text pieces: emits text as soon as it cannot be the start of a marker, so the
 * user sees expanded facts while the answer is being written.
 */
export class MarkerStream {
  private pending = "";
  /** The expanded text already emitted (trimmed to recent context, always including from the start of its line). */
  private context = "";
  constructor(private readonly facts: MarkerFacts) {}

  push(delta: string): string {
    this.pending += delta;
    const open = this.pending.lastIndexOf("{{");
    let cut = this.pending.length;
    if (open >= 0 && this.pending.indexOf("}}", open) < 0 && this.pending.length - open <= 60) cut = open;
    else if (this.pending.endsWith("{")) cut = this.pending.length - 1;
    // Hold trailing spaces/tabs briefly until the next non-space token or marker arrives so duplicate-verdict suppression
    // can drop a space before a skipped adjacent verdict without leaving phantom whitespace in the live stream.
    while (cut > 0 && (this.pending[cut - 1] === " " || this.pending[cut - 1] === "\t")) cut--;
    return this.emit(this.pending.slice(0, cut), this.pending.slice(cut));
  }

  flush(): string {
    return this.emit(this.pending, "");
  }

  private emit(ready: string, rest: string): string {
    this.pending = rest;
    const out = expandMarkers(ready, this.facts, this.context).text;
    const all = this.context + out;
    const lineStart = all.lastIndexOf("\n");
    this.context = all.slice(lineStart >= 0 ? Math.min(lineStart, Math.max(0, all.length - 400)) : Math.max(0, all.length - 400));
    return out;
  }
}

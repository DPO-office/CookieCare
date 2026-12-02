import type { Verdict } from "../schemas/common.js";
import type { RuleSource } from "../schemas/rule-card.js";

/**
 * Fact markers: the writer decides where and how a fact appears (a table cell, a sentence, a block quote); code puts
 * the fact itself there. A quote placed with {{Q3}} is the document's exact wording and a verdict placed with
 * {{F2|verdict}} is the recorded one, so presentation can be free without a misquote or a changed result.
 *
 *   {{Q3}} “wording” (where)   {{Q3|text}} “wording”   {{Q3|where}} (where)
 *   {{F2}} citation: verdict   {{F2|verdict}} verdict  {{F2|cite}} citation   {{F2|source}} where the rule comes from
 *   {{L1}} “law text” (citation)   {{L1|text}} “law text”   {{L1|cite}} citation
 */
export interface FactQuote { id: string; docName: string; where: string; text: string }
export interface FactFinding { id: string; citation: string; verdict: Verdict; source: RuleSource; disputed: boolean }
export interface FactLaw { id: string; citation: string; text: string }
export interface MarkerFacts { quotes: Map<string, FactQuote>; findings: Map<string, FactFinding>; laws: Map<string, FactLaw> }

export const emptyFacts = (): MarkerFacts => ({ quotes: new Map(), findings: new Map(), laws: new Map() });

const VERDICT_LABEL: Record<Verdict, string> = { met: "Met", partial: "Partially met", not_met: "Not met",
  not_applicable: "Not applicable", needs_review: "Needs review" };
const SOURCE_LABEL: Record<RuleSource, string> = { law: "law (knowledge base)", playbook: "company playbook",
  custom: "requirement from the request", unverified_law: "unverified: law not in the knowledge base" };

/** The recorded verdict as the reader sees it; results against a law outside the knowledge base always say so. */
export function verdictLabel(f: FactFinding): string {
  const base = f.disputed ? `${VERDICT_LABEL[f.verdict]} (a second check disagreed; needs review)` : VERDICT_LABEL[f.verdict];
  return f.source === "unverified_law" ? `${base} (unverified)` : base;
}

/** {{Q3}}, {{Q3|text}}; inside a table the writer escapes the bar ({{Q3\|text}}), which means the same. */
const MARKER = /\{\{\s*([QFL]\d+)\s*(?:(\\?)\|\s*([a-z]+)\s*)?\}\}/g;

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
    if (part === "source") return SOURCE_LABEL[f.source];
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

/** Replaces every marker with its fact. Markers that name nothing in the packet are removed and reported. */
export function expandMarkers(text: string, facts: MarkerFacts, context = ""): { text: string; unknown: string[] } {
  const unknown: string[] = [];
  const out = text.replace(MARKER, (whole, id: string, escaped: string | undefined, part: string | undefined, offset: number) => {
    let value = expandOne(id, part, facts);
    if (value === null) { unknown.push(whole); return ""; }
    // What the writer wrote just before the marker (with the raw text before this piece, when streaming).
    const preceding = context + text.slice(0, offset);
    const before = preceding.trimEnd();
    const line = preceding.slice(preceding.lastIndexOf("\n") + 1);
    // A place reads as a reference: "(2.5, p. 4)", unless it already sits inside a bracket the writer opened
    // ("({{Q1|where}}, {{Q2|where}})" must not become "(2.5, (2.5))").
    if (part === "where" && !insideBracket(line)) value = `(${value})`;
    // A citation right after a quotation is its source: “…” (Article 9).
    if (part === "cite" && /[”"]$/.test(before) && !insideBracket(line)) value = `(${value})`;
    // Inside a table row, a bar in the fact would split the cell.
    if (escaped || line.trimStart().startsWith("|")) value = value.replace(/\|/g, "\\|").replace(/\n/g, " ");
    return value;
  });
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
  /** The raw text already emitted, back to the start of its line (what a marker's form depends on). */
  private context = "";
  constructor(private readonly facts: MarkerFacts) {}

  push(delta: string): string {
    this.pending += delta;
    const open = this.pending.lastIndexOf("{{");
    let cut = this.pending.length;
    if (open >= 0 && this.pending.indexOf("}}", open) < 0 && this.pending.length - open <= 60) cut = open;
    else if (this.pending.endsWith("{")) cut = this.pending.length - 1;
    return this.emit(this.pending.slice(0, cut), this.pending.slice(cut));
  }

  flush(): string {
    return this.emit(this.pending, "");
  }

  private emit(ready: string, rest: string): string {
    this.pending = rest;
    const out = expandMarkers(ready, this.facts, this.context).text;
    const all = this.context + ready;
    this.context = all.slice(Math.max(all.lastIndexOf("\n"), all.length - 400));
    return out;
  }
}

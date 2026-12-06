import type { AnswerProblem } from "./validate-answer.js";

/**
 * Tier 1-G: a format the user asked for in so many words ("in 5 bullet points", "as a table", "in one paragraph",
 * "under 200 words") is counted by code after the writer finishes, with one revision. Live 2026-12-02: "in 5 bullet
 * points" came back as 6 paragraphs. Only explicit, countable requests are checked; how an answer is laid out
 * otherwise stays the writer's judgement (see writer-presentation requirements).
 */
export type FormatRequest =
  | { kind: "bullets"; count: number }
  | { kind: "table" }
  | { kind: "paragraphs"; count: number }
  | { kind: "words"; max: number };

const isTableLine = (l: string) => /^\s*\|.*\|\s*$/.test(l);
export const hasTable = (text: string) => text.split("\n").some((l, i, all) => isTableLine(l) && /^\s*\|?\s*:?-{3,}/.test(all[i + 1] ?? ""));
/** Top-level list items (bullets or numbers), ignoring indented sub-items and table rows. */
export const topLevelItems = (text: string) => text.split("\n").filter(l => /^(?:[-*•]|\d+[.)])\s+\S/.test(l)).length;
/** Paragraphs of prose: blocks between blank lines that are not headings, lists, tables, quotes or rules. */
export const proseParagraphs = (text: string) => text.split(/\n\s*\n/).map(b => b.trim())
  .filter(b => b && !/^(#{1,6}\s|[-*•]\s|\d+[.)]\s|\||>|---|\*\*\*)/.test(b)).length;
export const wordCount = (text: string) => text.replace(/[|#>*_`-]+/g, " ").split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;

const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  single: 1, a: 1 };
const num = (s: string) => NUMBER_WORDS[s.toLowerCase()] ?? Number.parseInt(s, 10);
const N = "(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)";

/** The countable formats the user's own words ask for. */
export function requestedFormats(message: string): FormatRequest[] {
  const out: FormatRequest[] = [];
  // "5 bullet points" anywhere; bare "points" only after a format verb ("in 5 points"), not "the 3 points in clause 4".
  const bullets = new RegExp(`\\b${N}\\s+(?:short\\s+|key\\s+|main\\s+)?bullet(?:\\s*point)?s?\\b`, "i").exec(message) ??
    new RegExp(`\\b(?:in|as|into|using|with|give me|list)\\s+${N}\\s+(?:short\\s+|key\\s+|main\\s+)?points\\b`, "i").exec(message);
  if (bullets) out.push({ kind: "bullets", count: num(bullets[1]!) });
  // "Do not present this as a table" asks for the opposite (Gemini review 2026-12-04).
  const table = /\b(?:as|in|into|using|with)\s+(?:a\s+)?(?:simple\s+|single\s+)?table\b|\btabular\b|\btable format\b/i.exec(message);
  const negated = table && /\b(no|not|without|don'?t|do not|never|avoid|rather than|instead of)\b[^.!?\n]{0,40}$/i.test(message.slice(0, table.index));
  if (table && !negated) out.push({ kind: "table" });
  const paragraphs = new RegExp(`\\b(?:in|as|into|within|keep it to|write|give me|answer in)\\s+(${N.slice(1, -1)}|a single|a)\\s+(?:short\\s+)?paragraphs?\\b`, "i").exec(message);
  if (paragraphs && !bullets) out.push({ kind: "paragraphs", count: num(paragraphs[1]!.replace(/^a single$/i, "single")) });
  const words = /\b(?:in|under|within|below|max(?:imum)?(?: of)?|no more than|at most|less than|fewer than)\s+(\d{2,4})\s+words\b/i.exec(message);
  if (words) out.push({ kind: "words", max: Number.parseInt(words[1]!, 10) });
  return out;
}

/** What in the written answer does not follow the user's explicit format, as problems the writer must fix. */
export function formatProblems(answer: string, message: string): AnswerProblem[] {
  const problems: AnswerProblem[] = [];
  for (const f of requestedFormats(message)) {
    if (f.kind === "bullets") {
      const n = topLevelItems(answer);
      if (n !== f.count) problems.push({ kind: "format", detail: `the user asked for ${f.count} bullet points; the answer has ${n} top-level ` +
        `bullet or numbered items. Give exactly ${f.count} (fold extra points into them; notes the reader must see go inside a bullet)` });
    } else if (f.kind === "table") {
      if (!hasTable(answer)) problems.push({ kind: "format", detail: "the user asked for a table; the answer has none" });
    } else if (f.kind === "paragraphs") {
      const n = proseParagraphs(answer);
      if (n !== f.count || topLevelItems(answer) > 0 || hasTable(answer))
        problems.push({ kind: "format", detail: `the user asked for ${f.count === 1 ? "one paragraph" : `${f.count} paragraphs`} of prose; ` +
          `the answer has ${n} paragraph(s)${topLevelItems(answer) ? " and a list" : ""}${hasTable(answer) ? " and a table" : ""}` });
    } else {
      const n = wordCount(answer);
      if (n > Math.ceil(f.max * 1.1)) problems.push({ kind: "format", detail: `the user asked for at most ${f.max} words; the answer has about ${n}` });
    }
  }
  return problems;
}

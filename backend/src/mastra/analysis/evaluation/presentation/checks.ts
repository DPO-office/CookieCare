import type { LedgerEntry } from "../../schemas/ledger.js";
import { namesCitation } from "../../utils/validate-answer.js";

/**
 * Code checks of a written answer for the presentation eval. They test only what code can judge without taste: an
 * explicit format request was obeyed, nothing recorded was hidden, the answer leads on narrow questions. Whether the
 * presentation is GOOD is judged by the user reading the outputs (review.md), not by these checks.
 */
export type CodeCheck =
  | { kind: "table"; present: boolean }
  | { kind: "bullets"; count: number }
  | { kind: "answer_first" }
  | { kind: "all_gaps" }
  | { kind: "mentions"; pattern: string; why: string }
  | { kind: "script"; pattern: string; why: string };

export interface CheckResult { check: string; ok: boolean; detail: string }

const isTableLine = (l: string) => /^\s*\|.*\|\s*$/.test(l);
export const hasTable = (text: string) => text.split("\n").some((l, i, all) => isTableLine(l) && /^\s*\|?\s*:?-{3,}/.test(all[i + 1] ?? ""));
/** Top-level list items (bullets or numbers), ignoring indented sub-items and table rows. */
export const topLevelItems = (text: string) => text.split("\n").filter(l => /^(?:[-*•]|\d+[.)])\s+\S/.test(l)).length;

/** The first paragraph is the answer: not a heading, and short enough to read at a glance. */
export function answersFirst(text: string): { ok: boolean; detail: string } {
  const first = text.trim().split(/\n\s*\n/)[0]?.trim() ?? "";
  if (/^#{1,6}\s/.test(first)) return { ok: false, detail: "opens with a heading" };
  if (isTableLine(first.split("\n")[0] ?? "")) return { ok: false, detail: "opens with a table" };
  const sentences = first.split(/(?<=[.!?])\s+/).filter(Boolean).length;
  return sentences <= 3 ? { ok: true, detail: `${sentences} sentence(s) before anything else` } : { ok: false, detail: `first paragraph has ${sentences} sentences` };
}

export function runChecks(text: string, checks: CodeCheck[], ledger: LedgerEntry[]): CheckResult[] {
  return checks.map(c => {
    switch (c.kind) {
      case "table": {
        const found = hasTable(text);
        return { check: c.present ? "uses a table" : "no table", ok: found === c.present, detail: found ? "a table is present" : "no table" };
      }
      case "bullets": {
        const n = topLevelItems(text);
        return { check: `exactly ${c.count} points`, ok: n === c.count, detail: `${n} top-level items` };
      }
      case "answer_first": return { check: "answer first", ...answersFirst(text) };
      case "all_gaps": {
        const gaps = ledger.filter(e => e.verdict === "not_met" || e.verdict === "partial" || e.verdict === "needs_review");
        const missing = gaps.filter(g => !namesCitation(text, g.citationLabel));
        return { check: "every gap mentioned", ok: !missing.length, detail: missing.length ? `missing: ${missing.map(g => g.citationLabel).join(", ")}` : `${gaps.length} gap(s) named` };
      }
      case "mentions": case "script": {
        const ok = new RegExp(c.pattern, "iu").test(text);
        return { check: c.why, ok, detail: ok ? "found" : `no match for /${c.pattern}/` };
      }
    }
  });
}

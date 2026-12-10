/**
 * Finds suggested changes in the CURRENT text of a file. A change is located by its exact words (copied from the text
 * the review read), never by character offsets, so an edit lands only where those words still are; when the words
 * occur more than once, the text around the change in the reviewed copy decides, and a tie is skipped, not guessed.
 */

export interface TextChange {
  /** The suggested change's id (shown back to the user for anything skipped). */
  id: string;
  kind: "replace" | "delete" | "insert";
  /** Exact words removed (replace/delete). */
  deleteText: string;
  /** New words (replace/insert). */
  insertText: string;
  /** Insert only: the exact words the new text follows. */
  anchor: string | null;
  /** Text just before and after the change in the reviewed copy, to tell repeated wording apart. */
  before: string;
  after: string;
  clauseRef: string;
  reason: string;
}

export interface LocatedChange {
  change: TextChange;
  /** Where the deleted words are in the target text; for a pure insert, start = end = the insertion point. */
  start: number;
  end: number;
  /** The text inserted, exactly (a pure insert gets a separating space, as in the reviewed mark-up). */
  inserted: string;
}

export interface SkippedChange {
  id: string;
  clauseRef: string;
  reason: string;
}

const CONTEXT_CHARS = 120;

const QUOTE_CLASSES: Record<string, string> = {
  "'": "['‘’‛`´]", "‘": "['‘’‛`´]", "’": "['‘’‛`´]",
  "\"": "[\"“”„‟]", "“": "[\"“”„‟]", "”": "[\"“”„‟]",
  "-": "[-‐‑‒–—]", "–": "[-‐‑‒–—]", "—": "[-‐‑‒–—]",
};

/** A pattern that matches `needle` allowing any whitespace for whitespace and typographic quote/dash variants. */
export function looseNeedle(needle: string): RegExp | null {
  const parts = needle.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  const word = (w: string) => [...w].map(ch => QUOTE_CLASSES[ch] ?? ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp(parts.map(word).join("\\s+"), "gu");
}

function findAll(text: string, needle: string): Array<{ start: number; end: number }> {
  const hits: Array<{ start: number; end: number }> = [];
  if (!needle.trim()) return hits;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) hits.push({ start: i, end: i + needle.length });
  if (hits.length) return hits;
  const pattern = looseNeedle(needle);
  if (!pattern) return hits;
  for (const m of text.matchAll(pattern)) hits.push({ start: m.index!, end: m.index! + m[0].length });
  return hits;
}

const squash = (s: string) => s.replace(/\s+/g, " ").toLowerCase();

/** How many characters of context agree around a hit (whitespace-insensitive). */
function contextScore(text: string, hit: { start: number; end: number }, before: string, after: string): number {
  const b1 = squash(before);
  const b2 = squash(text.slice(Math.max(0, hit.start - CONTEXT_CHARS), hit.start));
  let back = 0;
  while (back < b1.length && back < b2.length && b1[b1.length - 1 - back] === b2[b2.length - 1 - back]) back++;
  const a1 = squash(after);
  const a2 = squash(text.slice(hit.end, hit.end + CONTEXT_CHARS));
  let forward = 0;
  while (forward < a1.length && forward < a2.length && a1[forward] === a2[forward]) forward++;
  return back + forward;
}

export interface LocateOptions {
  /** Whether one change may cover a paragraph break ("\n" in the target text). */
  allowMultiParagraph: boolean;
}

export function locateChanges(target: string, changes: TextChange[], options: LocateOptions):
  { located: LocatedChange[]; skipped: SkippedChange[] } {
  const located: LocatedChange[] = [];
  const skipped: SkippedChange[] = [];
  const skip = (change: TextChange, reason: string) => skipped.push({ id: change.id, clauseRef: change.clauseRef, reason });

  for (const change of changes) {
    const needle = change.kind === "insert" ? (change.anchor ?? "") : change.deleteText;
    if (!needle.trim()) { skip(change, "The change has no words to find."); continue; }
    const hits = findAll(target, needle);
    if (!hits.length) { skip(change, "These words are no longer in the file (it may have been edited since the review)."); continue; }
    let hit = hits[0]!;
    if (hits.length > 1) {
      const scored = hits.map(h => ({ h, score: contextScore(target, h, change.before, change.after) })).sort((x, y) => y.score - x.score);
      if (scored[0]!.score === scored[1]!.score) { skip(change, "These words appear more than once and the right place could not be told apart."); continue; }
      hit = scored[0]!.h;
    }
    if (change.kind !== "insert" && !options.allowMultiParagraph && target.slice(hit.start, hit.end).includes("\n")) {
      skip(change, "The change crosses a paragraph break, which cannot be marked in this file.");
      continue;
    }
    const at = change.kind === "insert" ? { start: hit.end, end: hit.end } : hit;
    located.push({ change, ...at, inserted: change.kind === "insert" ? ` ${change.insertText}` : change.insertText });
  }

  // Two changes may not touch the same words.
  located.sort((a, b) => a.start - b.start || a.end - b.end);
  const kept: LocatedChange[] = [];
  for (const item of located) {
    const previous = kept[kept.length - 1];
    // A pure insertion owns its point: nothing else may start there.
    if (previous && (item.start < previous.end || (previous.start === previous.end && item.start === previous.start))) {
      skip(item.change, "It overlaps another change.");
      continue;
    }
    kept.push(item);
  }
  return { located: kept, skipped };
}

/** The target text with the located changes accepted: what the file should read after a successful edit. */
export function acceptLocated(target: string, located: LocatedChange[]): string {
  let out = "";
  let pos = 0;
  for (const item of [...located].sort((a, b) => a.start - b.start)) {
    out += target.slice(pos, item.start) + item.inserted;
    pos = item.end;
  }
  return out + target.slice(pos);
}

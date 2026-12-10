import type { NativeDocText, NativeTextEdit } from "../../../platform/connectors/index.js";
import type { LocatedChange, SkippedChange, TextChange } from "./locate.js";
import { locateChanges } from "./locate.js";

export interface DocEditPlan {
  /** Edits in the order to send them (last position first, so earlier positions never shift). */
  edits: NativeTextEdit[];
  /** Edits that put the text back, valid only against the revision the edits produce. */
  inverse: NativeTextEdit[];
  applied: LocatedChange[];
  skipped: SkippedChange[];
}

/**
 * Plans direct text edits to a Google Doc from suggested changes located in its current text. Changes whose words
 * span something without text (an image, a chip) are skipped rather than deleting what LORA cannot see.
 */
export function planDocEdits(doc: NativeDocText, changes: TextChange[]): DocEditPlan {
  const { located, skipped } = locateChanges(doc.text, changes, { allowMultiParagraph: true });
  const applied: Array<LocatedChange & { from: number; to: number }> = [];
  const lastIndex = doc.indexOf.length - 1;
  for (const item of located) {
    const skip = (reason: string) => skipped.push({ id: item.change.id, clauseRef: item.change.clauseRef, reason });
    if (item.end > item.start) {
      const from = doc.indexOf[item.start]!;
      const to = doc.indexOf[item.end - 1]! + 1;
      if (to - from !== item.end - item.start) { skip("The words run around an image or other object, which LORA does not change."); continue; }
      // The document's final paragraph mark can never be deleted.
      if (item.end - 1 >= lastIndex) { skip("The change reaches the end of the document, which cannot be edited this way."); continue; }
      applied.push({ ...item, from, to });
    } else {
      if (item.start === 0) { skip("The insertion point could not be found."); continue; }
      const at = doc.indexOf[item.start - 1]! + 1;
      applied.push({ ...item, from: at, to: at });
    }
  }

  const edits: NativeTextEdit[] = [];
  for (const item of [...applied].sort((a, b) => b.from - a.from)) {
    if (item.to > item.from) edits.push({ kind: "delete", startIndex: item.from, endIndex: item.to });
    if (item.inserted) edits.push({ kind: "insert", index: item.from, text: item.inserted });
  }

  // Where each change sits after all edits: earlier changes shift later ones by (inserted − deleted).
  const inverseGroups: NativeTextEdit[][] = [];
  let shift = 0;
  for (const item of [...applied].sort((a, b) => a.from - b.from)) {
    const at = item.from + shift;
    const group: NativeTextEdit[] = [];
    if (item.inserted) group.push({ kind: "delete", startIndex: at, endIndex: at + item.inserted.length });
    if (item.to > item.from) group.push({ kind: "insert", index: at, text: doc.text.slice(item.start, item.end) });
    inverseGroups.push(group);
    shift += item.inserted.length - (item.to - item.from);
  }
  return { edits, inverse: inverseGroups.reverse().flat(), applied, skipped };
}

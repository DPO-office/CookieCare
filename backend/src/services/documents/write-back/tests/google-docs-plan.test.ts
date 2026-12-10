import assert from "node:assert/strict";
import test from "node:test";
import type { NativeTextEdit } from "../../../../platform/connectors/index.js";
import { docText } from "../../../../platform/connectors/providers/google/google-docs-agent.js";
import { planDocEdits } from "../google-docs-plan.js";
import type { TextChange } from "../locate.js";

const OBJECT = "￼";

/** A Google Doc as Docs indexes it: index 0 is the body start; each character (or inline object) is one index. */
class FakeDoc {
  chars: string[];
  constructor(paragraphs: string[]) {
    this.chars = ["<start>", ...paragraphs.flatMap(p => [...`${p}\n`])];
  }

  /** The documents.get body: text runs per paragraph, inline objects as their own element. */
  json() {
    const content: unknown[] = [{ endIndex: 1, sectionBreak: {} }];
    let index = 1;
    while (index < this.chars.length) {
      const start = index;
      const elements: unknown[] = [];
      let run = "";
      let runStart = index;
      const flush = () => { if (run) elements.push({ startIndex: runStart, endIndex: runStart + run.length, textRun: { content: run } }); run = ""; };
      for (;;) {
        const ch = this.chars[index]!;
        if (ch === OBJECT) { flush(); elements.push({ startIndex: index, endIndex: index + 1, inlineObjectElement: {} }); index++; runStart = index; continue; }
        run += ch;
        index++;
        if (ch === "\n") break;
      }
      flush();
      content.push({ startIndex: start, endIndex: index, paragraph: { elements } });
    }
    return { revisionId: "rev", title: "Doc", body: { content } };
  }

  apply(edits: NativeTextEdit[]) {
    for (const edit of edits) {
      if (edit.kind === "delete") this.chars.splice(edit.startIndex, edit.endIndex - edit.startIndex);
      else this.chars.splice(edit.index, 0, ...edit.text);
    }
  }

  text() {
    return this.chars.slice(1).join("");
  }
}

const change = (id: string, over: Partial<TextChange>): TextChange => ({ id, kind: "replace", deleteText: "", insertText: "", anchor: null,
  before: "", after: "", clauseRef: "", reason: "r", ...over });

test("edits land on the right words and the inverse restores the document exactly", () => {
  const doc = new FakeDoc([
    "1. Fees",
    "The Customer pays within 30 days. Interest accrues at 8%.",
    "2. Term",
    "Either party may end this on 30 days notice.",
    "3. Law",
  ]);
  const original = doc.text();
  const plan = planDocEdits({ revisionId: "rev", title: "Doc", ...docText(doc.json()) }, [
    change("a", { deleteText: "30 days", insertText: "45 days", before: "pays within " }),
    change("b", { kind: "delete", deleteText: "Interest accrues at 8%." }),
    change("c", { kind: "insert", anchor: "Either party may end this", insertText: "agreement" }),
    change("d", { deleteText: "notice.\n", insertText: "written notice.\n" }),
  ]);
  assert.deepEqual(plan.applied.map(a => a.change.id).sort(), ["a", "b", "c", "d"]);
  doc.apply(plan.edits);
  assert.equal(doc.text(), "1. Fees\nThe Customer pays within 45 days. \n2. Term\nEither party may end this agreement on 30 days written notice.\n3. Law\n");
  doc.apply(plan.inverse);
  assert.equal(doc.text(), original);
});

test("words around an image are not changed, and the end of the document is never deleted", () => {
  const doc = new FakeDoc([`See the logo${OBJECT} below for details.`, "Last line"]);
  const plan = planDocEdits({ revisionId: "rev", title: "Doc", ...docText(doc.json()) }, [
    change("img", { deleteText: "logo below", insertText: "mark below" }),
    change("end", { deleteText: "Last line\n", insertText: "x" }),
  ]);
  // "logo below" is found in the text (the image has no text) but spans the image, so it is skipped.
  assert.deepEqual(plan.applied, []);
  assert.deepEqual(plan.skipped.map(s => s.id).sort(), ["end", "img"]);
  assert.match(plan.skipped.find(s => s.id === "img")!.reason, /image/);
});

test("changes across a paragraph break are allowed in Google Docs", () => {
  const doc = new FakeDoc(["Clause one ends here.", "Clause two starts here."]);
  const plan = planDocEdits({ revisionId: "rev", title: "Doc", ...docText(doc.json()) },
    [change("m", { deleteText: "here. Clause two", insertText: "here; clause two" })]);
  doc.apply(plan.edits);
  assert.equal(doc.text(), "Clause one ends here; clause two starts here.\n");
});

import JSZip from "jszip";
import type { LocatedChange, SkippedChange, TextChange } from "./locate.js";
import { acceptLocated, locateChanges } from "./locate.js";
import type { XElement, XNode } from "./xml.js";
import { attribute, clone, element, findFirst, innerText, parseXml, serialize, textNode, XmlError } from "./xml.js";

/**
 * Marks suggested changes inside the user's own Word file as real tracked changes (w:del / w:ins) and margin comments
 * by a named author, leaving every other byte of the file as it was: styles, numbering, headers, tables and existing
 * tracked changes are untouched. The result is checked before it is returned: with every change accepted, its text
 * must equal the original text with exactly the applied changes.
 */

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MAIN_PART_TYPES = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
  "application/vnd.ms-word.document.macroEnabled.main+xml",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml",
  "application/vnd.ms-word.template.macroEnabledTemplate.main+xml",
];
const COMMENTS_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";
const COMMENTS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
const MAX_QUOTE = 300;

export class DocxEditError extends Error {}

export interface DocxEditOptions {
  author: string;
  date: Date;
  /** "edit": tracked deletions and insertions plus a comment each. "comment": comments only, the text is not changed. */
  mode: "edit" | "comment";
}

export interface DocxEditResult {
  bytes: Buffer;
  applied: string[];
  skipped: SkippedChange[];
}

interface Atom { run: XElement; parent: XElement; content: XElement; text: string; start: number; end: number }

/** Visible text of one run child, or null when it shows nothing (properties, field codes, drawings…). */
function atomText(node: XElement): string | null {
  switch (node.name) {
    case "w:t": return innerText(node);
    case "w:tab": case "w:ptab": return "\t";
    // A line break inside a paragraph: whitespace, but not a paragraph break ("\n").
    case "w:br": case "w:cr": return "\u000b";
    case "w:noBreakHyphen": return "‑";
    default: return null;
  }
}

/** The paragraph's visible text pieces in order. Deleted text and nested (text-box) paragraphs are not part of it. */
function paragraphAtoms(paragraph: XElement): Atom[] {
  const atoms: Atom[] = [];
  let pos = 0;
  const visit = (node: XElement) => {
    for (const child of node.children) {
      if (child.kind !== "el") continue;
      if (["w:p", "w:pPr", "w:rPr", "w:del", "w:moveFrom"].includes(child.name)) continue;
      if (child.name === "w:r") {
        for (const content of child.children) {
          if (content.kind !== "el") continue;
          const text = atomText(content);
          if (text === null || !text.length) continue;
          atoms.push({ run: child, parent: node, content, text, start: pos, end: pos + text.length });
          pos += text.length;
        }
        continue;
      }
      visit(child); // hyperlinks, insertions, content controls, simple fields, smart tags…
    }
  };
  visit(paragraph);
  return atoms;
}

function collectParagraphs(nodes: XNode[], out: XElement[] = []): XElement[] {
  for (const node of nodes) {
    if (node.kind !== "el") continue;
    if (node.name === "w:p") out.push(node);
    collectParagraphs(node.children, out);
  }
  return out;
}

const paragraphText = (p: XElement) => paragraphAtoms(p).map(a => a.text).join("");

function replaceNode(parent: XElement, old: XNode, ...replacements: XNode[]): void {
  const at = parent.children.indexOf(old);
  if (at < 0) throw new DocxEditError("Document structure changed unexpectedly while editing.");
  parent.children.splice(at, 1, ...replacements);
}

function insertAfter(parent: XElement, reference: XNode, ...nodes: XNode[]): void {
  const at = parent.children.indexOf(reference);
  if (at < 0) throw new DocxEditError("Document structure changed unexpectedly while editing.");
  parent.children.splice(at + 1, 0, ...nodes);
}

function insertBefore(parent: XElement, reference: XNode, ...nodes: XNode[]): void {
  const at = parent.children.indexOf(reference);
  if (at < 0) throw new DocxEditError("Document structure changed unexpectedly while editing.");
  parent.children.splice(at, 0, ...nodes);
}

const runProperties = (run: XElement) => run.children.find((c): c is XElement => c.kind === "el" && c.name === "w:rPr") ?? null;

function newRun(open: string, rPr: XElement | null, contents: XNode[]): XElement {
  return { kind: "el", name: "w:r", open: open.endsWith("/>") ? "<w:r>" : open, selfClosing: false,
    children: [...(rPr ? [clone(rPr)] : []), ...contents] };
}

const textElement = (text: string) => element("w:t", { "xml:space": "preserve" }, [textNode(text)]);

/** Splits a run with several visible pieces (text, tab, break…) into one run per piece, each with the same formatting. */
function explodeRun(run: XElement, parent: XElement): void {
  const contents = run.children.filter((c): c is XElement => c.kind === "el" && c.name !== "w:rPr");
  if (contents.length <= 1) return;
  const rPr = runProperties(run);
  replaceNode(parent, run, ...contents.map(content => newRun(run.open, rPr, [content])));
}

/** Makes `offset` fall between two runs (splitting a text run in two when it falls inside one). */
function splitAt(paragraph: XElement, offset: number): void {
  let atom = paragraphAtoms(paragraph).find(a => a.start < offset && offset < a.end);
  if (!atom || atom.content.name !== "w:t") return;
  explodeRun(atom.run, atom.parent);
  const content = atom.content;
  atom = paragraphAtoms(paragraph).find(a => a.content === content)!;
  const cut = offset - atom.start;
  const right = newRun(atom.run.open, runProperties(atom.run), [textElement(atom.text.slice(cut))]);
  replaceNode(atom.run, atom.content, textElement(atom.text.slice(0, cut)));
  insertAfter(atom.parent, atom.run, right);
}

/** The runs covering exactly [start, end) of the paragraph, each holding one visible piece. */
function isolate(paragraph: XElement, start: number, end: number): Atom[] {
  splitAt(paragraph, start);
  splitAt(paragraph, end);
  const inRange = () => paragraphAtoms(paragraph).filter(a => a.start >= start && a.end <= end);
  for (const atom of inRange()) explodeRun(atom.run, atom.parent);
  return inRange();
}

const wordDate = (date: Date) => date.toISOString().replace(/\.\d{3}Z$/, "Z");
const quote = (s: string) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > MAX_QUOTE ? `${flat.slice(0, MAX_QUOTE)}…` : flat;
};

export function commentText(change: TextChange, mode: "edit" | "comment"): string {
  const where = change.clauseRef ? `Clause ${change.clauseRef}: ` : "";
  if (mode === "edit") return `${where}${change.reason}`.trim();
  const proposal = change.kind === "replace" ? `Suggest replacing "${quote(change.deleteText)}" with "${quote(change.insertText)}".`
    : change.kind === "delete" ? `Suggest deleting "${quote(change.deleteText)}".`
      : `Suggest inserting "${quote(change.insertText)}" here.`;
  return `${where}${proposal} ${change.reason}`.trim();
}

/** Visible text of a Word file with every tracked change accepted: paragraphs joined by "\n". */
export async function docxText(bytes: Buffer): Promise<string> {
  const { tree } = await openMainPart(await JSZip.loadAsync(bytes));
  return collectParagraphs(tree).map(paragraphText).join("\n");
}

async function openMainPart(zip: JSZip): Promise<{ path: string; tree: XNode[] }> {
  const types = await zip.file("[Content_Types].xml")?.async("string");
  if (!types) throw new DocxEditError("This is not a Word document.");
  let path = "word/document.xml";
  for (const m of types.matchAll(/<Override\b[^>]*>/g)) {
    const tag = parseXml(m[0])[0] as XElement;
    if (MAIN_PART_TYPES.includes(attribute(tag, "ContentType") ?? "")) path = (attribute(tag, "PartName") ?? `/${path}`).replace(/^\//, "");
  }
  const xml = await zip.file(path)?.async("string");
  if (!xml) throw new DocxEditError("This Word document has no main text part.");
  const tree = parseXml(xml);
  const root = findFirst(tree, "w:document");
  if (!root || attribute(root, "xmlns:w") !== W_NS) {
    throw new DocxEditError("This Word document uses a format variant (Strict Open XML) that cannot be edited yet.");
  }
  return { path, tree };
}

function resolvePart(fromDir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = `${fromDir}${target}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop(); else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

/** Adds comments to the document's comments part, creating the part, its relationship and content type if needed. */
async function writeComments(zip: JSZip, mainPath: string, comments: XElement[]): Promise<void> {
  if (!comments.length) return;
  const dir = mainPath.includes("/") ? mainPath.slice(0, mainPath.lastIndexOf("/") + 1) : "";
  const relsPath = `${dir}_rels/${mainPath.slice(dir.length)}.rels`;
  let rels = await zip.file(relsPath)?.async("string")
    ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
  let commentsPath: string | null = null;
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = parseXml(m[0].endsWith("/>") ? m[0] : `${m[0].slice(0, -1)}/>`)[0] as XElement;
    if (attribute(tag, "Type") === COMMENTS_REL && attribute(tag, "TargetMode") !== "External") {
      commentsPath = resolvePart(dir, attribute(tag, "Target") ?? "comments.xml");
    }
  }
  if (!commentsPath) {
    let name = "comments.xml";
    for (let n = 1; zip.file(`${dir}${name}`); n++) name = `comments${n}.xml`;
    commentsPath = `${dir}${name}`;
    let rId = "rIdLora1";
    for (let n = 2; rels.includes(`Id="${rId}"`); n++) rId = `rIdLora${n}`;
    const relationship = `<Relationship Id="${rId}" Type="${COMMENTS_REL}" Target="${name}"/>`;
    rels = rels.includes("</Relationships>") ? rels.replace("</Relationships>", `${relationship}</Relationships>`)
      : rels.replace(/<Relationships([^>]*)\/>/, `<Relationships$1>${relationship}</Relationships>`);
    zip.file(relsPath, rels);
    const typesPath = "[Content_Types].xml";
    const types = (await zip.file(typesPath)!.async("string"));
    if (!types.includes(`PartName="/${commentsPath}"`)) {
      zip.file(typesPath, types.replace("</Types>", `<Override PartName="/${commentsPath}" ContentType="${COMMENTS_TYPE}"/></Types>`));
    }
  }
  const existing = await zip.file(commentsPath)?.async("string");
  const tree = parseXml(existing ?? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:comments xmlns:w="${W_NS}"></w:comments>`);
  const root = findFirst(tree, "w:comments");
  if (!root) throw new DocxEditError("The document's comments part could not be read.");
  if (root.selfClosing) { root.selfClosing = false; root.open = root.open.replace(/\s*\/>$/, ">"); }
  root.children.push(...comments);
  zip.file(commentsPath, serialize(tree));
}

function maxId(xml: string): number {
  let max = 0;
  for (const m of xml.matchAll(/\bw:id="(-?\d+)"/g)) max = Math.max(max, Number(m[1]));
  return max;
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export async function applyChangesToDocx(bytes: Buffer, changes: TextChange[], options: DocxEditOptions): Promise<DocxEditResult> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new DocxEditError("This file could not be opened as a Word document.");
  }
  let main: { path: string; tree: XNode[] };
  try {
    main = await openMainPart(zip);
  } catch (error) {
    if (error instanceof XmlError) throw new DocxEditError("This Word document could not be read.");
    throw error;
  }
  const paragraphs = collectParagraphs(main.tree);
  const texts = paragraphs.map(paragraphText);
  const original = texts.join("\n");
  const starts: number[] = [];
  texts.reduce((pos, text) => { starts.push(pos); return pos + text.length + 1; }, 0);
  const paragraphAt = (offset: number) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= offset) lo = mid; else hi = mid - 1; }
    return lo;
  };

  const { located, skipped } = locateChanges(original, changes, { allowMultiParagraph: false });
  // Revision and comment ids must not collide with any already in the package.
  let highest = 0;
  for (const file of Object.values(zip.files)) {
    if (!file.dir && /\.xml$/i.test(file.name)) highest = Math.max(highest, maxId(await file.async("string")));
  }
  let nextId = highest + 1;
  const date = wordDate(options.date);
  const initials = options.author.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 2).toUpperCase() || "L";
  const comments: XElement[] = [];
  const applied: LocatedChange[] = [];
  const commentElement = (id: string, change: TextChange): XElement =>
    element("w:comment", { "w:id": id, "w:author": options.author, "w:date": date, "w:initials": initials },
      [element("w:p", {}, [newRun("<w:r>", null, [textElement(commentText(change, options.mode))])])]);

  // Last change first: edits never shift the offsets of changes earlier in the text.
  for (const item of [...located].sort((a, b) => b.start - a.start)) {
    const index = paragraphAt(item.start);
    const paragraph = paragraphs[index]!;
    const from = item.start - starts[index]!;
    const to = item.end - starts[index]!;
    const commentId = String(nextId++);
    const markers = {
      start: element("w:commentRangeStart", { "w:id": commentId }),
      end: element("w:commentRangeEnd", { "w:id": commentId }),
      reference: newRun("<w:r>", null, [element("w:commentReference", { "w:id": commentId })]),
    };

    let first: { node: XNode; parent: XElement };
    let last: { node: XNode; parent: XElement };
    if (item.start === item.end) {
      splitAt(paragraph, from);
      const anchor = paragraphAtoms(paragraph).filter(a => a.end === from).pop();
      if (!anchor) { skipped.push({ id: item.change.id, clauseRef: item.change.clauseRef, reason: "The insertion point could not be marked." }); continue; }
      if (options.mode === "edit") {
        const ins = element("w:ins", { "w:id": String(nextId++), "w:author": options.author, "w:date": date },
          [insertionRun(runProperties(anchor.run), item.inserted)]);
        insertAfter(anchor.parent, anchor.run, ins);
        first = last = { node: ins, parent: anchor.parent };
      } else {
        // A comment on a point: an empty range right after the anchor words.
        insertAfter(anchor.parent, anchor.run, markers.start, markers.end, markers.reference);
        comments.push(commentElement(commentId, item.change));
        applied.push(item);
        continue;
      }
    } else {
      const atoms = isolate(paragraph, from, to);
      if (!atoms.length || atoms[0]!.start !== from || atoms[atoms.length - 1]!.end !== to) {
        skipped.push({ id: item.change.id, clauseRef: item.change.clauseRef, reason: "The words could not be marked in this file's layout." });
        continue;
      }
      if (options.mode === "edit") {
        const rPr = runProperties(atoms[0]!.run);
        const wrappers = atoms.map(atom => {
          if (atom.content.name === "w:t") {
            atom.content.name = "w:delText";
            atom.content.open = atom.content.open.replace(/^<w:t(?=[\s/>])/, "<w:delText");
          }
          const del = element("w:del", { "w:id": String(nextId++), "w:author": options.author, "w:date": date }, [atom.run]);
          replaceNode(atom.parent, atom.run, del);
          return { node: del as XNode, parent: atom.parent };
        });
        first = wrappers[0]!;
        last = wrappers[wrappers.length - 1]!;
        if (item.inserted) {
          const ins = element("w:ins", { "w:id": String(nextId++), "w:author": options.author, "w:date": date }, [insertionRun(rPr, item.inserted)]);
          insertAfter(last.parent, last.node, ins);
          last = { node: ins, parent: last.parent };
        }
      } else {
        first = { node: atoms[0]!.run, parent: atoms[0]!.parent };
        last = { node: atoms[atoms.length - 1]!.run, parent: atoms[atoms.length - 1]!.parent };
      }
    }
    insertBefore(first.parent, first.node, markers.start);
    insertAfter(last.parent, last.node, markers.end, markers.reference);
    comments.push(commentElement(commentId, item.change));
    applied.push(item);
  }

  const xml = serialize(main.tree);
  // Self-check before anything leaves this function.
  const reread = collectParagraphs(parseXml(xml)).map(paragraphText).join("\n");
  const expected = options.mode === "edit" ? acceptLocated(original, applied) : original;
  if (squash(reread) !== squash(expected)) {
    throw new DocxEditError("The edited document did not check out, so it was not saved. Nothing was changed.");
  }
  zip.file(main.path, xml);
  // Comments are added in document order (the loop above ran backwards).
  await writeComments(zip, main.path, comments.sort((a, b) => Number(attribute(a, "w:id")) - Number(attribute(b, "w:id"))));
  const out = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  return { bytes: out, applied: applied.map(a => a.change.id), skipped };
}

function insertionRun(rPr: XElement | null, text: string): XElement {
  const contents: XNode[] = [];
  text.split("\n").forEach((piece, i) => {
    if (i > 0) contents.push(element("w:br", {}));
    if (piece) contents.push(textElement(piece));
  });
  return newRun("<w:r>", rPr, contents);
}

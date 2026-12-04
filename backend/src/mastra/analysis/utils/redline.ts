import {
  CommentRangeEnd,
  CommentRangeStart,
  CommentReference,
  DeletedTextRun,
  Document,
  InsertedTextRun,
  Packer,
  Paragraph,
  TextRun,
  type ICommentOptions,
} from "docx";
import type { AnalysisDocument } from "../schemas/document.js";
import { findSection, sectionLabel } from "./render.js";

/**
 * Suggested changes to a document ("redlines"). The model PROPOSES a change; code checks the words to delete are
 * really in that clause, applies accepted changes to the original text, and renders the marked-up document. The model
 * never rewrites the document itself, so no paragraph can be dropped or silently changed.
 */
export interface Redline {
  id: string;
  sessionId: string;
  docId: string;
  /** The clause the change is in, as the reader sees it ("9.2"). */
  clauseRef: string;
  kind: "replace" | "delete" | "insert";
  /** Exact words removed (replace/delete); empty for insert. */
  deleteText: string;
  /** New words (replace/insert); empty for delete. */
  insertText: string;
  /** Where in the original text the change sits: the deleted words, or for an insert the point after `anchor`. */
  start: number;
  end: number;
  /** Insert only: the exact words the new text follows. */
  anchor: string | null;
  reason: string;
  /** Recorded results the change rests on (ledger entry ids); empty for a drafting-only change. */
  ledgerEntryIds: string[];
  /** Who proposed it: the skill (and version) whose run drafted it. */
  proposedBy: string;
  createdAt: string;
  status: "proposed" | "withdrawn";
}

export interface RedlineProposal {
  docId: string;
  clauseRef: string;
  deleteText?: string;
  insertText?: string;
  /** For a pure insertion: the exact words in the clause the new text goes after. */
  insertAfter?: string;
  reason: string;
  ledgerEntryIds?: string[];
}

/** Finds `needle` inside [from, to) of `text`, exactly, or ignoring differences in spacing. */
function locate(text: string, needle: string, from: number, to: number): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const area = text.slice(from, to);
  for (let i = area.indexOf(needle); i >= 0 && needle; i = area.indexOf(needle, i + 1)) out.push({ start: from + i, end: from + i + needle.length });
  if (out.length) return out;
  const words = needle.trim().split(/\s+/).filter(Boolean).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return [];
  const re = new RegExp(words.join("\\s+"), "g");
  for (const m of area.matchAll(re)) out.push({ start: from + m.index!, end: from + m.index! + m[0].length });
  return out;
}

const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end && b.start < a.end || (a.start === a.end && a.start > b.start && a.start < b.end) || (b.start === b.end && b.start > a.start && b.start < a.end);

const isWordChar = (ch: string | undefined) => !!ch && /[\p{L}\p{N}]/u.test(ch);

/** Surrounding word containing index `pos` (for clear error messages when a redline slices mid-word). */
function wordAround(text: string, pos: number): string {
  let s = pos;
  let e = pos;
  while (s > 0 && isWordChar(text[s - 1])) s--;
  while (e < text.length && isWordChar(text[e])) e++;
  return text.slice(s, e);
}

/** Checks one proposed change against the document and the changes already proposed. */
export function verifyProposal(doc: AnalysisDocument, p: RedlineProposal, existing: Redline[], knownLedgerIds: Set<string>):
  { ok: true; change: Pick<Redline, "kind" | "deleteText" | "insertText" | "start" | "end" | "anchor" | "clauseRef"> } | { ok: false; error: string } {
  const section = findSection(doc, p.clauseRef);
  if (!section || section.id === "s0") return { ok: false, error: `Clause "${p.clauseRef}" was not found in ${doc.name}. Use document_outline.` };
  const del = (p.deleteText ?? "").trim();
  const ins = (p.insertText ?? "").trim();
  if (!del && !ins) return { ok: false, error: "A change needs words to delete, words to insert, or both." };
  if (!p.reason.trim()) return { ok: false, error: "Give the reason for the change." };
  const unknown = (p.ledgerEntryIds ?? []).filter(id => !knownLedgerIds.has(id));
  if (unknown.length) return { ok: false, error: `These recorded results do not exist: ${unknown.join(", ")}. Use ledger_query for the ids.` };

  let at: { start: number; end: number };
  let anchor: string | null = null;
  if (del) {
    const hits = locate(doc.text, del, section.start, section.end);
    if (!hits.length) return { ok: false, error: `"${del.slice(0, 80)}" is not in clause ${p.clauseRef} word for word. Copy the words exactly (read_section).` };
    if (hits.length > 1) return { ok: false, error: `"${del.slice(0, 80)}" appears ${hits.length} times in clause ${p.clauseRef}; include more words so it is one place.` };
    at = hits[0]!;
    if (at.start > 0 && isWordChar(doc.text[at.start - 1]) && isWordChar(doc.text[at.start])) {
      return { ok: false, error: `deleteText starts in the middle of the word "${wordAround(doc.text, at.start)}". Include the whole word.` };
    }
    if (at.end < doc.text.length && isWordChar(doc.text[at.end - 1]) && isWordChar(doc.text[at.end])) {
      return { ok: false, error: `deleteText ends in the middle of the word "${wordAround(doc.text, at.end)}". Include the whole word.` };
    }
    if (ins) {
      if (at.start > 0 && isWordChar(doc.text[at.start - 1]) && isWordChar(ins[0])) {
        return { ok: false, error: `Inserting "${ins.slice(0, 40)}" right after "${wordAround(doc.text, at.start - 1)}" would join two words together. Include the whole word in deleteText.` };
      }
      if (at.end < doc.text.length && isWordChar(ins[ins.length - 1]) && isWordChar(doc.text[at.end])) {
        return { ok: false, error: `Inserting "${ins.slice(-40)}" right before "${wordAround(doc.text, at.end)}" would join two words together. Include the whole word in deleteText.` };
      }
    }
  } else {
    anchor = (p.insertAfter ?? "").trim();
    if (!anchor) return { ok: false, error: "For a pure insertion, give insertAfter: the exact words in the clause the new text follows." };
    const hits = locate(doc.text, anchor, section.start, section.end);
    if (hits.length !== 1) return { ok: false, error: hits.length ? `insertAfter appears ${hits.length} times in clause ${p.clauseRef}; include more words.`
      : `insertAfter "${anchor.slice(0, 80)}" is not in clause ${p.clauseRef} word for word.` };
    at = { start: hits[0]!.end, end: hits[0]!.end };
    if (at.end < doc.text.length && isWordChar(doc.text[at.end - 1]) && isWordChar(doc.text[at.end])) {
      return { ok: false, error: `insertAfter ends in the middle of the word "${wordAround(doc.text, at.end)}". End on a complete word or punctuation.` };
    }
  }
  const clash = existing.find(r => r.status === "proposed" && r.docId === doc.id && overlaps(r, at));
  if (clash) return { ok: false, error: `This overlaps an earlier change in clause ${clash.clauseRef} ("${(clash.deleteText || clash.insertText).slice(0, 60)}"). Withdraw it or change different words.` };
  return { ok: true, change: { kind: del && ins ? "replace" : del ? "delete" : "insert", deleteText: doc.text.slice(at.start, at.end) || "",
    insertText: ins, start: at.start, end: at.end, anchor, clauseRef: section.ref ?? sectionLabel(section).slice(0, 40) } };
}

export interface Segment {
  kind: "same" | "del" | "ins";
  text: string;
  /** Present on del/ins segments produced by applyRedlines: lets DOCX attach margin comments and HTML show reasons. */
  redlineId?: string;
  clauseRef?: string;
  reason?: string;
}

/** The original text with the proposed changes applied in order: unchanged, deleted and inserted pieces. */
export function applyRedlines(text: string, redlines: Redline[]): Segment[] {
  const live = redlines.filter(r => r.status === "proposed").sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Segment[] = [];
  let pos = 0;
  for (const r of live) {
    if (r.start < pos) continue; // never happens after verifyProposal; kept as a guard
    if (r.start > pos) out.push({ kind: "same", text: text.slice(pos, r.start) });
    const meta = { redlineId: r.id, clauseRef: r.clauseRef, reason: r.reason };
    if (r.end > r.start) out.push({ kind: "del", text: text.slice(r.start, r.end), ...meta });
    if (r.insertText) out.push({ kind: "ins", text: (r.kind === "insert" ? " " : "") + r.insertText, ...meta });
    pos = r.end;
  }
  if (pos < text.length) out.push({ kind: "same", text: text.slice(pos) });
  return out;
}

/** Plain text produced when every proposed change is accepted (useful for verifying grammar/spacing and tests). */
export function acceptRedlines(text: string, redlines: Redline[]): string {
  return applyRedlines(text, redlines).filter(s => s.kind !== "del").map(s => s.text).join("");
}

/** Chat / Markdown: ~~deleted~~ **inserted**. */
export function renderMarkdown(segments: Segment[]): string {
  return segments.map(s => s.kind === "same" ? s.text : s.text.split("\n").map(line => !line.trim() ? line
    : s.kind === "del" ? `~~${line}~~` : `**${line}**`).join("\n")).join("");
}

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A standalone HTML page: deletions red and struck through, insertions green and bold, with hover reasons. */
export function renderHtml(title: string, segments: Segment[]): string {
  const body = segments.map(s => {
    const t = escape(s.text).replace(/\n/g, "<br>\n");
    const tip = s.reason ? ` title="${escape(`${s.clauseRef ? `Clause ${s.clauseRef}: ` : ""}${s.reason}`)}"` : "";
    return s.kind === "same" ? t : s.kind === "del" ? `<del style="color:#b91c1c"${tip}>${t}</del>` : `<ins style="color:#15803d;font-weight:bold;text-decoration:none"${tip}>${t}</ins>`;
  }).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title></head>` +
    `<body style="font-family:Georgia,serif;line-height:1.6;max-width:820px;margin:40px auto">\n<h1 style="font-size:20px">${escape(title)}</h1>\n${body}\n</body></html>`;
}

/** A Word document with real tracked changes and margin drafting comments (accept or reject each one in Word). */
export async function renderDocx(title: string, segments: Segment[], author = "LORA"): Promise<Buffer> {
  const now = new Date();
  const date = now.toISOString();
  const initials = author.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "LO";
  let revId = 1;
  let nextCommentId = 0;
  const paragraphs: Paragraph[] = [];
  const comments: ICommentOptions[] = [];
  type ParaChild = TextRun | InsertedTextRun | DeletedTextRun | CommentRangeStart | CommentRangeEnd | CommentReference;
  let runs: ParaChild[] = [];
  let activeComment: { redlineId: string; id: number } | null = null;

  const closeComment = () => {
    if (!activeComment) return;
    runs.push(new CommentRangeEnd(activeComment.id));
    runs.push(new CommentReference(activeComment.id));
    activeComment = null;
  };

  const openCommentIfNeeded = (s: Segment) => {
    if (s.kind === "same" || !s.reason?.trim()) {
      closeComment();
      return;
    }
    const key = s.redlineId ?? `anon-${nextCommentId + 1}`;
    if (activeComment && activeComment.redlineId === key) return;
    closeComment();
    const cid = ++nextCommentId;
    activeComment = { redlineId: key, id: cid };
    runs.push(new CommentRangeStart(cid));
    const heading = [s.clauseRef ? `Clause ${s.clauseRef}` : null, s.redlineId ? `[${s.redlineId}]` : null].filter(Boolean).join(" ");
    comments.push({
      id: cid,
      author,
      initials,
      date: now,
      children: [
        new Paragraph({
          children: heading
            ? [new TextRun({ text: `${heading}: `, bold: true }), new TextRun(s.reason.trim())]
            : [new TextRun(s.reason.trim())],
        }),
      ],
    });
  };

  const push = (kind: Segment["kind"], text: string) => {
    if (!text) return;
    if (kind === "same") runs.push(new TextRun(text));
    else if (kind === "ins") runs.push(new InsertedTextRun({ text, id: revId++, author, date }));
    else runs.push(new DeletedTextRun({ text, id: revId++, author, date }));
  };

  for (const s of segments) {
    openCommentIfNeeded(s);
    const lines = s.text.split("\n");
    lines.forEach((line, i) => {
      if (i > 0) { paragraphs.push(new Paragraph({ children: runs })); runs = []; }
      push(s.kind, line);
    });
  }
  closeComment();
  paragraphs.push(new Paragraph({ children: runs }));
  const doc = new Document({
    title,
    features: { trackRevisions: true },
    ...(comments.length ? { comments: { children: comments } } : {}),
    sections: [{ children: paragraphs }],
  });
  return Buffer.from(await Packer.toBuffer(doc));
}

/**
 * The suggestion as the app's document editor stores it. Accepting replaces `originalText` in the stored text and
 * refuses when it occurs more than once, so the text is widened (whole words on both sides) until it is unique in
 * the document; `proposedText` carries the same surrounding words.
 */
export function editorSuggestion(text: string, r: Redline): { originalText: string; proposedText: string } {
  let start = r.start, end = r.end;
  const count = (s: string) => { let n = 0; for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + 1)) n++; return n; };
  const widen = () => {
    const before = text.slice(0, start).match(/\S+\s*$/)?.[0] ?? (start > 0 ? text.slice(start - 1, start) : "");
    const after = text.slice(end).match(/^\s*\S+/)?.[0] ?? (end < text.length ? text.slice(end, end + 1) : "");
    if (!before && !after) return false;
    start -= before.length; end += after.length;
    return true;
  };
  while ((end === start || count(text.slice(start, end)) !== 1) && widen()) { /* widen until unique */ }
  const originalText = text.slice(start, end);
  const insert = r.kind === "insert" ? ` ${r.insertText}` : r.insertText;
  const proposedText = text.slice(start, r.start) + insert + text.slice(r.end, end);
  return { originalText, proposedText };
}

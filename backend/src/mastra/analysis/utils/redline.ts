import {
  AlignmentType,
  CommentRangeEnd,
  CommentRangeStart,
  CommentReference,
  DeletedTextRun,
  Document,
  Footer,
  InsertedTextRun,
  Packer,
  PageNumber,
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
  /** Optional: the status name a picked skill gives the change (e.g. "REDLINED_TO_FALLBACK"). */
  label?: string;
  /** Optional: internal rationale for the user's team; never written into the document. */
  internalNote?: string;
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

/* ── Structured Legal Document Reflow (for DOCX & HTML exports) ─────────── */

type LineChunk = Segment;
interface RawLine {
  chunks: LineChunk[];
  plain: string;
  trimmed: string;
  hasEdit: boolean;
}

type BlockKind = "doc-title" | "section-heading" | "sub-heading" | "bullet" | "sub-clause" | "clause" | "body";

interface StructuredBlock {
  kind: BlockKind;
  indentLevel: number;
  chunks: LineChunk[];
  plain: string;
}

/** Standalone page-number footers extracted from PDFs (replaced by real Word page numbers in Footer). */
const PAGE_FURNITURE_RE = /^(?:page\s+\d+(?:\s+of\s+\d+)?|-\s*\d+\s*-|\d+\s+of\s+\d+)$/i;

/** Split segments on `\n` into raw visual lines, preserving every redline segment & metadata. */
function segmentsToLines(segments: Segment[]): RawLine[] {
  const lines: RawLine[] = [{ chunks: [], plain: "", trimmed: "", hasEdit: false }];
  for (const seg of segments) {
    const parts = seg.text.split("\n");
    parts.forEach((part, idx) => {
      if (idx > 0) lines.push({ chunks: [], plain: "", trimmed: "", hasEdit: false });
      if (!part) return;
      const cur = lines[lines.length - 1]!;
      cur.chunks.push({ ...seg, text: part });
      cur.plain += part;
      if (seg.kind !== "same") cur.hasEdit = true;
    });
  }
  for (const line of lines) line.trimmed = line.plain.trim();
  return lines;
}

const isDocTitleLine = (t: string) =>
  t.length >= 6 &&
  t.length <= 95 &&
  (
    /^(?:MASTER\s+SERVICE\s+AGREEMENT|SERVICE\s+LEVEL\s+AGREEMENT(?:\s*\(SLA\))?(?:\s+ADDENDUM)?|SLA\s+TERMS\s+AND\s+CONDITIONS|DATA\s+PROCESSING\s+(?:AGREEMENT|ADDENDUM)|NON-DISCLOSURE\s+AGREEMENT|MUTUAL\s+NON-DISCLOSURE\s+AGREEMENT|STATEMENT\s+OF\s+WORK)$/i.test(t) ||
    /^(?:[A-Z][A-Za-z0-9.,&\s]{2,40}\s+)?Service\s+Level\s+Agreement\s*\(SLA\)\s*Addendum$/i.test(t) ||
    /^(?:Appendix|Exhibit|Schedule|Annex)\s+[A-Z0-9]+(?:\s*[–—-]\s*.+)?$/i.test(t)
  );

const isNumberedHeadingOnly = (t: string) =>
  t.length <= 95 &&
  !/[.;]$/.test(t) &&
  !/\.\s+[A-Z]/.test(t.replace(/^\d+(?:\.\d+)*\.?\s+/, "")) &&
  /^(?:\d+(?:\.\d+)*\.?)\s+[A-Z][^\n]{2,85}$/.test(t) &&
  !/\b(?:shall|will|agrees|acknowledges|understands|provides|reserves|may|must|is|are|was|were|has|have)\b/i.test(t);

const isSubLabelLine = (t: string) =>
  t.length >= 3 &&
  t.length <= 75 &&
  (
    /^[A-Z][A-Za-z0-9\s/()&,'-]{2,65}:$/.test(t) ||
    /^(?:Provisioning Responsibilities Agreement|Notes to Service Level Table|Minimum Site Contact Requirements|Additional Documents included.*|Service Level Table)$/i.test(t)
  );

const isBulletLine = (t: string) => /^[•●▪◦‣]\s*/.test(t) || /^-\s+[A-Z]/.test(t);
const isNumberedClauseStart = (t: string) =>
  /^(?:\d+(?:\.\d+)*\.?|\([a-z0-9]{1,3}\)|Note\s+\d+\s*[–—-])\s+\S/.test(t);
const isDefinedTermLine = (t: string) => /^[“"][A-Z][^”"]{1,55}[”"]\s+(?:means|shall mean|refers to|is the)\b/.test(t);
const isContactFooterLine = (t: string) =>
  /^(?:©?\s*\d{4}\s+\w|\d{3,5}\s+[A-Z].*(?:Street|St\.|Ave|Road|Blvd|Suite)|(?:Los Angeles|New York|San Francisco|London)\b|(?:Telephone|Phone|Tel|Fax):|www\.|https?:\/\/)/i.test(t);

/**
 * Reflows PDF-extracted visual lines into true legal document paragraphs while preserving
 * every tracked deletion, insertion, and comment span intact.
 */
function buildStructuredBlocks(segments: Segment[]): StructuredBlock[] {
  const rawLines = segmentsToLines(segments);
  const blocks: StructuredBlock[] = [];
  let current: LineChunk[] = [];
  let currentPlain = "";
  let prevTrimmed = "";

  const normalizeChunkSpacing = (chunks: LineChunk[]): LineChunk[] => {
    const merged: LineChunk[] = [];
    for (const c of chunks) {
      const prev = merged[merged.length - 1];
      if (prev && prev.kind === "same" && c.kind === "same") {
        prev.text += c.text;
      } else {
        merged.push({ ...c });
      }
    }
    return merged.map((c, idx) => {
      if (c.kind !== "same") return c;
      let text = c.text.replace(/[ \t]{2,}/g, " ");
      if (idx === 0) text = text.replace(/^\s+/, "");
      if (idx === merged.length - 1) text = text.replace(/\s+$/, "");
      return { ...c, text };
    }).filter(c => c.text.length > 0);
  };

  const classify = (plain: string): { kind: BlockKind; indentLevel: number } => {
    const t = plain.trim();
    if (isDocTitleLine(t)) return { kind: "doc-title", indentLevel: 0 };
    if (isSubLabelLine(t)) return { kind: "sub-heading", indentLevel: 0 };
    if (isBulletLine(t)) return { kind: "bullet", indentLevel: 1 };
    if (isNumberedHeadingOnly(t)) {
      const m = /^(\d+(?:\.\d+)*)/.exec(t);
      const depth = m ? m[1]!.split(".").filter(p => p !== "0").length : 1;
      return { kind: depth <= 1 ? "section-heading" : "sub-heading", indentLevel: 0 };
    }
    if (/^\([a-z0-9]{1,3}\)\s+/i.test(t)) return { kind: "sub-clause", indentLevel: 2 };
    if (/^\d+\.\d+\.\d+\.?\s+/.test(t)) return { kind: "sub-clause", indentLevel: 1 };
    if (isNumberedClauseStart(t)) return { kind: "clause", indentLevel: 0 };
    return { kind: "body", indentLevel: 0 };
  };

  const flush = () => {
    if (!current.length) return;
    const cleaned = normalizeChunkSpacing(current);
    const plain = cleaned.map(c => c.text).join("").trim();
    if (plain) {
      const { kind, indentLevel } = classify(plain);
      blocks.push({ kind, indentLevel, chunks: cleaned, plain });
    }
    current = [];
    currentPlain = "";
    prevTrimmed = "";
  };

  const appendToCurrent = (line: RawLine) => {
    const trimmedChunks = line.chunks.map((c, idx) => {
      if (c.kind !== "same") return c;
      let text = c.text;
      if (idx === 0) text = text.replace(/^\s+/, "");
      if (idx === line.chunks.length - 1) text = text.replace(/\s+$/, "");
      return { ...c, text };
    }).filter(c => c.text.length > 0);
    if (!trimmedChunks.length) return;

    if (current.length) {
      // Heal hyphenated line-wraps like "non-\nstandard" -> "non-standard" when unchanged
      const last = current[current.length - 1]!;
      const first = trimmedChunks[0]!;
      const isHyphenWrap = last.kind === "same" && first.kind === "same" &&
        /[a-zA-Z]-$/.test(last.text) && /^[a-z]/.test(first.text);
      if (!isHyphenWrap) {
        const needsSpace = !/\s$/.test(last.text) && !/^\s/.test(first.text);
        if (needsSpace) current.push({ kind: "same", text: " " });
      }
    }
    current.push(...trimmedChunks);
    currentPlain = (currentPlain ? `${currentPlain} ` : "") + line.trimmed;
    prevTrimmed = line.trimmed;
  };

  for (const line of rawLines) {
    // Drop inline PDF page numbers when they contain no edits (they move to real Word page footers).
    if (!line.hasEdit && PAGE_FURNITURE_RE.test(line.trimmed)) continue;

    // Blank line always ends current paragraph.
    if (!line.trimmed) {
      flush();
      continue;
    }

    const t = line.trimmed;
    const prevWasHeadingOrLabel =
      Boolean(prevTrimmed) &&
      (isDocTitleLine(prevTrimmed) || isNumberedHeadingOnly(prevTrimmed) || isSubLabelLine(prevTrimmed) || isContactFooterLine(prevTrimmed));

    const startsNewBlock =
      prevWasHeadingOrLabel ||
      isDocTitleLine(t) ||
      isNumberedHeadingOnly(t) ||
      isSubLabelLine(t) ||
      isBulletLine(t) ||
      isNumberedClauseStart(t) ||
      isDefinedTermLine(t) ||
      isContactFooterLine(t) ||
      // Short standalone sentence-ending paragraph followed by a fresh capital starter (e.g., standalone survival clause)
      (Boolean(prevTrimmed) && /[.?!:”"]$/.test(prevTrimmed) && prevTrimmed.length < 58 && /^[A-Z“"]/.test(t) &&
        !/^(?:The|This|In|If|Any|All|Each|Such|Broadcore|Customer|However|Furthermore)\b/.test(t) === false &&
        prevTrimmed.length < 48);

    if (startsNewBlock && current.length) flush();
    appendToCurrent(line);
  }
  flush();
  return blocks;
}

/** Splits an initial bold clause prefix (e.g. "1.4 Emergency Services, 911." or "7.3 Broadcore may terminate") from body text. */
function splitClauseLeadIn(text: string): { lead: string; rest: string } | null {
  // Pattern 1: "1.4 Emergency Services, 911. Rest..." or "23.0 Confidentiality. Rest..."
  const titled = /^(\d+(?:\.\d+)*\.?\s+[A-Z][A-Za-z0-9\s,&/()-]{1,48}[.:])\s+([\s\S]+)$/.exec(text);
  if (titled) return { lead: `${titled[1]!} `, rest: titled[2]! };
  // Pattern 2: Just a clause number "7.1 Customer agrees..." or "(a) Customer shall..."
  const numOnly = /^((?:\d+(?:\.\d+)*\.?|\([a-z0-9]{1,3}\)|Note\s+\d+\s*[–—-])\s+)([\s\S]+)$/i.exec(text);
  if (numOnly) return { lead: numOnly[1]!, rest: numOnly[2]! };
  return null;
}

/** A standalone HTML page: structured legal typography with red deletions, green insertions, and hover reasons. */
export function renderHtml(title: string, segments: Segment[]): string {
  const blocks = buildStructuredBlocks(segments);
  const renderChunk = (s: LineChunk, boldLead?: boolean) => {
    const t = escape(s.text);
    const tip = s.reason ? ` title="${escape(`${s.clauseRef ? `Clause ${s.clauseRef}: ` : ""}${s.reason}`)}"` : "";
    if (s.kind === "del") return `<del class="del"${tip}>${t}</del>`;
    if (s.kind === "ins") return `<ins class="ins"${tip}>${t}</ins>`;
    if (boldLead) {
      const split = splitClauseLeadIn(s.text);
      if (split) return `<strong>${escape(split.lead)}</strong>${escape(split.rest)}`;
    }
    return t;
  };

  const parts: string[] = [];
  let inList = false;
  for (const b of blocks) {
    if (b.kind !== "bullet" && inList) { parts.push("</ul>"); inList = false; }
    if (b.kind === "bullet") {
      if (!inList) { parts.push("<ul>"); inList = true; }
      const chunks = b.chunks.map((c, idx) =>
        idx === 0 && c.kind === "same" ? { ...c, text: c.text.replace(/^[•●▪◦‣-]\s*/, "") } : c
      );
      parts.push(`<li>${chunks.map(c => renderChunk(c)).join("")}</li>`);
      continue;
    }
    const inner = b.chunks.map((c, idx) => renderChunk(c, idx === 0 && (b.kind === "clause" || b.kind === "sub-clause"))).join("");
    if (b.kind === "doc-title") parts.push(`<h1 class="doc-title">${inner}</h1>`);
    else if (b.kind === "section-heading") parts.push(`<h2 class="sec-h">${inner}</h2>`);
    else if (b.kind === "sub-heading") parts.push(`<h3 class="sub-h">${inner}</h3>`);
    else if (b.kind === "sub-clause") parts.push(`<p class="sub-clause indent-${b.indentLevel}">${inner}</p>`);
    else parts.push(`<p>${inner}</p>`);
  }
  if (inList) parts.push("</ul>");

  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title><style>
body{font-family:"Calibri","Segoe UI",Georgia,sans-serif;font-size:14px;line-height:1.65;color:#1a1a1a;max-width:820px;margin:40px auto;padding:0 28px}
h1.doc-title{font-size:18px;font-weight:700;text-align:center;letter-spacing:0.02em;margin:28px 0 16px}
h2.sec-h{font-size:15px;font-weight:700;margin:22px 0 8px}
h3.sub-h{font-size:14px;font-weight:700;margin:16px 0 6px}
p{margin:0 0 10px;text-align:left}
p.indent-1{margin-left:20px}
p.indent-2{margin-left:36px}
ul{margin:4px 0 12px 24px;padding:0}
li{margin-bottom:5px}
del.del{color:#b91c1c;text-decoration:line-through;background:#fef2f2;padding:0 2px;border-radius:2px}
ins.ins{color:#15803d;font-weight:600;text-decoration:none;background:#f0fdf4;padding:0 2px;border-radius:2px}
</style></head><body>\n${parts.join("\n")}\n</body></html>`;
}

/** A properly formatted Word document with real tracked changes, margin drafting comments, reflowed paragraphs, and legal hierarchy. */
export async function renderDocx(title: string, segments: Segment[], author = "LORA"): Promise<Buffer> {
  const now = new Date();
  const date = now.toISOString();
  const initials = author.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "LO";
  let revId = 1;
  let nextCommentId = 0;
  const paragraphs: Paragraph[] = [];
  const comments: ICommentOptions[] = [];
  type ParaChild = TextRun | InsertedTextRun | DeletedTextRun | CommentRangeStart | CommentRangeEnd | CommentReference;

  const blocks = buildStructuredBlocks(segments);
  const FONT = "Calibri";
  const BODY_SIZE = 21; // 10.5pt

  let activeComment: { redlineId: string; id: number } | null = null;
  const closeComment = (runs: ParaChild[]) => {
    if (!activeComment) return;
    runs.push(new CommentRangeEnd(activeComment.id));
    runs.push(new CommentReference(activeComment.id));
    activeComment = null;
  };

  const openCommentIfNeeded = (s: Segment, runs: ParaChild[]) => {
    if (s.kind === "same" || !s.reason?.trim()) {
      closeComment(runs);
      return;
    }
    const key = s.redlineId ?? `anon-${nextCommentId + 1}`;
    if (activeComment && activeComment.redlineId === key) return;
    closeComment(runs);
    const cid = ++nextCommentId;
    activeComment = { redlineId: key, id: cid };
    runs.push(new CommentRangeStart(cid));
    // The reader sees the clause, never the system's change id.
    const heading = s.clauseRef ? `Clause ${s.clauseRef}` : "";
    comments.push({
      id: cid,
      author,
      initials,
      date: now,
      children: [
        new Paragraph({
          children: heading
            ? [new TextRun({ text: `${heading}: `, bold: true, font: FONT, size: 19 }), new TextRun({ text: s.reason.trim(), font: FONT, size: 19 })]
            : [new TextRun({ text: s.reason.trim(), font: FONT, size: 19 })],
        }),
      ],
    });
  };

  for (const block of blocks) {
    const runs: ParaChild[] = [];
    const isHeading = block.kind === "doc-title" || block.kind === "section-heading" || block.kind === "sub-heading";
    const fontSize = block.kind === "doc-title" ? 26 : block.kind === "section-heading" ? 22 : BODY_SIZE;

    if (block.kind === "bullet") {
      runs.push(new TextRun({ text: "•  ", font: FONT, size: BODY_SIZE }));
    }

    block.chunks.forEach((chunk, idx) => {
      openCommentIfNeeded(chunk, runs);
      let text = chunk.text;
      if (block.kind === "bullet" && idx === 0 && chunk.kind === "same") {
        text = text.replace(/^[•●▪◦‣-]\s*/, "");
      }
      if (!text) return;

      if (chunk.kind === "same") {
        if (!isHeading && idx === 0 && (block.kind === "clause" || block.kind === "sub-clause")) {
          const split = splitClauseLeadIn(text);
          if (split) {
            runs.push(new TextRun({ text: split.lead, bold: true, font: FONT, size: fontSize }));
            runs.push(new TextRun({ text: split.rest, font: FONT, size: fontSize }));
            return;
          }
        }
        runs.push(new TextRun({ text, bold: isHeading, font: FONT, size: fontSize }));
      } else if (chunk.kind === "ins") {
        runs.push(new InsertedTextRun({ text, id: revId++, author, date }));
      } else {
        runs.push(new DeletedTextRun({ text, id: revId++, author, date }));
      }
    });

    // Close any comment that does not continue into the next block (safe per-paragraph boundary unless same redline continues)
    if (block.kind === "doc-title") {
      paragraphs.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        keepNext: true,
        spacing: { before: paragraphs.length ? 320 : 0, after: 200, line: 276 },
        children: runs,
      }));
    } else if (block.kind === "section-heading") {
      paragraphs.push(new Paragraph({
        keepNext: true,
        spacing: { before: 240, after: 100, line: 276 },
        children: runs,
      }));
    } else if (block.kind === "sub-heading") {
      paragraphs.push(new Paragraph({
        keepNext: true,
        spacing: { before: 160, after: 80, line: 276 },
        children: runs,
      }));
    } else if (block.kind === "bullet") {
      paragraphs.push(new Paragraph({
        indent: { left: 540, hanging: 220 },
        spacing: { after: 80, line: 264 },
        children: runs,
      }));
    } else if (block.kind === "sub-clause") {
      paragraphs.push(new Paragraph({
        indent: { left: block.indentLevel === 2 ? 640 : 360 },
        spacing: { after: 120, line: 264 },
        children: runs,
      }));
    } else {
      paragraphs.push(new Paragraph({
        spacing: { after: 120, line: 264 },
        children: runs,
      }));
    }
  }

  if (activeComment) {
    const tailRuns: ParaChild[] = [];
    closeComment(tailRuns);
    paragraphs.push(new Paragraph({ children: tailRuns }));
  }

  const doc = new Document({
    title,
    features: { trackRevisions: true },
    ...(comments.length ? { comments: { children: comments } } : {}),
    sections: [{
      properties: {
        page: { margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } },
      },
      footers: {
        default: new Footer({
          children: [
            new Paragraph({
              alignment: AlignmentType.CENTER,
              children: [
                new TextRun({ text: "Page ", font: FONT, size: 18, color: "667085" }),
                new TextRun({ children: [PageNumber.CURRENT], font: FONT, size: 18, color: "667085" }),
                new TextRun({ text: " of ", font: FONT, size: 18, color: "667085" }),
                new TextRun({ children: [PageNumber.TOTAL_PAGES], font: FONT, size: 18, color: "667085" }),
              ],
            }),
          ],
        }),
      },
      children: paragraphs.length ? paragraphs : [new Paragraph({ children: [] })],
    }],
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

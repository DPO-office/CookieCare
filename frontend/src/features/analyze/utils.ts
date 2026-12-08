import React, { useMemo, useSyncExternalStore } from "react";
import { markdownToHtml } from "../../shared/utils/markdownToHtml";
import type { EvidenceCitation } from "./types";
import type { StreamingStore } from "./streamingStore";

export function parseBoldText(text: string): React.ReactNode[] {
  const parts = text.split(/\*\*([^*]+)\*\*/g);
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      return React.createElement("strong", { key: i, className: "font-semibold text-gray-900" }, part);
    }
    return part;
  });
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Extract normalized section numbers (e.g., "19.2", "23", "7.1") and page numbers from a reference label. */
function extractRefTokens(label: string): { sections: string[]; pages: number[] } {
  const sections: string[] = [];
  const pages: number[] = [];

  for (const m of label.matchAll(/\bp(?:age|p)?\.?\s*(\d{1,4})\b/gi)) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) pages.push(n);
  }
  const withoutPages = label.replace(/\bp(?:age|p)?\.?\s*\d{1,4}\b/gi, " ");
  for (const m of withoutPages.matchAll(/\b(\d{1,3}(?:\.\d{1,3})*)\b/g)) {
    const raw = m[1]!;
    sections.push(raw);
    if (raw.endsWith(".0")) sections.push(raw.slice(0, -2));
  }
  return { sections: [...new Set(sections)], pages: [...new Set(pages)] };
}

function findMatchingCitation(
  refLabel: string,
  citations: EvidenceCitation[]
): EvidenceCitation | null {
  if (!citations.length) return null;
  const { sections, pages } = extractRefTokens(refLabel);
  const appendixMatch = /\b((?:Appendix|Exhibit|Schedule|Annex)\s+[A-Z0-9]+)\b/i.exec(refLabel);
  const appendixNeedle = appendixMatch ? appendixMatch[1]!.toLowerCase().replace(/\s+/g, " ") : null;

  // Prefer citations from the matching Appendix/Exhibit/Schedule when the label specifies one.
  const ordered = appendixNeedle
    ? [
        ...citations.filter((c) => c.where.toLowerCase().includes(appendixNeedle)),
        ...citations.filter((c) => !c.where.toLowerCase().includes(appendixNeedle)),
      ]
    : citations;

  // 1. Exact section match inside citation.where (e.g., "19.2" matches "Section 19.2" or "19.2, p. 12")
  for (const sec of sections) {
    const escaped = sec.replace(/\./g, "\\.");
    const re = new RegExp(`(^|[^\\d.])${escaped}(?:\\.0)?(?![\\d.])`);
    const found = ordered.find((c) => re.test(c.where));
    if (found) return found;
  }
  // 2. Match section against opening of quote text (e.g., "23.0 Confidentiality")
  for (const sec of sections) {
    const escaped = sec.replace(/\./g, "\\.");
    const re = new RegExp(`(^|[^\\d.])${escaped}(?:\\.0)?(?![\\d.])`);
    const found = ordered.find((c) => re.test(c.text.slice(0, 100)));
    if (found) return found;
  }
  // 3. Match appendix/exhibit/schedule heading directly when no subsection matched
  if (appendixNeedle) {
    const found = ordered.find((c) => c.where.toLowerCase().includes(appendixNeedle));
    if (found) return found;
  }
  // 4. Fallback: match by page number if cited explicitly (e.g., "p. 12")
  for (const p of pages) {
    const found = ordered.find((c) => c.page === p);
    if (found) return found;
  }
  return null;
}

/**
 * Matches legal citations anywhere in prose — both parenthetical and bare:
 * - Parenthetical: (§23), (§19.2, p. 12), (Section 19.2), (Sections 7.8, 8.2, 9.6),
 *   (Clause 4.1(a)), (Article 28(3)(b)), (7.1, p. 4), (Appendix A, 3.4, p. 26), (p. 12)
 * - Bare in prose: §23, §§32.8–32.9, Section 19.2, Sections 7.8, 8.2 and 9.6,
 *   Clause 4.1(a), Article 28(3)(b), Appendix A, Section 3.4, Schedule 1, Exhibit B
 */
const NUM_REF = "\\d+(?:\\.\\d+)*(?:\\([a-z0-9ivx]+\\))*";
const NUM_LIST = `${NUM_REF}(?:\\s*(?:,|and|&|[-–])\\s*${NUM_REF})*`;
const PAGE_TAIL = "(?:\\s*[,;]\\s*pp?\\.?\\s*\\d+(?:\\s*[-–]\\s*\\d+)?)?";

const CORE_NAMED =
  `(?:(?:Appendix|Exhibit|Schedule|Annex)\\s+[A-Z0-9]+(?:\\s*,\\s*(?:(?:Sections?|Sec\\.|Clauses?|§§?)\\s*)?${NUM_REF})?` +
  `|(?:Sections?|Sec\\.|Clauses?|Articles?|Art\\.|Paragraphs?|Para\\.)\\s+${NUM_LIST}` +
  `|§§?\\s*${NUM_LIST})`;

const PAREN_CITATION =
  `\\(((?:${CORE_NAMED}|${NUM_REF}\\s*,\\s*pp?\\.?\\s*\\d+(?:\\s*[-–]\\s*\\d+)?|pp?\\.?\\s*\\d+(?:\\s*[-–]\\s*\\d+)?)${PAGE_TAIL})\\)`;

const BARE_CITATION = `\\b(${CORE_NAMED}${PAGE_TAIL})`;
const BARE_SECTION_SYMBOL = `(§§?\\s*${NUM_LIST}${PAGE_TAIL})`;

const INLINE_CITATION_RE = new RegExp(
  `${PAREN_CITATION}|${BARE_SECTION_SYMBOL}|${BARE_CITATION}`,
  "g"
);

const SKIP_TAGS_OPEN = /^<(?:code|pre|a|button|script|style|sup|h[1-6])\b/i;
const SKIP_TAGS_CLOSE = /^<\/(?:code|pre|a|button|script|style|sup|h[1-6])\b/i;

/**
 * Upgrades legal citations throughout rendered HTML into interactive citation chips
 * (`span.md-inline-citation`) while leaving tags, headings, links, and code blocks untouched.
 */
function decorateInlineCitations(html: string, citations: EvidenceCitation[] = []): string {
  const defaultDoc = citations[0]?.docName ?? "Reviewed Document";
  const parts = html.split(/(<[^>]+>)/g);
  let skipDepth = 0;

  return parts
    .map((part) => {
      if (part.startsWith("<")) {
        if (SKIP_TAGS_OPEN.test(part) && !/\/>$/.test(part)) {
          skipDepth++;
        } else if (SKIP_TAGS_CLOSE.test(part)) {
          skipDepth = Math.max(0, skipDepth - 1);
        }
        return part;
      }
      if (skipDepth > 0 || !part.trim()) return part;

      return part.replace(INLINE_CITATION_RE, (fullMatch, parenInner?: string, symMatch?: string, bareMatch?: string) => {
        const label = (parenInner ?? symMatch ?? bareMatch ?? "").trim();
        if (!label || label.length > 56) return fullMatch;
        const matched = findMatchingCitation(label, citations);
        const docName = matched?.docName ?? defaultDoc;
        const pointer = matched?.where ?? label;
        const quote = matched?.text ?? "";
        const citationId = matched?.id ?? "";
        const hasQuote = Boolean(quote);

        return (
          `<span class="md-inline-citation${hasQuote ? " has-quote" : ""}" ` +
          `role="button" tabindex="0" ` +
          `data-citation-id="${escapeAttr(citationId)}" ` +
          `data-doc="${escapeAttr(docName)}" ` +
          `data-pointer="${escapeAttr(pointer)}" ` +
          `data-label="${escapeAttr(label)}" ` +
          `data-quote="${escapeAttr(quote)}">` +
          `${escapeAttr(label)}` +
          `</span>`
        );
      });
    })
    .join("");
}

export const ReportMessageContent = React.memo(function ReportMessageContent({
  text,
  citations,
}: {
  text: string;
  citations?: EvidenceCitation[];
}) {
  const html = useMemo(() => decorateInlineCitations(markdownToHtml(text), citations), [text, citations]);
  return React.createElement("div", {
    className: "md-content",
    dangerouslySetInnerHTML: { __html: html },
  });
});

/**
 * Live stream text — subscribes to the external store and renders the
 * markdown AS IT ARRIVES (headings, bold, lists, tables), instead of showing
 * raw `##`/`**`/`|` source until the stream completes and then snapping to
 * formatted output.
 */
export function StreamingPlainText({ store }: { store: StreamingStore }) {
  const text = useSyncExternalStore(store.subscribe, store.getText, store.getText);
  const html = useMemo(() => (text ? markdownToHtml(text) : ""), [text]);
  if (!text) return null;
  return React.createElement("div", {
    className: "md-content",
    dangerouslySetInnerHTML: { __html: html },
  });
}

export function renderContentText(text: string, citations?: EvidenceCitation[]): React.ReactElement {
  return React.createElement(ReportMessageContent, { text, citations });
}

import type { AnalysisDocument } from "../schemas/document.js";
import type { EvidenceCitation } from "../schemas/trace.js";
import { pageAt } from "./segment.js";

const NUM_REF = "\\d+(?:\\.\\d+)*(?:\\([a-z0-9ivx]+\\))*";
const NUM_LIST = `${NUM_REF}(?:\\s*(?:,|and|&|[-–])\\s*${NUM_REF})*`;
const PAGE_TAIL = "(?:\\s*[,;]\\s*pp?\\.?\\s*\\d+(?:\\s*[-–]\\s*\\d+)?)?";
const CORE_NAMED =
  `(?:(?:Appendix|Exhibit|Schedule|Annex)\\s+[A-Z0-9]+(?:\\s*,\\s*(?:(?:Sections?|Sec\\.|Clauses?|§§?)\\s*)?${NUM_REF})?` +
  `|(?:Sections?|Sec\\.|Clauses?|Articles?|Art\\.|Paragraphs?|Para\\.)\\s+${NUM_LIST}` +
  `|§§?\\s*${NUM_LIST})`;

const RESPONSE_REF_RE = new RegExp(
  `\\(((?:${CORE_NAMED}|${NUM_REF}\\s*,\\s*pp?\\.?\\s*\\d+(?:\\s*[-–]\\s*\\d+)?)${PAGE_TAIL})\\)` +
    `|(§§?\\s*${NUM_LIST}${PAGE_TAIL})` +
    `|\\b(${CORE_NAMED}${PAGE_TAIL})`,
  "g"
);

/**
 * Resolves one section/clause/page reference (e.g. "§21.1", "Section 19.2", "Appendix A, 3.4, p. 26")
 * against the session's uploaded documents and returns an exact byte-grounded EvidenceCitation.
 */
export function resolveSectionCitation(
  allDocs: AnalysisDocument[],
  rawRef: string,
  playbookDocId?: string | null
): EvidenceCitation | null {
  const ref = rawRef.trim();
  if (!ref || ref.length > 100) return null;

  const docs = allDocs
    .filter(d => !d.fetched && !d.derivedFrom && !/^(?:skillrules-|standard-|standardgen-)/.test(d.id))
    .sort((a, b) => {
      const aPb = a.id === playbookDocId || Boolean(a.profile?.isPlaybook);
      const bPb = b.id === playbookDocId || Boolean(b.profile?.isPlaybook);
      if (aPb !== bPb) return aPb ? 1 : -1;
      return a.order - b.order;
    });
  if (!docs.length) return null;

  const pageMatch = /\bpp?\.?\s*(\d{1,4})\b/i.exec(ref);
  const requestedPage = pageMatch ? Number(pageMatch[1]) : null;
  const appendixMatch = /\b((?:Appendix|Exhibit|Schedule|Annex)\s+[A-Z0-9]+)\b/i.exec(ref);
  const requestedAppendix = appendixMatch ? appendixMatch[1]!.toLowerCase().replace(/\s+/g, " ") : null;

  const withoutPage = ref.replace(/\bpp?\.?\s*\d{1,4}(?:\s*[-–]\s*\d{1,4})?\b/gi, " ");
  const numTokens: string[] = [];
  for (const m of withoutPage.matchAll(/\b(\d{1,3}(?:\.\d{1,3})*)\b/g)) {
    const n = m[1]!;
    numTokens.push(n);
    if (n.endsWith(".0")) numTokens.push(n.slice(0, -2));
    else if (!n.includes(".")) numTokens.push(`${n}.0`);
  }
  const uniqueNums = [...new Set(numTokens)];
  const normRef = (s: string) =>
    s.trim().replace(/^(?:sections?|sec\.|clauses?|articles?|art\.|§§?)\s*/i, "").replace(/\.$/, "").toLowerCase();

  const buildResult = (doc: AnalysisDocument, start: number, end: number, whereLabel: string): EvidenceCitation => {
    const safeStart = Math.max(0, Math.min(start, doc.text.length));
    let safeEnd = Math.min(doc.text.length, Math.max(safeStart, Math.min(end, safeStart + 1200)));
    if (safeEnd < Math.min(end, doc.text.length)) {
      const lastSpace = doc.text.lastIndexOf(" ", safeEnd);
      if (lastSpace > safeStart + 200) safeEnd = lastSpace;
    }
    const text = doc.text.slice(safeStart, safeEnd);
    const page = pageAt(doc.pageBreaks, safeStart);
    return {
      id: `sec:${doc.id}:${safeStart}:${safeEnd}`,
      docId: doc.id,
      docName: doc.name,
      page,
      start: safeStart,
      end: safeEnd,
      text,
      where: page && !/\bp\.?\s*\d+/i.test(whereLabel) ? `${whereLabel} · p. ${page}` : whereLabel,
    };
  };

  for (const doc of docs) {
    const sections = doc.sections.filter(s => s.id !== "s0");
    const appendixSections = requestedAppendix
      ? sections.filter(s => `${s.ref ?? ""} ${s.heading}`.toLowerCase().includes(requestedAppendix))
      : [];
    const appendixRange = appendixSections.length
      ? { start: appendixSections[0]!.start, end: Math.max(...appendixSections.map(s => s.end)) }
      : null;

    if (uniqueNums.length) {
      const candidates = sections.filter(s => {
        if (appendixRange && (s.start < appendixRange.start || s.start > appendixRange.end)) return false;
        const r = s.ref ? normRef(s.ref) : "";
        const h = normRef(s.heading);
        return uniqueNums.some(n => {
          const nl = n.toLowerCase();
          return r === nl || h === nl || h.startsWith(`${nl} `) || h.startsWith(`${nl}. `) || h.startsWith(`${nl}:`);
        });
      });
      const chosen = requestedPage
        ? candidates.find(s => pageAt(doc.pageBreaks, s.start) === requestedPage) ?? candidates[0]
        : candidates[0];
      if (chosen) {
        const rawHeading = chosen.heading?.trim() || chosen.ref || ref;
        const shortLabel = rawHeading.length > 64 && chosen.ref ? `Section ${chosen.ref}` : rawHeading;
        const appendixPrefix =
          appendixMatch && !shortLabel.toLowerCase().includes(requestedAppendix!)
            ? `${appendixMatch[1]!.replace(/\s+/g, " ")}, `
            : "";
        return buildResult(doc, chosen.start, chosen.end, `${appendixPrefix}${shortLabel}`);
      }

      const searchStart = appendixRange?.start ?? 0;
      const searchEnd = appendixRange?.end ?? doc.text.length;
      const slice = doc.text.slice(searchStart, searchEnd);
      const appendixPrefix = appendixMatch ? `${appendixMatch[1]!.replace(/\s+/g, " ")}, ` : "";
      for (const n of uniqueNums) {
        const esc = n.replace(/\./g, "\\.");
        // Primary: start of line (covers "21.1 Broadcore...", "21.1. Title", "Section 21.1:", or standalone "21.1\n...")
        const lineRe = new RegExp(
          `(?:^|[\\n\\f])\\s*(?:(?:Section|Clause|Article|§)\\s*)?${esc}(?:\\.0)?(?:\\.(?!\\d)|\\s|:|–|-|$)`,
          "i"
        );
        // Secondary: mid-line clause boundary in PDFs where line breaks collapsed (requires dotted sub-clause like 21.1)
        const inlineRe = n.includes(".")
          ? new RegExp(`(?:^|[.;\\n\\f])\\s*(?:(?:Section|Clause|Article|§)\\s*)?${esc}(?:\\.(?!\\d)|\\s+)(?=[A-Z"(])`)
          : null;
        const m = lineRe.exec(slice) ?? (inlineRe ? inlineRe.exec(slice) : null);
        if (m) {
          const offsetTrim = m[0].search(/[^\s\n\f.;]/);
          const absStart = searchStart + m.index + (offsetTrim >= 0 ? offsetTrim : 0);
          const nextBreak = doc.text.indexOf("\n\n", absStart + 40);
          const absEnd = nextBreak > absStart ? Math.min(nextBreak + 400, absStart + 1000) : absStart + 800;
          return buildResult(doc, absStart, absEnd, `${appendixPrefix}Section ${n}`);
        }
      }
    }

    if (appendixSections.length) {
      const s = appendixSections[0]!;
      return buildResult(doc, s.start, s.end, s.heading?.trim() || s.ref || ref);
    }

    if (requestedPage && doc.pageBreaks.length >= requestedPage) {
      const pStart = doc.pageBreaks[requestedPage - 1] ?? 0;
      const pEnd = doc.pageBreaks[requestedPage] ?? doc.text.length;
      return buildResult(doc, pStart, pEnd, `Page ${requestedPage}`);
    }
  }
  return null;
}

/**
 * Extracts all clause/section citations mentioned in a generated response and attaches their exact
 * original text from the uploaded documents onto the response's `citations` array.
 */
export function attachCitedSectionPassages(
  responseText: string,
  existing: EvidenceCitation[] | undefined,
  documents: AnalysisDocument[],
  playbookDocId?: string | null,
  maxTotal = 60
): EvidenceCitation[] {
  const byKey = new Map<string, EvidenceCitation>();
  for (const c of existing ?? []) {
    byKey.set(`${c.docId}:${c.start}:${c.end}`, c);
  }
  if (!responseText.trim() || !documents.length) return [...byKey.values()];

  // Strip fenced code blocks (like JSON audit trails) so we only resolve citations from prose/tables.
  const withoutCode = responseText.replace(/```[\s\S]*?```/g, " ");
  const seenRefs = new Set<string>();
  for (const match of withoutCode.matchAll(RESPONSE_REF_RE)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (!raw || raw.length > 56) continue;
    // Expand multi-section lists like "Sections 7.8, 8.2 and 9.6" or ranges like "§§32.8–32.9" into individual tokens.
    const prefix = /^(Sections?|Sec\.|Clauses?|Articles?|Art\.|§§?)\s*/i.exec(raw)?.[1] ?? "";
    const parts = raw.replace(/^(Sections?|Sec\.|Clauses?|Articles?|Art\.|§§?)\s*/i, "")
      .split(/\s*(?:,|\band\b|&|[-–])\s*/i)
      .map(p => p.trim())
      .filter(Boolean);
    const candidates = parts.length > 1 && parts.every(p => /^\d/.test(p))
      ? parts.map(p => (prefix ? `${prefix} ${p}` : p))
      : [raw];

    for (const ref of candidates) {
      const norm = ref.toLowerCase();
      if (seenRefs.has(norm)) continue;
      seenRefs.add(norm);
      const resolved = resolveSectionCitation(documents, ref, playbookDocId);
      if (!resolved) continue;
      const key = `${resolved.docId}:${resolved.start}:${resolved.end}`;
      if (!byKey.has(key)) byKey.set(key, resolved);
      if (byKey.size >= maxTotal) return [...byKey.values()];
    }
  }
  return [...byKey.values()];
}

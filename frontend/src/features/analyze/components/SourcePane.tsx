import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";
import { fetchSourcePassage, fetchSourcePdf, type SourcePassage } from "../api/analyzeApi";
import { PdfDocumentPane } from "../compare/components/PdfDocumentPane";
import { usePdfPageMap } from "../compare/hooks/usePdfPageMap";
import type { EvidenceCitation } from "../types";
import { LibraryModalOverlay } from "./LibraryModalColumns";

const NO_CHANGED_CLAUSES = new Set<string>();

export function SourcePane({ authToken, sessionId, citation, onClose }: {
  authToken: string; sessionId: string; citation: EvidenceCitation; onClose: () => void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const [passage, setPassage] = useState<SourcePassage | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [loading, setLoading] = useState(true);
  const [showText, setShowText] = useState(false);
  const [error, setError] = useState("");
  const pdf = usePdfPageMap(file);
  const target = useMemo(() => citation.page ? { page: citation.page, text: citation.text } : undefined, [citation]);

  useEffect(() => {
    const previous = document.activeElement;
    closeButton.current?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, []);

  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    setPassage(null);
    setFile(null);
    setError("");
    setShowText(false);
    async function load() {
      try {
        const result = await fetchSourcePassage(authToken, sessionId, citation, request.signal);
        if (request.signal.aborted) return;
        if (result.quote !== citation.text) throw new Error("The source no longer matches this recorded quote.");
        setPassage(result);
        if (result.pdf && citation.page) {
          const original = await fetchSourcePdf(authToken, citation, request.signal).catch(() => null);
          if (!request.signal.aborted) setFile(original);
        }
      } catch (err) {
        if (!request.signal.aborted) setError(err instanceof Error ? err.message : "Could not load the source.");
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => request.abort();
  }, [authToken, sessionId, citation]);

  return (
    <LibraryModalOverlay label={`Source · ${citation.docName}`} placement="right" onClose={onClose}>
      <aside className="flex h-full w-full max-w-[640px] flex-col overflow-hidden rounded-2xl bg-white shadow-xl"
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
        <header className="flex shrink-0 items-center gap-2 border-b border-[#EAECF0] px-4 py-3">
          <div className="min-w-0 flex-1"><h2 className="truncate text-sm font-semibold text-[#101828]">{citation.docName}</h2>
            <p className="text-xs text-[#667085]">{citation.where}</p></div>
          <button ref={closeButton} type="button" aria-label="Close source" className="rounded-md p-2 text-[#475467] hover:bg-[#F2F4F7]" onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <div className="shrink-0 space-y-2 px-4 py-3">
          <blockquote className="max-h-28 overflow-auto border-l-2 border-[#7F83E5] pl-3 text-sm leading-relaxed text-[#344054]">{citation.text}</blockquote>
          {file && <button type="button" className="text-xs font-medium text-[#4146A6] underline" onClick={() => setShowText(value => !value)}>
            {showText ? "Show PDF" : "Show extracted text"}
          </button>}
          {loading && <p role="status" className="text-xs text-[#667085]">Loading source…</p>}
          {error && <p role="alert" className="text-xs text-[#B42318]">{error}</p>}
        </div>
        {file && !showText ? (
          <PdfDocumentPane file={file} filename={citation.docName} label="Source" side="A" activeClause={null}
            citation={target} allClauses={[]} allChangedClauseIds={NO_CHANGED_CLAUSES}
            pdfMap={pdf.map} mapStatus={pdf.status} mapError={pdf.error} />
        ) : passage ? (
          <div className="min-h-0 flex-1 overflow-auto border-t border-[#EAECF0] bg-[#F9FAFB] p-4">
            {passage.pdf && !file && !loading && <p className="mb-2 text-xs text-[#667085]">Original PDF unavailable. Showing extracted text.</p>}
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[#344054]">
              {passage.before}<mark className="bg-[#FFF2B3] text-[#101828]">{passage.quote}</mark>{passage.after}
            </p>
          </div>
        ) : null}
      </aside>
    </LibraryModalOverlay>
  );
}

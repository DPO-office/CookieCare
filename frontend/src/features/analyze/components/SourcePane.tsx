import { useEffect, useMemo, useRef, useState } from "react";
import { FileText, Loader2, X } from "lucide-react";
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
      <aside
        className="flex h-full w-full max-w-[740px] flex-col overflow-hidden rounded-2xl bg-white shadow-2xl"
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
      >
        {/* Unified single header — no duplicated title bar or redundant upper quote block */}
        <header className="flex shrink-0 items-center gap-3 border-b border-[#EAECF0] bg-white px-4 py-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#4F5BD9]">
            <FileText className="h-4 w-4" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[14px] font-semibold leading-tight text-[#101828]">
              {citation.docName}
            </h2>
            <p className="mt-0.5 truncate text-[12px] leading-tight text-[#667085]">
              {citation.where}
            </p>
          </div>
          {file && (
            <div
              className="flex shrink-0 items-center rounded-lg border border-[#EAECF0] bg-[#F9FAFB] p-0.5 text-[11.5px] font-medium"
              role="tablist"
              aria-label="Source view mode"
            >
              <button
                type="button"
                role="tab"
                aria-selected={!showText}
                onClick={() => setShowText(false)}
                className={`cursor-pointer rounded-md px-2.5 py-1 transition-colors ${
                  !showText ? "bg-white font-semibold text-[#101828] shadow-xs" : "text-[#667085] hover:text-[#101828]"
                }`}
              >
                PDF
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={showText}
                onClick={() => setShowText(true)}
                className={`cursor-pointer rounded-md px-2.5 py-1 transition-colors ${
                  showText ? "bg-white font-semibold text-[#101828] shadow-xs" : "text-[#667085] hover:text-[#101828]"
                }`}
              >
                Text
              </button>
            </div>
          )}
          <button
            ref={closeButton}
            type="button"
            aria-label="Close source"
            className="cursor-pointer rounded-lg p-1.5 text-[#667085] transition-colors hover:bg-[#F2F4F7] hover:text-[#101828]"
            onClick={onClose}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        {error && (
          <div role="alert" className="shrink-0 border-b border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#B42318]">
            {error}
          </div>
        )}

        {loading && !file && !passage ? (
          <div role="status" className="flex flex-1 items-center justify-center gap-2 bg-[#F7F8FC] text-[13px] text-[#667085]">
            <Loader2 className="h-4 w-4 animate-spin text-[#4F5BD9]" aria-hidden="true" />
            <span>Loading source…</span>
          </div>
        ) : file && !showText ? (
          <PdfDocumentPane
            file={file}
            filename={citation.docName}
            label="Source"
            side="A"
            hideHeader
            activeClause={null}
            citation={target}
            allClauses={[]}
            allChangedClauseIds={NO_CHANGED_CLAUSES}
            pdfMap={pdf.map}
            mapStatus={pdf.status}
            mapError={pdf.error}
          />
        ) : passage ? (
          <div className="min-h-0 flex-1 overflow-auto bg-[#F9FAFB] p-5">
            {passage.pdf && !file && !loading && (
              <p className="mb-3 rounded-lg border border-[#EAECF0] bg-white px-3 py-2 text-xs text-[#667085]">
                Original PDF unavailable. Showing extracted text.
              </p>
            )}
            <div className="rounded-xl border border-[#EAECF0] bg-white p-5 shadow-xs">
              <p className="whitespace-pre-wrap break-words text-[13.5px] leading-7 text-[#344054]">
                {passage.before}
                <mark className="rounded bg-[#EEF2FF] px-1 py-0.5 text-[#101828] ring-1 ring-[#4F5BD9]/30">
                  {passage.quote}
                </mark>
                {passage.after}
              </p>
            </div>
          </div>
        ) : null}
      </aside>
    </LibraryModalOverlay>
  );
}

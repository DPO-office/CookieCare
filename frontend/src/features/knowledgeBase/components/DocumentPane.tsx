import { memo, useEffect, useRef, useState } from "react";
import { ExternalLink, Loader2, PanelRightClose, ZoomIn, ZoomOut } from "lucide-react";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import pdfjsWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { fetchPdfBytes } from "../api/kbApi";

let pdfjsInstance: typeof import("pdfjs-dist") | null = null;

async function getPdfJs() {
  if (pdfjsInstance) return pdfjsInstance;
  const pdfjs = await import("pdfjs-dist");
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;
  }
  pdfjsInstance = pdfjs;
  return pdfjs;
}

interface DocumentPaneProps {
  authToken: string;
  sourceId: string;
  versionId: string;
  pdfUrl: string;
  page: number | null;
  onClose: () => void;
}

const ZOOM_MIN = 0.6;
const ZOOM_MAX = 2.4;
const ZOOM_STEP = 0.15;
const PANE_PADDING_X = 24;

interface PdfPageCanvasProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  targetWidth: number;
  defaultAspect: number;
  isVisible: boolean;
  isHighlighted: boolean;
}

const PdfPageCanvas = memo(function PdfPageCanvas({
  doc,
  pageNumber,
  targetWidth,
  defaultAspect,
  isVisible,
  isHighlighted,
}: PdfPageCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [aspect, setAspect] = useState(defaultAspect);
  const [rendered, setRendered] = useState(false);

  const width = Math.max(200, Math.round(targetWidth));
  const height = Math.round(width * aspect);

  useEffect(() => {
    if (!isVisible) {
      setRendered(false);
      return;
    }

    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy["render"]> | null = null;

    (async () => {
      try {
        const pdfPage = await doc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const pageAspect = baseViewport.height / baseViewport.width;
        setAspect(pageAspect);

        const cssScale = width / baseViewport.width;
        const cssViewport = pdfPage.getViewport({ scale: cssScale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        canvas.width = Math.max(1, Math.floor(cssViewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(cssViewport.height * dpr));
        canvas.style.width = `${Math.round(cssViewport.width)}px`;
        canvas.style.height = `${Math.round(cssViewport.height)}px`;

        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx || cancelled) return;

        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const transform = dpr !== 1 ? ([dpr, 0, 0, dpr, 0, 0] as [number, number, number, number, number, number]) : undefined;
        renderTask = pdfPage.render({
          canvasContext: ctx,
          viewport: cssViewport,
          transform,
        } as Parameters<PDFPageProxy["render"]>[0]);
        await renderTask.promise;
        if (!cancelled) setRendered(true);
      } catch (err: unknown) {
        const name = (err as { name?: string })?.name;
        if (name !== "RenderingCancelledException" && !cancelled) {
          console.error(`[DocumentPane] Page ${pageNumber} render failed:`, err);
        }
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [doc, pageNumber, width, isVisible]);

  return (
    <div
      data-kb-pdf-page={pageNumber}
      className={`relative mx-auto mb-3 overflow-hidden rounded-sm bg-white transition-shadow duration-200 ${
        isHighlighted
          ? "ring-2 ring-[#4F5BD9]/45 shadow-[0_2px_10px_rgba(79,91,217,0.12)]"
          : "shadow-[0_1px_3px_rgba(16,24,40,0.08)]"
      }`}
      style={{ width, height }}
    >
      {isVisible && !rendered && (
        <div className="absolute inset-0 flex items-center justify-center bg-white">
          <Loader2 className="h-4 w-4 animate-spin text-[#98A2B3]" />
        </div>
      )}
      {isVisible && (
        <canvas
          ref={canvasRef}
          className="block"
          style={{ opacity: rendered ? 1 : 0 }}
        />
      )}
      <span className="pointer-events-none absolute bottom-1.5 right-2 rounded bg-black/35 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white">
        {pageNumber}
      </span>
    </div>
  );
});

/**
 * Persistent PDF viewer for the Ingestion Review Workspace.
 *
 * Loads the PDF ONCE per (sourceId, versionId) via pdfjs-dist and lazily renders
 * only visible pages (±1 page buffer). Clicking different articles simply scrolls
 * to the target page in ~1ms instead of destroying/remounting an <iframe>.
 * Falls back gracefully to an <iframe> only if pdf.js cannot fetch the bytes.
 */
export const DocumentPane = memo(function DocumentPane({
  authToken,
  sourceId,
  versionId,
  pdfUrl,
  page,
  onClose,
}: DocumentPaneProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [defaultAspect, setDefaultAspect] = useState(1.414); // A4 fallback
  const [loading, setLoading] = useState(true);
  const [useIframeFallback, setUseIframeFallback] = useState(false);
  const [paneWidth, setPaneWidth] = useState(520);
  const [zoom, setZoom] = useState(1);
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [activeScrollPage, setActiveScrollPage] = useState<number>(page ?? 1);

  // Keep latest pdfUrl in a ref so signed-URL refreshes never trigger a PDF reload.
  const initialPdfUrlRef = useRef(pdfUrl);
  initialPdfUrlRef.current = pdfUrl;

  // Load the PDF document ONCE per (sourceId, versionId).
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    let loadedDoc: PDFDocumentProxy | null = null;

    setLoading(true);
    setUseIframeFallback(false);
    setDoc(null);
    setNumPages(0);

    (async () => {
      try {
        const pdfjs = await getPdfJs();
        if (cancelled) return;

        let proxy: PDFDocumentProxy | null = null;
        // Prefer same-origin authenticated proxy so S3/Spaces CORS rules never block pdf.js.
        if (authToken) {
          try {
            const bytes = await fetchPdfBytes(authToken, sourceId, versionId, controller.signal);
            if (cancelled) return;
            proxy = await pdfjs.getDocument({ data: bytes }).promise;
          } catch {
            if (cancelled) return;
          }
        }

        // Secondary attempt: direct signed URL (works when bucket CORS allows GET).
        if (!proxy && initialPdfUrlRef.current) {
          proxy = await pdfjs.getDocument({ url: initialPdfUrlRef.current }).promise;
        }

        if (!proxy || cancelled) {
          await proxy?.destroy().catch(() => {});
          return;
        }

        const firstPage = await proxy.getPage(1);
        if (cancelled) {
          await proxy.destroy().catch(() => {});
          return;
        }

        const vp = firstPage.getViewport({ scale: 1 });
        loadedDoc = proxy;
        setDefaultAspect(vp.height / vp.width);
        setNumPages(proxy.numPages);
        setDoc(proxy);
        setLoading(false);
      } catch {
        if (!cancelled) {
          setUseIframeFallback(true);
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (loadedDoc) {
        void loadedDoc.destroy().catch(() => {});
      }
    };
  }, [authToken, sourceId, versionId]);

  // Measure pane width — debounced so sidebar collapse/expand animations don't re-render canvases mid-frame.
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const measure = () => {
      const next = Math.max(220, el.clientWidth - PANE_PADDING_X);
      setPaneWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };

    measure();
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(measure, 120);
    });
    ro.observe(el);
    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
    };
  }, [doc]);

  // Lazily render only visible pages (±1 page margin).
  useEffect(() => {
    const root = scrollerRef.current;
    if (!root || !doc || numPages === 0) return;

    const visible = new Set<number>();
    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        let topMost: number | null = null;
        for (const entry of entries) {
          const p = Number((entry.target as HTMLElement).dataset.kbPdfPage);
          if (!p) continue;
          if (entry.isIntersecting) {
            if (!visible.has(p)) { visible.add(p); changed = true; }
            if (topMost === null || p < topMost) topMost = p;
          } else if (visible.has(p)) {
            visible.delete(p);
            changed = true;
          }
        }
        if (changed) setVisiblePages(new Set(visible));
        if (topMost !== null) setActiveScrollPage(topMost);
      },
      { root, rootMargin: "500px 0px" },
    );

    root.querySelectorAll<HTMLElement>("[data-kb-pdf-page]").forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [doc, numPages]);

  // Jump cleanly to the selected article's page — instant, zero iframe teardown.
  useEffect(() => {
    if (!page || !doc || !scrollerRef.current) return;
    const clamped = Math.min(Math.max(1, page), numPages || page);
    setActiveScrollPage(clamped);

    // Ensure the target page and its neighbor start rendering immediately.
    setVisiblePages((prev) => {
      if (prev.has(clamped)) return prev;
      const next = new Set(prev);
      next.add(clamped);
      if (clamped > 1) next.add(clamped - 1);
      if (clamped < numPages) next.add(clamped + 1);
      return next;
    });

    const target = scrollerRef.current.querySelector<HTMLElement>(`[data-kb-pdf-page="${clamped}"]`);
    if (target) {
      scrollerRef.current.scrollTop = Math.max(0, target.offsetTop - 12);
    }
  }, [page, doc, numPages]);

  const externalHref = `${pdfUrl}${page ? `#page=${page}` : ""}`;
  const displayPage = page ?? activeScrollPage;
  const pageWidth = Math.round(paneWidth * zoom);

  return (
    <aside className="flex h-full min-h-0 flex-col border-l border-[rgba(16,24,40,0.06)] bg-[#F4F6FA]">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[rgba(16,24,40,0.06)] bg-white px-4 py-2.5">
        <p className="vlt-overline truncate">
          Original document
          {displayPage ? ` · page ${displayPage}${numPages ? ` / ${numPages}` : ""}` : ""}
        </p>
        <div className="flex shrink-0 items-center gap-1">
          {!useIframeFallback && doc && (
            <div className="mr-1 flex items-center gap-0.5 rounded-full bg-[#F7F8FB] px-1 py-0.5">
              <button
                type="button"
                className="flex h-6 w-6 items-center justify-center rounded-full text-[#667085] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9] disabled:opacity-35"
                onClick={() => setZoom((z) => Math.max(ZOOM_MIN, Math.round((z - ZOOM_STEP) * 100) / 100))}
                disabled={zoom <= ZOOM_MIN}
                title="Zoom out"
                aria-label="Zoom out"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className="px-1 text-[11px] font-medium tabular-nums text-[#475467] hover:text-[#1a1a1a]"
                onClick={() => setZoom(1)}
                title="Reset zoom"
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="flex h-6 w-6 items-center justify-center rounded-full text-[#667085] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9] disabled:opacity-35"
                onClick={() => setZoom((z) => Math.min(ZOOM_MAX, Math.round((z + ZOOM_STEP) * 100) / 100))}
                disabled={zoom >= ZOOM_MAX}
                title="Zoom in"
                aria-label="Zoom in"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
          <a
            className="vlt-icon-btn"
            href={externalHref}
            target="_blank"
            rel="noreferrer"
            title="Open in a new tab"
            aria-label="Open in a new tab"
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <button
            type="button"
            className="vlt-icon-btn"
            onClick={onClose}
            title="Hide document"
            aria-label="Hide document"
          >
            <PanelRightClose className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {useIframeFallback ? (
        <iframe
          key={externalHref}
          title="Original document"
          src={externalHref}
          className="min-h-0 w-full flex-1 bg-[#F7F8FB]"
        />
      ) : loading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-[12.5px] text-dark-200">
          <Loader2 className="h-4 w-4 animate-spin text-[#606beb]" />
          Loading PDF…
        </div>
      ) : doc ? (
        <div
          ref={scrollerRef}
          className="relative min-h-0 flex-1 overflow-auto bg-[#EEF1F6] px-3 py-3"
        >
          {Array.from({ length: numPages }, (_, i) => {
            const p = i + 1;
            return (
              <PdfPageCanvas
                key={p}
                doc={doc}
                pageNumber={p}
                targetWidth={pageWidth}
                defaultAspect={defaultAspect}
                isVisible={visiblePages.has(p)}
                isHighlighted={page === p}
              />
            );
          })}
        </div>
      ) : null}
    </aside>
  );
});

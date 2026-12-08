import { useEffect, type RefObject } from "react";

const TABLE_WRAP_SELECTOR = ".md-table-wrap";

type ScrollEdge = "left" | "right" | "both";

function updateTableScrollEdge(wrap: HTMLElement) {
  const threshold = 3;
  const hasOverflow = wrap.scrollWidth - wrap.clientWidth > threshold;
  if (!hasOverflow) {
    delete wrap.dataset.scroll;
    return;
  }

  const hasLeft = wrap.scrollLeft > threshold;
  const hasRight =
    wrap.scrollWidth - wrap.clientWidth - wrap.scrollLeft > threshold;
  const edge: ScrollEdge | undefined = hasLeft
    ? hasRight
      ? "both"
      : "left"
    : hasRight
      ? "right"
      : undefined;

  if (edge) wrap.dataset.scroll = edge;
  else delete wrap.dataset.scroll;
}

/**
 * Manages horizontal table scroll-edge indicators on long report pages without
 * blocking native GPU compositor scrolling (no non-passive wheel listeners and
 * rAF-batched observer updates so streaming chunks don't cause layout thrash).
 */
export function useReportScroll(containerRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    const tableListeners = new Map<HTMLElement, () => void>();
    let rafId: number | null = null;

    const wireTableScrollEdges = () => {
      rafId = null;
      root.querySelectorAll<HTMLElement>(TABLE_WRAP_SELECTOR).forEach((wrap) => {
        if (!tableListeners.has(wrap)) {
          const update = () => updateTableScrollEdge(wrap);
          wrap.addEventListener("scroll", update, { passive: true });
          tableListeners.set(wrap, update);
        }
        updateTableScrollEdge(wrap);
      });
    };

    const scheduleWire = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(wireTableScrollEdges);
    };

    const mutationObserver = new MutationObserver(scheduleWire);
    mutationObserver.observe(root, { childList: true, subtree: true });
    const resizeObserver = new ResizeObserver(scheduleWire);
    resizeObserver.observe(root);
    wireTableScrollEdges();

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      mutationObserver.disconnect();
      resizeObserver.disconnect();
      tableListeners.forEach((listener, wrap) => {
        wrap.removeEventListener("scroll", listener);
        delete wrap.dataset.scroll;
      });
      tableListeners.clear();
    };
  }, [containerRef]);
}

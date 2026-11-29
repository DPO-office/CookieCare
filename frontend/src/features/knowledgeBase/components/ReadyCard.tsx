import { useEffect } from "react";
import { ArrowRight, Check } from "lucide-react";
import { PROCESSING_STYLES } from "./ProcessingCard";
import { useStyleSheet } from "../../../shared/styles/ensureStyleSheet";

const CARD_SHADOW = "0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06)";
const OPEN_AFTER_MS = 3500;

interface ReadyCardProps {
  title: string;
  summary: { articles: number; needsReview: number } | null;
  onOpen: () => void;
}

/** The end of processing as a moment of its own: what was found, then straight into review. */
export function ReadyCard({ title, summary, onOpen }: ReadyCardProps) {
  useStyleSheet("kb-processing-styles", PROCESSING_STYLES);

  useEffect(() => {
    const open = window.setTimeout(onOpen, OPEN_AFTER_MS);
    return () => { window.clearTimeout(open); };
  }, [onOpen]);

  return (
    <div className="mx-auto w-full max-w-xl px-6 py-12">
      <div className="overflow-hidden rounded-[24px] bg-white px-8 pb-7 pt-10 text-center" style={{ boxShadow: CARD_SHADOW }}>
        <span className="kb-pop mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-[#E3F4F1] text-[#2F7E74]">
          <Check className="h-7 w-7" strokeWidth={2.5} />
        </span>
        <h2 className="kb-rise mt-5 text-[24px] font-semibold tracking-[-0.03em] text-[#1a1a1a]">Ready for review</h2>
        <p className="kb-rise mt-1.5 text-[14px] text-dark-200">{title}</p>
        {summary && (
          <div className="kb-rise mx-auto mt-6 grid max-w-sm grid-cols-2 gap-3">
            <div className="rounded-2xl bg-[#F7F8FB] px-4 py-3">
              <p className="text-[22px] font-semibold tabular-nums text-[#1a1a1a]">{summary.articles}</p>
              <p className="text-[12px] text-dark-200">articles extracted</p>
            </div>
            <div className={`rounded-2xl px-4 py-3 ${summary.needsReview ? "bg-[#FEF2F2]" : "bg-[#E3F4F1]"}`}>
              <p className={`text-[22px] font-semibold tabular-nums ${summary.needsReview ? "text-[#B54A45]" : "text-[#2F7E74]"}`}>{summary.needsReview}</p>
              <p className="text-[12px] text-dark-200">flagged for a closer look</p>
            </div>
          </div>
        )}
        <button type="button" className="vlt-btn-primary mx-auto mt-7" onClick={onOpen}>
          Open review now <ArrowRight className="h-3.5 w-3.5" />
        </button>
        <div className="mx-auto mt-5 h-[3px] max-w-[160px] overflow-hidden rounded-full bg-[#F2F4F7]" aria-hidden>
          <div className="kb-countdown h-full w-full rounded-full bg-[#606beb]" />
        </div>
        <p className="mt-2 text-[11px] text-[#98A2B3]">Opening the review automatically…</p>
      </div>
    </div>
  );
}

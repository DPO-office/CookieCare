import { CheckCheck, Info, Lock } from "lucide-react";
import type { ReviewCounts } from "../types";

interface ReviewBarProps {
  counts: ReviewCounts;
  cleanCount: number;
  /** Articles with something an automatic check raised, not yet approved. */
  flagged: number;
  busy: boolean;
  onDetails: () => void;
  onApproveClean: () => void;
  onLock: () => void;
}

export function ReviewBar({ counts, cleanCount, flagged, busy, onDetails, onApproveClean, onLock }: ReviewBarProps) {
  const ready = counts.total > 0 && counts.approved === counts.total;
  const remaining = counts.total - counts.approved;
  return (
    <div className="flex flex-col gap-3 border-t border-[rgba(16,24,40,0.06)] bg-white px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6">
      <div className="flex items-center gap-3">
        <button type="button" className="inline-flex items-center gap-1.5 text-[12px] font-medium text-dark-200 hover:text-[#4F5BD9]" onClick={onDetails}>
          <Info className="h-3.5 w-3.5" /> Run details
        </button>
        <span className="h-3 w-px bg-[rgba(16,24,40,0.1)]" />
        <p className="text-[12.5px] text-dark-200">
          {ready ? <span className="font-medium text-[#2F7E74]">Every article is approved</span> : <>
            <span className="font-semibold text-[#1a1a1a]">{remaining}</span> left to review
            {flagged > 0 && <> · <span className="text-[#B54A45]">{flagged} flagged</span></>}
            {counts.rejected > 0 && <> · {counts.rejected} rejected</>}
          </>}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {cleanCount > 0 && (
          <button type="button" className="vlt-btn-ghost" disabled={busy} onClick={onApproveClean}
            title="Approve unreviewed, unedited articles that no automatic check flagged">
            <CheckCheck className="h-3.5 w-3.5" /> Approve {cleanCount} unflagged
          </button>
        )}
        <button type="button" className="vlt-btn-primary" disabled={busy || !ready} onClick={onLock}
          title={ready ? "Freeze the approved articles as the baseline" : `${remaining} article(s) still need approval`}>
          <Lock className="h-3.5 w-3.5" /> Lock baseline
        </button>
      </div>
    </div>
  );
}

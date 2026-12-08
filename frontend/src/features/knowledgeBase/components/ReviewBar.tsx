import { CheckCheck, Info, Lock } from "lucide-react";
import type { ReviewCounts } from "../types";

interface ReviewBarProps {
  counts: ReviewCounts;
  cleanCount: number;
  /** Articles nobody has decided on yet, flagged ones included. */
  undecidedCount: number;
  /** Articles with something an automatic check raised, not yet approved. */
  flagged: number;
  /** Links that need a decision (flagged, legal effect or corrected) before the lock. */
  pendingLinks: number;
  busy: boolean;
  onDetails: () => void;
  onApproveClean: () => void;
  onApproveAll: () => void;
  onLock: () => void;
}

export function ReviewBar({ counts, cleanCount, undecidedCount, flagged, pendingLinks, busy, onDetails, onApproveClean,
  onApproveAll, onLock }: ReviewBarProps) {
  const articlesDone = counts.total > 0 && counts.approved === counts.total;
  const ready = articlesDone && pendingLinks === 0;
  const remaining = counts.total - counts.approved;
  return (
    <div className="flex flex-col gap-3 border-t border-[rgba(16,24,40,0.06)] bg-white px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6">
      <div className="flex items-center gap-3">
        <button type="button" className="inline-flex items-center gap-1.5 text-[12px] font-medium text-dark-200 hover:text-[#4F5BD9]" onClick={onDetails}>
          <Info className="h-3.5 w-3.5" /> Run details
        </button>
        <span className="h-3 w-px bg-[rgba(16,24,40,0.1)]" />
        <p className="text-[12.5px] text-dark-200">
          {ready ? <span className="font-medium text-[#2F7E74]">Every article and link is approved</span> : <>
            {remaining > 0 && <><span className="font-semibold text-[#1a1a1a]">{remaining}</span> left to review</>}
            {remaining > 0 && flagged > 0 && <> · <span className="text-[#B54A45]">{flagged} flagged</span></>}
            {pendingLinks > 0 && <>{remaining > 0 ? " · " : ""}<span className="text-[#B45309]">{pendingLinks} link{pendingLinks === 1 ? "" : "s"} to check</span></>}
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
        {undecidedCount > cleanCount && (
          <button type="button" className="vlt-btn-ghost" disabled={busy} onClick={onApproveAll}
            title="Approve every article nobody has decided on yet, flagged ones included, with a note on what you checked">
            <CheckCheck className="h-3.5 w-3.5" /> Approve all {undecidedCount}
          </button>
        )}
        <button type="button" className="vlt-btn-primary" disabled={busy || !ready} onClick={onLock}
          title={ready ? "Freeze the approved articles and links as the baseline"
            : !articlesDone ? `${remaining} article(s) still need approval` : `${pendingLinks} link(s) still need a decision`}>
          <Lock className="h-3.5 w-3.5" /> Lock baseline
        </button>
      </div>
    </div>
  );
}

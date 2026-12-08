import type { IngestionPhase, ReviewCounts } from "../types";

interface PhaseBadgeProps {
  phase: IngestionPhase;
  counts?: ReviewCounts | null;
}

const STYLES: Record<string, { pill: string; dot: string; label: string }> = {
  processing: { pill: "bg-[#EEF2FF] text-[#4F5BD9]", dot: "bg-[#4F5BD9] animate-pulse", label: "Processing" },
  review: { pill: "bg-badge-yellow text-badge-yellow-text", dot: "bg-[#C9843A]", label: "Needs review" },
  reviewed: { pill: "bg-badge-green text-badge-green-text", dot: "bg-[#3D9B8F]", label: "All approved" },
  locked: { pill: "bg-[#111827] text-white", dot: "bg-[#8e98ff]", label: "Locked" },
  failed: { pill: "bg-badge-red text-badge-red-text", dot: "bg-[#B54A45]", label: "Failed" },
  unsupported: { pill: "bg-[#F2F4F7] text-[#667085]", dot: "bg-[#98A2B3]", label: "Unsupported" },
};

export function PhaseBadge({ phase, counts }: PhaseBadgeProps) {
  const allApproved = phase === "review" && counts && counts.total > 0 && counts.approved === counts.total;
  const style = STYLES[allApproved ? "reviewed" : phase] ?? STYLES.unsupported;
  return (
    <span className={`score-badge inline-flex items-center gap-1.5 whitespace-nowrap text-[11px] font-medium ${style.pill}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} />
      {style.label}
    </span>
  );
}

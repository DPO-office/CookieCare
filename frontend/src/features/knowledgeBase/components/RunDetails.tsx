import { useEffect } from "react";
import { AlertTriangle, RotateCcw, X } from "lucide-react";
import { flagLabel, formatFlagMessage } from "../flags";
import type { ArticleIssue, DocumentProfile, ReviewBundle, ReviewProvision } from "../types";
import { formatRelative } from "../utils";

interface RunDetailsProps {
  open: boolean;
  bundle: ReviewBundle;
  profile: DocumentProfile | null;
  documentIssues: ArticleIssue[];
  byDraftId: Map<string, ReviewProvision>;
  locked: boolean;
  busy: boolean;
  onClose: () => void;
  onRerun: () => void;
}

/** Background on how this version was extracted: kept out of the review itself, one click away. */
export function RunDetails({ open, bundle, profile, documentIssues, byDraftId, locked, busy, onClose, onRerun }: RunDetailsProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);
  if (!open) return null;
  const levels = profile ? Object.entries(profile.levels).sort((a, b) => a[1] - b[1]).map(([name]) => name) : [];

  return (
    <div className="fixed inset-0 z-40 flex justify-end" role="dialog" aria-modal="true" aria-label="Run details">
      <button type="button" className="absolute inset-0 bg-[rgba(16,24,40,0.18)]" aria-label="Close" onClick={onClose} />
      <aside className="relative flex h-full w-full max-w-[400px] flex-col overflow-y-auto bg-white shadow-[-8px_0_32px_rgba(16,24,40,0.12)]">
        <div className="flex items-center justify-between border-b border-[rgba(16,24,40,0.06)] px-6 py-4">
          <p className="text-[15px] font-semibold text-[#1a1a1a]">Run details</p>
          <button type="button" className="vlt-icon-btn" onClick={onClose} aria-label="Close"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-7 px-6 py-5 text-[13px]">
          {profile && (
            <section>
              <p className="vlt-overline mb-2">What the system read about this document</p>
              <dl className="grid grid-cols-[96px_1fr] gap-y-1.5">
                <dt className="text-dark-200">Name</dt><dd className="text-[#1a1a1a]">{profile.instrumentName ?? "Not found"}</dd>
                <dt className="text-dark-200">Calls itself</dt>
                <dd className="text-[#1a1a1a]">{profile.selfNames.length ? profile.selfNames.map(name => `“${name}”`).join(", ") : "Not found"}</dd>
                <dt className="text-dark-200">Levels</dt><dd className="text-[#1a1a1a]">{levels.length ? levels.join(" › ") : "Not learned"}</dd>
              </dl>
              <p className="mt-2 text-[11.5px] text-[#98A2B3]">Used to read citations such as “this subdivision”. If this is wrong, links may be wrong.</p>
            </section>
          )}

          {documentIssues.length > 0 && (
            <section>
              <p className="vlt-overline mb-2">Whole-document checks · {documentIssues.length}</p>
              <ul className="space-y-1.5">
                {documentIssues.map((issue, index) => (
                  <li key={index} className="flex gap-2 rounded-lg bg-[#FFF8EB] px-3 py-2 text-[12.5px] text-[#8A5A14]">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 break-words"><span className="font-medium">{flagLabel(issue.code)}</span> — {formatFlagMessage(issue.detail, undefined, byDraftId)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section>
            <p className="vlt-overline mb-2">Extraction runs</p>
            <ul className="space-y-2">
              {bundle.structureRuns.length === 0 && <li className="text-dark-200">No runs recorded.</li>}
              {bundle.structureRuns.map((run) => (
                <li key={run.id} className="rounded-lg bg-[#F7F8FB] px-3 py-2">
                  <p className="font-medium text-[#1a1a1a]">{run.model}{run.replayedFromJobId ? " · re-run" : ""}</p>
                  <p className="text-[12px] text-dark-200">{Math.round(run.durationMs / 1000)}s · {formatRelative(run.createdAt)}</p>
                </li>
              ))}
            </ul>
            {bundle.reviewSet && (
              <p className="mt-2 text-[12px] text-dark-200">
                {bundle.reviewSet.provisionCount} articles saved for review
                {bundle.reviewSet.skippedCount ? ` · ${bundle.reviewSet.skippedCount} empty items skipped` : ""}
              </p>
            )}
          </section>

          {!locked && (
            <section>
              <button type="button" className="vlt-btn-ghost w-full justify-center" disabled={busy} onClick={onRerun}>
                <RotateCcw className="h-3.5 w-3.5" /> Re-run structure extraction
              </button>
              <p className="mt-1.5 text-[11.5px] text-[#98A2B3]">Articles that come out identical keep their reviews.</p>
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}

import { FileText, Library, Upload } from "lucide-react";
import type { KbSourceSummary } from "../types";
import { formatDate, formatRelative } from "../utils";
import { PhaseBadge } from "./PhaseBadge";

interface SourcesTableProps {
  sources: KbSourceSummary[];
  loading: boolean;
  emptyBecauseFiltered: boolean;
  onOpen: (source: KbSourceSummary) => void;
  onNewVersion: (source: KbSourceSummary) => void;
}

const COLUMNS = ["Document", "Jurisdiction", "Version", "Uploaded", "Status", "Review", ""];

function ReviewCell({ source }: { source: KbSourceSummary }) {
  const counts = source.reviewCounts;
  if (source.phase !== "review" || !counts) {
    return <span className="text-[12px] text-[#98A2B3]">—</span>;
  }
  const pct = counts.total ? Math.round((counts.approved / counts.total) * 100) : 0;
  return (
    <div className="w-[120px]">
      <p className="text-[12px] text-dark-200">
        <span className="font-medium text-[#1a1a1a]">{counts.approved}</span> / {counts.total} approved
      </p>
      <div className="vlt-progress-track mt-1.5">
        <div className="vlt-progress-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export function SourcesTable({ sources, loading, emptyBecauseFiltered, onOpen, onNewVersion }: SourcesTableProps) {
  if (loading) {
    return <div className="px-6 py-16 text-center text-[13px] text-dark-200">Loading documents…</div>;
  }

  if (sources.length === 0) {
    return (
      <div className="px-6 py-16 text-center">
        <div className="dashboard-icon-tile mx-auto mb-3">
          <Library className="h-4 w-4" strokeWidth={1.5} />
        </div>
        <p className="text-[13px] font-medium text-[#1a1a1a]">
          {emptyBecauseFiltered ? "No documents in this view" : "No compliance documents yet"}
        </p>
        <p className="mt-1 text-[12px] text-dark-200">
          {emptyBecauseFiltered
            ? "Try another filter or search term."
            : "Upload a regulation or standard to extract its articles for review."}
        </p>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto vlt-scroll-x">
      <table className="w-full min-w-[920px] border-collapse text-left">
        <thead>
          <tr className="border-b border-[rgba(16,24,40,0.06)]">
            {COLUMNS.map((col) => (
              <th
                key={col || "actions"}
                className="px-5 py-3 text-[11px] font-semibold uppercase tracking-[0.08em] text-[#98A2B3] sm:px-6"
              >
                {col}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sources.map((source) => (
            <tr
              key={source.sourceId}
              className="vlt-row cursor-pointer"
              onClick={() => onOpen(source)}
            >
              <td className="px-5 py-4 sm:px-6">
                <div className="flex items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#EEF2FF] text-[#4F5BD9]">
                    <FileText className="h-4 w-4" strokeWidth={1.75} />
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-[13.5px] font-medium text-[#1a1a1a]">{source.title}</p>
                    <p className="truncate text-[12px] text-dark-200">
                      {source.instrumentId} · {source.fileName}
                      {source.pageCount ? ` · ${source.pageCount} pages` : ""}
                    </p>
                  </div>
                </div>
              </td>
              <td className="px-5 py-4 text-[13px] text-dark-200 sm:px-6">{source.jurisdiction ?? "—"}</td>
              <td className="px-5 py-4 text-[13px] text-dark-200 sm:px-6">v{source.uploadRevision}</td>
              <td className="px-5 py-4 sm:px-6">
                <p className="text-[13px] text-[#1a1a1a]">{formatDate(source.uploadedAt)}</p>
                <p className="text-[12px] text-dark-200">{source.uploadedBy ?? "—"}</p>
              </td>
              <td className="px-5 py-4 sm:px-6">
                <PhaseBadge phase={source.phase} counts={source.reviewCounts} />
                <p className="mt-1 text-[11px] text-[#98A2B3]">Updated {formatRelative(source.updatedAt)}</p>
              </td>
              <td className="px-5 py-4 sm:px-6"><ReviewCell source={source} /></td>
              <td className="px-5 py-4 text-right sm:px-6">
                <button
                  type="button"
                  className="vlt-icon-btn ml-auto"
                  title="Upload a new version"
                  aria-label={`Upload a new version of ${source.title}`}
                  onClick={(event) => { event.stopPropagation(); onNewVersion(source); }}
                >
                  <Upload className="h-3.5 w-3.5" />
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

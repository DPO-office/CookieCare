import { useEffect, useMemo, useState } from "react";
import { AlertCircle, Search, Trash2, X } from "lucide-react";
import { ANALYZE_STYLES } from "../styles/analyzeStyles";
import { useStyleSheet } from "../../../shared/styles/ensureStyleSheet";
import { LibraryModalOverlay } from "./LibraryModalColumns";
import type { AnalysisHistoryItem } from "../hooks/useAnalysisHistory";

interface AnalysisHistoryPanelProps {
  history: AnalysisHistoryItem[];
  loading: boolean;
  loadingSession: boolean;
  error: string | null;
  onClose: () => void;
  onSelectSession: (item: AnalysisHistoryItem) => void;
  onDeleteEntry?: (jobId: string) => Promise<boolean>;
}

function HistoryLogoIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <rect x="2.5" y="3" width="13" height="12" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5.75 6.75H12.25M5.75 9.5H10.25M5.75 12.25H8.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function formatRelativeDate(dateStr: string): string {
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffSecs < 60) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

type DateBucket = "Today" | "Yesterday" | "Previous 7 days" | "Earlier";

function getDateBucket(dateStr: string): DateBucket {
  const date = new Date(dateStr);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  const sevenDaysAgo = startOfToday - 7 * 86_400_000;
  const ts = date.getTime();
  if (ts >= startOfToday) return "Today";
  if (ts >= startOfYesterday) return "Yesterday";
  if (ts >= sevenDaysAgo) return "Previous 7 days";
  return "Earlier";
}

function SkeletonRow() {
  return (
    <div className="px-3 py-2.5">
      <div className="h-3.5 w-4/5 rounded-md bg-[#F2F4F7] animate-pulse" />
      <div className="mt-2 h-2.5 w-1/4 rounded-md bg-[#F2F4F7] animate-pulse" />
    </div>
  );
}

export function AnalysisHistoryPanel({
  history,
  loading,
  loadingSession,
  error,
  onClose,
  onSelectSession,
  onDeleteEntry,
}: AnalysisHistoryPanelProps) {
  useStyleSheet("analyze-styles", ANALYZE_STYLES);
  const [query, setQuery] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return history;
    return history.filter((item) => item.title.toLowerCase().includes(q));
  }, [history, query]);

  const grouped = useMemo(() => {
    const order: DateBucket[] = ["Today", "Yesterday", "Previous 7 days", "Earlier"];
    const map = new Map<DateBucket, AnalysisHistoryItem[]>();
    for (const item of filtered) {
      const bucket = getDateBucket(item.createdAt);
      const list = map.get(bucket);
      if (list) list.push(item);
      else map.set(bucket, [item]);
    }
    return order
      .map((label) => ({ label, items: map.get(label) ?? [] }))
      .filter((g) => g.items.length > 0);
  }, [filtered]);

  return (
    <LibraryModalOverlay label="Analysis History" onClose={onClose} placement="right">
      <div
        className="flex h-full w-full max-w-[390px] flex-col overflow-hidden rounded-[22px] bg-white font-sans"
        style={{
          boxShadow:
            "0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06), 0 24px 48px rgba(16,24,40,0.14)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 px-5 pt-5 pb-3">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[#EEF2FF] text-[#4F5BD9]">
              <HistoryLogoIcon size={16} />
            </span>
            <div>
              <h2 className="m-0 text-[15px] font-semibold tracking-[-0.02em] text-[#101828]">
                History
              </h2>
              <p className="m-0 mt-0.5 text-[12px] text-[#667085]">
                Previous analysis sessions
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border-none bg-transparent text-[#98A2B3] transition-colors hover:bg-[#F2F4F7] hover:text-[#344054]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search */}
        {!loading && history.length > 3 && (
          <div className="shrink-0 px-4 pb-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#98A2B3]" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search sessions…"
                className="w-full rounded-xl border border-[#EAECF0] bg-[#F9FAFB] py-1.5 pl-8 pr-7 text-[12.5px] text-[#101828] outline-none transition-colors placeholder:text-[#98A2B3] focus:border-[#C7D2FE] focus:bg-white"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md border-none bg-transparent text-[#98A2B3] hover:bg-[#EAECF0] hover:text-[#344054]"
                  aria-label="Clear search"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          </div>
        )}

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 [scrollbar-width:thin]">
          {loading && (
            <div className="space-y-1 pt-1">
              {Array.from({ length: 6 }).map((_, i) => (
                <SkeletonRow key={i} />
              ))}
            </div>
          )}

          {!loading && error && (
            <div className="flex flex-col items-center px-6 py-16 text-center">
              <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-rose-50">
                <AlertCircle className="h-4 w-4 text-rose-500" />
              </div>
              <p className="m-0 text-[13px] font-medium text-[#101828]">Couldn&apos;t load history</p>
              <p className="mt-1 text-[12px] text-[#667085]">{error}</p>
            </div>
          )}

          {!loading && !error && history.length === 0 && (
            <div className="flex flex-col items-center px-6 py-16 text-center">
              <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#4F5BD9]">
                <HistoryLogoIcon size={18} />
              </div>
              <p className="m-0 text-[13px] font-medium text-[#101828]">No sessions yet</p>
              <p className="mt-1 text-[12px] text-[#667085]">
                Your completed analyses will appear here.
              </p>
            </div>
          )}

          {!loading && !error && history.length > 0 && grouped.length === 0 && (
            <p className="px-4 py-12 text-center text-[12.5px] text-[#667085]">
              No sessions matching &ldquo;{query}&rdquo;.
            </p>
          )}

          {!loading && !error && grouped.length > 0 && (
            <div className="space-y-4 pt-1">
              {grouped.map((group) => (
                <div key={group.label}>
                  <p className="m-0 mb-1 px-2.5 text-[11px] font-semibold uppercase tracking-[0.04em] text-[#98A2B3]">
                    {group.label}
                  </p>
                  <ul className="m-0 list-none space-y-0.5 p-0">
                    {group.items.map((item) => {
                      const isConfirming = confirmId === item.jobId;
                      const isDeleting = deletingId === item.jobId;
                      return (
                        <li key={item.jobId}>
                          <div className="group flex w-full items-center gap-2 rounded-xl px-2.5 py-2 transition-colors hover:bg-[#F5F7FC]">
                            <button
                              type="button"
                              disabled={loadingSession || isDeleting}
                              onClick={() => {
                                setConfirmId(null);
                                onSelectSession(item);
                              }}
                              className="min-w-0 flex-1 cursor-pointer border-none bg-transparent p-0 text-left disabled:cursor-wait disabled:opacity-60"
                            >
                              <p
                                className="m-0 line-clamp-2 text-[13px] font-medium leading-[1.35] text-[#18181B] transition-colors group-hover:text-[#101828]"
                                title={item.title}
                              >
                                {item.title}
                              </p>
                              <p className="m-0 mt-1 text-[11px] text-[#98A2B3]">
                                {formatRelativeDate(item.createdAt)}
                              </p>
                            </button>

                            {isConfirming ? (
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={async (e) => {
                                    e.stopPropagation();
                                    setDeletingId(item.jobId);
                                    setConfirmId(null);
                                    if (onDeleteEntry) await onDeleteEntry(item.jobId);
                                    setDeletingId(null);
                                  }}
                                  className="flex h-6 cursor-pointer items-center rounded-lg border-none bg-rose-50 px-2 text-[11px] font-semibold text-rose-600 transition-colors hover:bg-rose-100 disabled:cursor-wait"
                                >
                                  {isDeleting ? (
                                    <span className="h-3 w-3 animate-spin rounded-full border-2 border-rose-300 border-t-transparent" />
                                  ) : (
                                    "Delete"
                                  )}
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setConfirmId(null);
                                  }}
                                  className="flex h-6 cursor-pointer items-center rounded-lg border-none bg-[#F2F4F7] px-2 text-[11px] font-medium text-[#475467] transition-colors hover:bg-[#E4E7EC]"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={isDeleting || loadingSession}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setConfirmId(item.jobId);
                                }}
                                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border-none bg-transparent text-[#98A2B3] opacity-0 transition-all hover:bg-rose-50 hover:text-rose-500 focus-visible:opacity-100 group-hover:opacity-100 disabled:cursor-wait"
                                aria-label="Delete session"
                                title="Delete"
                              >
                                {isDeleting ? (
                                  <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[#D0D5DD] border-t-transparent" />
                                ) : (
                                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                                )}
                              </button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        {!loading && history.length > 0 && (
          <div className="flex shrink-0 items-center justify-between border-t border-[#F2F4F7] px-5 py-3">
            <p className="m-0 text-[11.5px] text-[#98A2B3]">
              {query.trim()
                ? `${filtered.length} of ${history.length} sessions`
                : `${history.length} session${history.length === 1 ? "" : "s"}`}
            </p>
          </div>
        )}
      </div>
    </LibraryModalOverlay>
  );
}

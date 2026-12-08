import { useState } from "react";
import { CheckCircle2, Download, Loader2, Lock, RotateCcw, Search } from "lucide-react";
import type { BaselineLock, PublicationStatus } from "../types";
import { formatDate } from "../utils";

interface LockedBannerProps {
  lock: BaselineLock;
  publication: PublicationStatus | null;
  busy: boolean;
  error: string | null;
  onExport: () => void;
  onPublish: (confirmOfficialText: boolean) => void;
}

/** Whether the locked baseline is searchable by the agents, and the one action that moves it forward. */
function SearchState({ publication, busy, onPublish }: Pick<LockedBannerProps, "publication" | "busy" | "onPublish">) {
  const [confirm, setConfirm] = useState(false);
  const failed = publication?.jobStatus === "failed" || publication?.jobStatus === "cancelled";
  if (publication?.state === "active") {
    return (
      <p className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[#7EE0C8]">
        <CheckCircle2 className="h-3.5 w-3.5" /> Live in search · {publication.entryCount} passages
      </p>
    );
  }
  if (publication?.state === "building" && !failed) {
    return (
      <p className="inline-flex items-center gap-1.5 text-[12.5px] text-white/80">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Indexing for search…
      </p>
    );
  }
  if (failed) {
    return (
      <div className="flex items-center gap-2">
        <p className="max-w-[340px] truncate text-[12.5px] text-[#FDA29B]" title={publication?.error ?? undefined}>
          Indexing failed{publication?.error ? `: ${publication.error}` : ""}
        </p>
        <button type="button" className="vlt-btn-ghost shrink-0" disabled={busy} onClick={() => onPublish(false)}>
          <RotateCcw className="h-3.5 w-3.5" /> Retry
        </button>
      </div>
    );
  }
  // Never published: the official text was not confirmed at lock.
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="inline-flex items-center gap-1.5 text-[12px] text-white/80">
        <input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
        This PDF is the official text
      </label>
      <button type="button" className="vlt-btn-ghost shrink-0" disabled={busy || !confirm} onClick={() => onPublish(true)}>
        <Search className="h-3.5 w-3.5" /> Make searchable
      </button>
    </div>
  );
}

export function LockedBanner({ lock, publication, busy, error, onExport, onPublish }: LockedBannerProps) {
  return (
    <div className="flex flex-col gap-3 border-t border-[rgba(16,24,40,0.06)] bg-[#111827] px-5 py-3.5 text-white sm:flex-row sm:items-center sm:justify-between sm:px-6">
      <div className="flex min-w-0 items-start gap-3">
        <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[#8e98ff]" />
        <div className="min-w-0">
          <p className="text-[13px] font-medium">
            Locked baseline · {lock.provisionCount} articles{lock.relationCount ? ` · ${lock.relationCount} links` : ""} · {lock.lockedBy} · {formatDate(lock.lockedAt)}
          </p>
          <p className="truncate text-[11.5px] text-white/60">
            {lock.note ? `${lock.note} · ` : ""}manifest {lock.manifestHash.slice(0, 16)}… · upload a new version to make changes
          </p>
          {error && <p className="mt-1 text-[11.5px] text-[#FDA29B]">{error}</p>}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <SearchState publication={publication} busy={busy} onPublish={onPublish} />
        <button type="button" className="vlt-btn-ghost shrink-0" disabled={busy} onClick={onExport}>
          <Download className="h-3.5 w-3.5" />
          Export JSON
        </button>
      </div>
    </div>
  );
}

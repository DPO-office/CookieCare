import { Download, Lock } from "lucide-react";
import type { BaselineLock } from "../types";
import { formatDate } from "../utils";

interface LockedBannerProps {
  lock: BaselineLock;
  busy: boolean;
  onExport: () => void;
}

export function LockedBanner({ lock, busy, onExport }: LockedBannerProps) {
  return (
    <div className="flex flex-col gap-3 border-t border-[rgba(16,24,40,0.06)] bg-[#111827] px-5 py-3.5 text-white sm:flex-row sm:items-center sm:justify-between sm:px-6">
      <div className="flex min-w-0 items-start gap-3">
        <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[#8e98ff]" />
        <div className="min-w-0">
          <p className="text-[13px] font-medium">
            Locked baseline · {lock.provisionCount} articles · {lock.lockedBy} · {formatDate(lock.lockedAt)}
          </p>
          <p className="truncate text-[11.5px] text-white/60">
            {lock.note ? `${lock.note} · ` : ""}manifest {lock.manifestHash.slice(0, 16)}… · upload a new version to make changes
          </p>
        </div>
      </div>
      <button type="button" className="vlt-btn-ghost shrink-0" disabled={busy} onClick={onExport}>
        <Download className="h-3.5 w-3.5" />
        Export JSON
      </button>
    </div>
  );
}

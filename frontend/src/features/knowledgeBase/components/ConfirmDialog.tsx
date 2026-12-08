import type { ReactNode } from "react";
import { Loader2, X } from "lucide-react";

interface ConfirmDialogProps {
  open: boolean;
  overline?: string;
  title: string;
  children?: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  disabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({ open, overline, title, children, confirmLabel, busy, disabled, onConfirm, onClose }: ConfirmDialogProps) {
  if (!open) return null;
  return (
    <div className="vlt-overlay" onClick={busy ? undefined : onClose}>
      <div className="vlt-modal max-w-[520px]" role="dialog" aria-modal="true" aria-label={title}
        onClick={(event) => event.stopPropagation()}>
        <div className="flex items-start justify-between gap-4 px-7 pt-7">
          <div>
            {overline && <p className="vlt-overline mb-1.5">{overline}</p>}
            <h3 className="text-[19px] font-semibold tracking-[-0.03em] text-[#1a1a1a]">{title}</h3>
          </div>
          <button type="button" className="vlt-icon-btn" onClick={onClose} disabled={busy} aria-label="Close">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="px-7 py-5 text-[13px] leading-relaxed text-dark-200">{children}</div>
        <div className="flex justify-end gap-2 px-7 pb-7">
          <button type="button" className="vlt-btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="vlt-btn-primary" onClick={onConfirm} disabled={busy || disabled}>
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

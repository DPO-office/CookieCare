import { useEffect } from "react";
import { createPortal } from "react-dom";
import {
  BookMarked,
  ChevronRight,
  FileText,
  FolderLock,
  Loader2,
  Upload,
  X,
} from "lucide-react";
import type { SelectedDocument } from "../documentSelection";

interface PlaybookCheckModalProps {
  skillName: string;
  attachedDocuments: SelectedDocument[];
  isUploading: boolean;
  uploadError?: string;
  onUploadPlaybook: () => void;
  onSelectFromVault: () => void;
  onPickAttachedPlaybook: (docId: string) => void;
  onContinueWithoutPlaybook: () => void;
  onClose: () => void;
}

export function PlaybookCheckModal({
  skillName,
  attachedDocuments,
  isUploading,
  uploadError,
  onUploadPlaybook,
  onSelectFromVault,
  onPickAttachedPlaybook,
  onContinueWithoutPlaybook,
  onClose,
}: PlaybookCheckModalProps) {
  const selectableAttached = attachedDocuments.filter((d) => d.type !== "folder");
  const showAttachedPicker = selectableAttached.length > 1;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isUploading) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isUploading, onClose]);

  return createPortal(
    <div
      className="analyze-connector-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="playbook-check-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isUploading) onClose();
      }}
    >
      <div className="analyze-connector-modal" style={{ maxWidth: 468 }}>
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#C7D2FE] bg-[#EEF2FF] text-[#4F5BD9]">
              <BookMarked className="h-5 w-5" strokeWidth={1.85} />
            </div>
            <div>
              <h3 id="playbook-check-title" className="text-[15px] font-semibold text-[#101828]">
                Upload a corporate playbook?
              </h3>
              <p className="mt-0.5 text-[12px] text-[#667085]">
                Skill selected: <span className="font-medium text-[#344054]">{skillName}</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isUploading}
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[#98A2B3] transition-colors hover:bg-[#F2F4F7] hover:text-[#344054] disabled:opacity-40"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3.5 text-[13px] leading-relaxed text-[#475467]">
          No playbook is attached yet. Upload your company&apos;s legal playbook to enforce exact
          clauses and fallbacks, or continue with LORA&apos;s standard commercial review (Mode B).
        </p>

        <div className="mt-4 space-y-2">
          <button
            type="button"
            disabled={isUploading}
            onClick={onUploadPlaybook}
            className="primary-gradient flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-white shadow-xs transition-opacity hover:opacity-95 disabled:opacity-60"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/15">
              {isUploading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Upload className="h-4 w-4" strokeWidth={2} />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-semibold">
                {isUploading ? "Uploading playbook…" : "Upload playbook file"}
              </span>
              <span className="block text-[11px] text-white/80">
                Attach PDF, DOCX, or TXT and run immediately
              </span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 opacity-80" />
          </button>

          <button
            type="button"
            disabled={isUploading}
            onClick={onSelectFromVault}
            className="flex w-full items-center gap-3 rounded-xl border border-[#E4E7EC] bg-white px-3.5 py-2.5 text-left transition-colors hover:border-[#C7D2FE] hover:bg-[#F8F9FF] disabled:opacity-50"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#4F5BD9]">
              <FolderLock className="h-4 w-4" strokeWidth={1.9} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-semibold text-[#101828]">
                Choose playbook from Vault
              </span>
              <span className="block text-[11px] text-[#667085]">
                Pick a saved playbook from your workspace
              </span>
            </span>
            <ChevronRight className="h-4 w-4 shrink-0 text-[#98A2B3]" />
          </button>
        </div>

        {showAttachedPicker && (
          <div className="mt-3.5 rounded-xl border border-[#EAECF0] bg-[#F9FAFB] p-3">
            <p className="mb-2 text-[11.5px] font-semibold text-[#475467]">
              Or mark an attached file as your playbook:
            </p>
            <div className="max-h-32 space-y-1 overflow-y-auto">
              {selectableAttached.map((doc) => (
                <button
                  key={`${doc.type}-${doc.id}`}
                  type="button"
                  disabled={isUploading}
                  onClick={() => onPickAttachedPlaybook(doc.id)}
                  className="flex w-full items-center gap-2 rounded-lg border border-transparent bg-white px-2.5 py-1.5 text-left text-[12px] font-medium text-[#344054] transition-colors hover:border-[#C7D2FE] hover:bg-[#EEF2FF]/60 hover:text-[#4F5BD9]"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" />
                  <span className="min-w-0 flex-1 truncate">{doc.title}</span>
                  <span className="shrink-0 rounded bg-[#EEF2FF] px-1.5 py-0.5 text-[10px] font-semibold text-[#4F5BD9]">
                    Use as PB
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {uploadError && (
          <p role="alert" className="mt-3 rounded-lg bg-[#FEF3F2] px-3 py-2 text-[12px] text-[#B42318]">
            {uploadError}
          </p>
        )}

        <div className="mt-4 flex items-center justify-between gap-2 border-t border-[#F2F4F7] pt-3.5">
          <button
            type="button"
            disabled={isUploading}
            onClick={onClose}
            className="rounded-lg px-3 py-1.5 text-[12px] font-medium text-[#667085] transition-colors hover:bg-[#F2F4F7] hover:text-[#344054] disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isUploading}
            onClick={onContinueWithoutPlaybook}
            className="rounded-lg border border-[#D0D5DD] bg-white px-3.5 py-1.5 text-[12.5px] font-semibold text-[#344054] transition-colors hover:bg-[#F9FAFB] disabled:opacity-40"
          >
            Continue without playbook (Mode B)
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

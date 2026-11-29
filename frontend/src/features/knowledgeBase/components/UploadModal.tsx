import { useEffect, useRef, useState } from "react";
import { FileText, Loader2, X } from "lucide-react";
import { EMPTY_UPLOAD_DETAILS, UPLOAD_STEP_LABELS } from "../constants";
import { deriveInstrumentId, isDocx, validateFile } from "../hooks/useKbUpload";
import type { KbSourceSummary, UploadDetails, UploadStep } from "../types";
import { formatBytes } from "../utils";

interface UploadModalProps {
  open: boolean;
  /** When set, the file becomes a new version of this source. */
  existing: KbSourceSummary | null;
  step: UploadStep;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (file: File, details: UploadDetails) => void;
}

function Label({ text, required }: { text: string; required?: boolean }) {
  return (
    <label className="vlt-overline mb-2 block">
      {text}
      {required && <span className="ml-1 text-[#DC2626]">*</span>}
    </label>
  );
}

export function UploadModal({ open, existing, step, busy, error, onClose, onSubmit }: UploadModalProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [details, setDetails] = useState<UploadDetails>(EMPTY_UPLOAD_DETAILS);
  const [instrumentTouched, setInstrumentTouched] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFile(null);
    setFileError(null);
    setDetails(EMPTY_UPLOAD_DETAILS);
    setInstrumentTouched(false);
  }, [open, existing]);

  if (!open) return null;

  const pick = (next: File | undefined) => {
    if (!next) return;
    const invalid = validateFile(next);
    setFileError(invalid);
    setFile(invalid ? null : next);
    if (!invalid && !existing && !details.title) {
      const title = next.name.replace(/\.(pdf|docx)$/i, "").replace(/[_-]+/g, " ").trim();
      setDetails(current => ({ ...current, title,
        instrumentId: instrumentTouched ? current.instrumentId : deriveInstrumentId(title) }));
    }
  };

  const update = (patch: Partial<UploadDetails>) => setDetails(current => ({ ...current, ...patch }));
  const canSubmit = Boolean(file) && !busy && (existing || details.title.trim().length > 0);

  return (
    <div className="vlt-overlay !items-start overflow-y-auto py-10" onClick={busy ? undefined : onClose}>
      <div className="vlt-modal my-auto max-w-[640px]" onClick={(event) => event.stopPropagation()}>
        <div className="flex items-start justify-between gap-4 px-7 pt-7 pb-5">
          <div>
            <p className="vlt-overline mb-1.5">Knowledge base</p>
            <h3 className="text-[20px] font-semibold tracking-[-0.03em] text-[#1a1a1a]">
              {existing ? "Upload a new version" : "Upload compliance document"}
            </h3>
            <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-[#667085]">
              {existing
                ? `The new file becomes version ${existing.uploadRevision + 1} of ${existing.title}. Earlier versions and their reviews are kept.`
                : "We extract every article, check it against the original pages, and hand it to you for review before anything becomes a baseline."}
            </p>
          </div>
          <button type="button" className="vlt-icon-btn" onClick={onClose} disabled={busy} aria-label="Close">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="mx-7 h-px bg-[rgba(16,24,40,0.06)]" />

        <form
          className="grid grid-cols-1 gap-x-4 gap-y-5 px-7 py-6 sm:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (file && canSubmit) onSubmit(file, details);
          }}
        >
          <div className="sm:col-span-2">
            <input
              ref={fileRef}
              type="file"
              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              className="hidden"
              onChange={(event) => { pick(event.target.files?.[0]); event.target.value = ""; }}
            />
            {file ? (
              <div className="flex items-center gap-3 rounded-2xl bg-[#F7F8FB] px-4 py-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#EEF2FF] text-[#4F5BD9]">
                  <FileText className="h-4 w-4" strokeWidth={1.75} />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium text-[#1a1a1a]">{file.name}</p>
                  <p className="text-[11px] text-dark-200">{formatBytes(file.size)} · {isDocx(file) ? "Word — converted to PDF on upload" : "PDF"}</p>
                </div>
                {!busy && (
                  <button type="button" className="text-[12px] font-medium text-[#4F5BD9]"
                    onClick={() => fileRef.current?.click()}>
                    Change
                  </button>
                )}
              </div>
            ) : (
              <div
                role="button"
                tabIndex={0}
                className="vlt-dropzone"
                style={dragging ? { background: "#EEF2FF", boxShadow: "0 0 0 1.5px #8e98ff" } : undefined}
                onClick={() => fileRef.current?.click()}
                onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") fileRef.current?.click(); }}
                onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(event) => { event.preventDefault(); setDragging(false); pick(event.dataTransfer.files[0]); }}
              >
                <p className="text-[14px] font-semibold tracking-[-0.02em] text-[#1a1a1a]">
                  {dragging ? "Drop the document here" : "Drag & drop the document here"}
                </p>
                <p className="mt-1 text-[12px] text-dark-200">
                  or <span className="font-medium text-[#4F5BD9] underline underline-offset-2">browse files</span>
                </p>
                <div className="mt-3 flex items-center justify-center gap-2">
                  <span className="score-badge bg-white text-[11px] font-medium text-dark-200">PDF</span>
                  <span className="score-badge bg-white text-[11px] font-medium text-dark-200">DOCX</span>
                  <span className="text-[11px] text-[#98A2B3]">Max 25 MB · text-based (not scanned)</span>
                </div>
              </div>
            )}
            {fileError && <p className="mt-2 text-[12px] text-[#B54A45]">{fileError}</p>}
          </div>

          {!existing && (
            <>
              <div className="sm:col-span-2">
                <Label text="Title" required />
                <input
                  required
                  className="vlt-input"
                  placeholder="e.g. General Data Protection Regulation"
                  value={details.title}
                  disabled={busy}
                  onChange={(event) => update({ title: event.target.value,
                    ...(instrumentTouched ? {} : { instrumentId: deriveInstrumentId(event.target.value) }) })}
                />
              </div>
              <div>
                <Label text="Short code" />
                <input
                  className="vlt-input"
                  placeholder="e.g. eu-gdpr-2016-679"
                  value={details.instrumentId}
                  disabled={busy}
                  onChange={(event) => { setInstrumentTouched(true); update({ instrumentId: event.target.value }); }}
                />
              </div>
              <div>
                <Label text="Jurisdiction" />
                <input
                  className="vlt-input"
                  placeholder="e.g. EU, India, California"
                  value={details.jurisdiction}
                  disabled={busy}
                  onChange={(event) => update({ jurisdiction: event.target.value })}
                />
              </div>
              <div>
                <Label text="Issuer" />
                <input
                  className="vlt-input"
                  placeholder="e.g. European Parliament"
                  value={details.issuer}
                  disabled={busy}
                  onChange={(event) => update({ issuer: event.target.value })}
                />
              </div>
            </>
          )}
          <div>
            <Label text="Language" />
            <input
              className="vlt-input"
              placeholder="en"
              value={details.language}
              disabled={busy}
              onChange={(event) => update({ language: event.target.value })}
            />
          </div>
          <div>
            <Label text="Enacted on" />
            <input type="date" className="vlt-input" value={details.enactedOn} disabled={busy}
              onChange={(event) => update({ enactedOn: event.target.value })} />
          </div>
          <div>
            <Label text="Effective from" />
            <input type="date" className="vlt-input" value={details.effectiveFrom} disabled={busy}
              onChange={(event) => update({ effectiveFrom: event.target.value })} />
          </div>
          <div>
            <Label text="Effective until" />
            <input type="date" className="vlt-input" value={details.effectiveUntil} disabled={busy}
              min={details.effectiveFrom || undefined}
              onChange={(event) => update({ effectiveUntil: event.target.value })} />
          </div>

          {error && (
            <p className="sm:col-span-2 rounded-[16px] bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#B54A45]">{error}</p>
          )}

          <div className="sm:col-span-2 flex items-center justify-end gap-2 pt-1">
            {busy && (
              <span className="mr-auto inline-flex items-center gap-2 text-[12px] text-dark-200">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#606beb]" />
                {UPLOAD_STEP_LABELS[step]}…
              </span>
            )}
            <button type="button" className="vlt-btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className="vlt-btn-primary" disabled={!canSubmit}>
              {existing ? "Upload version" : "Upload & start ingestion"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

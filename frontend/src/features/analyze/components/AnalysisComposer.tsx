import { useRef, useState, useEffect } from "react";
import {
  Paperclip,
  CornerDownLeft,
  Loader2,
  Zap,
  Microscope,
  ChevronDown,
  BookOpen,
} from "lucide-react";
import { useAutoResize } from "../hooks/useAutoResize";
import { AnswerStyle, AnalysisDepth, type PendingUpload } from "../types";
import { SelectedDocument } from "../documentSelection";
import { ComposerDocumentCard, ComposerSkillCard, UploadingDocumentCard } from "./ComposerDocumentCard";
import { ComposerToolbarMenus } from "./ComposerToolbarMenus";

interface AnalysisComposerProps {
  value: string;
  onChange: (value: string) => void;
  onAnalyze: () => void;
  onAttachFiles: () => void;
  onOpenVault?: () => void;
  onOpenPrompts?: () => void;
  onOpenQuestions?: () => void;
  documents: SelectedDocument[];
  onRemoveDocument: (doc: SelectedDocument) => void;
  playbookDocId?: string | null;
  onTogglePlaybook?: (doc: SelectedDocument) => void;
  /** Allow toggling Playbook on a single newly attached doc (e.g. follow-up when a contract is already in session). */
  allowSinglePlaybookToggle?: boolean;
  answerStyle?: AnswerStyle;
  analysisDepth: AnalysisDepth;
  showDepth?: boolean;
  onSetAnswerStyle?: (style: AnswerStyle) => void;
  onSetAnalysisDepth: (depth: AnalysisDepth) => void;
  /** Approved skills the user can pick (their own and default ones). */
  skillOptions?: { value: string; label: string }[];
  skillId?: string;
  draftSkillCount?: number;
  onSetSkill?: (skillId: string) => void;
  onOpenSkills?: () => void;
  canAnalyze: boolean;
  isAnalyzing: boolean;
  /** Stops the running analysis (turns the Send button into a Stop button while analyzing). */
  onStop?: () => void;
  /** True after the user clicks Stop while waiting for the server to finish winding down. */
  isStopping?: boolean;
  isUploading?: boolean;
  pendingUploads?: PendingUpload[];
  uploadProgress?: { done: number; total: number };
  validationMessage?: string;
  placeholder?: string;
  maxWidth?: string;
  isDragging?: boolean;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  variant?: "landing" | "followup" | "default";
}

const DEPTH_OPTIONS: { value: AnalysisDepth; label: string; icon: React.ReactNode }[] = [
  { value: "lite", label: "Lite", icon: <Zap className="h-[13px] w-[13px] shrink-0" strokeWidth={1.75} /> },
  { value: "deep", label: "Deep Dive", icon: <Microscope className="h-[13px] w-[13px] shrink-0" strokeWidth={1.75} /> },
];

function DepthDropdown({ depth, onChange, disabled }: { depth: AnalysisDepth; onChange: (d: AnalysisDepth) => void; disabled?: boolean; }) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const active = DEPTH_OPTIONS.find((o) => o.value === depth)!;
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);
  return (
    <div ref={containerRef} className="analyze-depth-dropdown-root">
      <button type="button" disabled={disabled} onClick={() => setOpen((v) => !v)} className="analyze-depth-dropdown-trigger" aria-haspopup="listbox" aria-expanded={open} aria-label={`Analysis mode: ${active.label}`}>
        <span className="analyze-depth-dropdown-icon">{active.icon}</span>
        <span className="analyze-depth-dropdown-label">{active.label}</span>
        <ChevronDown className={`analyze-depth-dropdown-chevron${open ? " is-open" : ""}`} strokeWidth={2} />
      </button>
      {open && (
        <div className="analyze-depth-dropdown-menu" role="listbox" aria-label="Analysis mode">
          {DEPTH_OPTIONS.map((opt) => (
            <button key={opt.value} type="button" role="option" aria-selected={depth === opt.value} onClick={() => { onChange(opt.value); setOpen(false); }} className={`analyze-depth-dropdown-item${depth === opt.value ? " is-active" : ""}`}>
              <span className="analyze-depth-dropdown-item-icon">{opt.icon}</span>
              <span className="analyze-depth-dropdown-item-label">{opt.label}</span>
              {depth === opt.value && <span className="analyze-depth-dropdown-item-check" aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function AnalysisComposer({
  value, onChange, onAnalyze, onAttachFiles, onOpenVault, onOpenQuestions,
  documents, onRemoveDocument, playbookDocId = null, onTogglePlaybook, allowSinglePlaybookToggle = false,
  answerStyle: _answerStyle = "auto", analysisDepth, showDepth = true,
  onSetAnswerStyle: _onSetAnswerStyle, onSetAnalysisDepth,
  skillOptions = [], skillId = "", draftSkillCount = 0, onSetSkill, onOpenSkills,
  canAnalyze: _canAnalyze, isAnalyzing, onStop, isStopping = false, isUploading = false, pendingUploads = [], validationMessage,
  placeholder: customPlaceholder, maxWidth,
  isDragging = false, onDragOver, onDragLeave, onDrop, variant = "landing",
}: AnalysisComposerProps) {
  const isFollowUp = variant === "followup";
  const isRich = variant === "landing" || isFollowUp;
  const { ref: textareaRef, adjust } = useAutoResize(isFollowUp ? 40 : 72, isFollowUp ? 140 : 168);
  const docIds = new Set(documents.map((d) => d.id));
  const pendingInFlight = pendingUploads.filter(
    (u) =>
      u.status === "pending" ||
      u.status === "uploading" ||
      u.status === "processing" ||
      (u.status === "done" && (!u.fileId || !docIds.has(u.fileId)))
  );
  const hasUploading = pendingUploads.some(
    (u) => u.status === "pending" || u.status === "uploading" || u.status === "processing"
  );
  const activeSkill = skillOptions.find((o) => o.value === skillId) ?? null;
  const hasAttachments = documents.length > 0 || pendingInFlight.length > 0 || Boolean(activeSkill);
  const submitBlocked = isAnalyzing || isUploading || hasUploading;
  const showStop = Boolean(isAnalyzing && onStop);
  const canSend = value.trim().length > 0 && !submitBlocked;

  useEffect(() => { adjust(); }, [value, adjust]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (value.trim() && !submitBlocked) onAnalyze(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); if (value.trim() && !submitBlocked) onAnalyze(); }
  };

  const placeholder =
    customPlaceholder ??
    (isFollowUp
      ? "Ask a follow-up or attach another document\u2026"
      : "Ask a question or describe the analysis you want LORA to perform\u2026");

  if (isRich) {
    return (
      <div
        className="relative w-full mx-auto"
        style={{ maxWidth: maxWidth ?? "720px" }}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        {isDragging && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[24px]" style={{ background: "rgba(79, 91, 217, 0.06)" }}>
            <span className="text-[13px] font-medium text-[#4F5BD9]">Drop file to attach</span>
          </div>
        )}
        <div className="pcl-composer relative overflow-visible">
          {hasAttachments && (
            <div className="flex flex-wrap gap-2 px-5 pt-3.5 pb-0">
              {documents.map((doc) => (
                <ComposerDocumentCard
                  key={`${doc.type}-${doc.id}`}
                  document={doc}
                  onRemove={() => onRemoveDocument(doc)}
                  showPlaybookToggle={(allowSinglePlaybookToggle || documents.length > 1) && doc.type !== "folder"}
                  isPlaybook={playbookDocId === doc.id}
                  onTogglePlaybook={onTogglePlaybook ? () => onTogglePlaybook(doc) : undefined}
                />
              ))}
              {pendingInFlight.map((item) =>
                item.status === "done" ? (
                  <ComposerDocumentCard
                    key={item.id}
                    document={{ id: item.fileId ?? item.id, title: item.file.name, type: "ephemeral" }}
                    onRemove={() => {}}
                  />
                ) : (
                  <UploadingDocumentCard key={item.id} item={item} />
                )
              )}
              {activeSkill && onSetSkill && (
                <ComposerSkillCard
                  label={activeSkill.label}
                  onClick={onOpenSkills}
                  onRemove={() => onSetSkill("")}
                />
              )}
            </div>
          )}

          <div className={`flex items-start gap-3 px-5 ${isFollowUp ? "pt-3 pb-0.5" : "pt-4 pb-1"}`}>
            <textarea
              ref={textareaRef} value={value} rows={isFollowUp ? 1 : 3}
              onChange={(e) => { onChange(e.target.value); adjust(); }}
              onKeyDown={handleKeyDown} placeholder={placeholder} disabled={isAnalyzing}
              className="pcl-input flex-1 bg-transparent text-[14px] leading-[1.55] resize-none outline-none"
              style={{
                minHeight: isFollowUp ? 40 : 72,
                maxHeight: isFollowUp ? 140 : 168,
                color: "#1a1a1a",
                fontWeight: 400,
              }}
              aria-label={isFollowUp ? "Follow-up request" : "Analysis request"}
            />
          </div>

          {/* ── Toolbar row ─────────────────────────────────────────────── */}
          <div className={`flex items-center gap-2 px-4 ${isFollowUp ? "pb-3 pt-1.5" : "pb-3.5 pt-2"}`}>
            <ComposerToolbarMenus
              onAttachFiles={onAttachFiles}
              onOpenVault={onOpenVault}
              skillOptions={skillOptions}
              skillId={skillId}
              draftSkillCount={draftSkillCount}
              onSetSkill={onSetSkill}
              onOpenSkills={onOpenSkills}
              disabled={isAnalyzing}
              isUploading={isUploading}
              openUpward={isFollowUp}
            />
            {isFollowUp && onOpenQuestions && (
              <button
                type="button"
                onClick={onOpenQuestions}
                disabled={isAnalyzing}
                className="analyze-toolbar-btn"
                aria-label="Browse questions"
                title="Browse questions"
              >
                <BookOpen className="h-[15px] w-[15px]" strokeWidth={1.75} />
              </button>
            )}
            <div className="flex-1" />
            {showDepth && <DepthDropdown depth={analysisDepth} onChange={onSetAnalysisDepth} disabled={isAnalyzing} />}
            {showStop ? (
              <button
                type="button"
                disabled={isStopping}
                onClick={onStop}
                className="analyze-enter-btn primary-gradient"
                aria-label={isStopping ? "Stopping analysis\u2026" : "Stop analysis"}
                title={isStopping ? "Stopping\u2026" : "Stop analysis"}
              >
                {isStopping ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <span className="inline-block h-3 w-3 rounded-[2.5px] bg-white" />
                )}
              </button>
            ) : (
              <button type="button" disabled={!canSend} onClick={onAnalyze} className="analyze-enter-btn primary-gradient" aria-label={isAnalyzing ? "Analyzing\u2026" : "Analyze"}>
                {submitBlocked ? <Loader2 className="h-4 w-4 animate-spin" /> : <CornerDownLeft className="h-4 w-4" strokeWidth={2} />}
              </button>
            )}
          </div>
        </div>

        {validationMessage && !isUploading && (
          <p className="mt-3 text-center text-[13px] text-badge-red-text" role="alert">{validationMessage}</p>
        )}
      </div>
    );
  }

  // Default (compact) variant
  return (
    <div className="w-full relative max-w-[720px] mx-auto" onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      <div className="pcl-composer relative overflow-visible">
        <div className="flex items-start gap-3 px-5 pt-4 pb-1">
          <textarea ref={textareaRef} value={value} onChange={(e) => { onChange(e.target.value); adjust(); }} onKeyDown={handleKeyDown} placeholder={placeholder} disabled={isAnalyzing} className="pcl-input flex-1 bg-transparent text-[14px] leading-[1.55] resize-none outline-none" style={{ minHeight: 72, maxHeight: 168, color: "#1a1a1a" }} rows={3} />
        </div>
        <div className="flex items-center gap-2 px-4 pb-3.5 pt-2">
          <button type="button" onClick={onAttachFiles} disabled={isAnalyzing || isUploading} className="pcl-attach-btn w-8 h-8 flex items-center justify-center rounded-full bg-[#F4F4F5] text-[#71717A]">
            <Paperclip className="w-[15px] h-[15px]" />
          </button>
          <div className="flex-1" />
          {showStop ? (
            <button
              type="button"
              disabled={isStopping}
              onClick={onStop}
              className="pcl-enter-btn primary-gradient w-9 h-9 flex items-center justify-center rounded-full disabled:opacity-40 text-white"
              aria-label={isStopping ? "Stopping analysis\u2026" : "Stop analysis"}
              title={isStopping ? "Stopping\u2026" : "Stop analysis"}
            >
              {isStopping ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <span className="inline-block h-3 w-3 rounded-[2.5px] bg-white" />
              )}
            </button>
          ) : (
            <button type="button" disabled={!canSend} onClick={onAnalyze} className="pcl-enter-btn w-9 h-9 flex items-center justify-center rounded-full disabled:opacity-40 bg-[#18181B] text-white">
              {submitBlocked ? <Loader2 className="w-4 h-4 animate-spin" /> : <CornerDownLeft className="w-4 h-4" />}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

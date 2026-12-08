import { useRef, useState, useEffect, useMemo } from "react";
import {
  Paperclip,
  CornerDownLeft,
  Loader2,
  Zap,
  Microscope,
  ChevronDown,
  BookOpen,
  Layers,
  Check,
  Plus,
} from "lucide-react";
import { useAutoResize } from "../hooks/useAutoResize";
import { AnswerStyle, AnalysisDepth, type PendingUpload } from "../types";
import { SelectedDocument } from "../documentSelection";
import { ComposerDocumentCard, ComposerSkillCard, UploadingDocumentCard } from "./ComposerDocumentCard";
import { ComposerToolbarMenus } from "./ComposerToolbarMenus";
import type { ComposerConnectorApp } from "./ComposerToolbarMenus";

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
  /** Google Drive import (see ComposerToolbarMenus.onAddFromDrive). */
  onAddFromDrive?: () => void;
  /** Progress text while a Drive sign-in, pick or import runs; empty when idle. */
  driveStatus?: string;
  /** Drive is connected: hide the "Connect" pill and show the account instead. */
  driveConnected?: boolean;
  driveAccount?: string | null;
  onManageConnections?: () => void;
  /** Apps an administrator added (MCP), for the Connectors menu. */
  connectorApps?: ComposerConnectorApp[];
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

interface SlashMatch {
  start: number;
  end: number;
  query: string;
}

/** Detects a `/skill` token at the current caret when `/` is at start-of-input or after whitespace (never inside URLs). */
function detectSlashTrigger(text: string, caret: number): SlashMatch | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)(\/([^\s/]*))$/.exec(before);
  if (!match) return null;
  const token = match[1]!;
  return {
    start: caret - token.length,
    end: caret,
    query: match[2] ?? "",
  };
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
  onAddFromDrive, connectorApps = [], driveStatus = "", driveConnected = false, driveAccount = null, onManageConnections,
}: AnalysisComposerProps) {
  const isFollowUp = variant === "followup";
  const isRich = variant === "landing" || isFollowUp;
  const { ref: textareaRef, adjust } = useAutoResize(isFollowUp ? 40 : 72, isFollowUp ? 140 : 168);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const [slashMatch, setSlashMatch] = useState<SlashMatch | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);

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
  const submitBlocked = isAnalyzing || isUploading || hasUploading || !!driveStatus;
  const showStop = Boolean(isAnalyzing && onStop);
  const canSend = value.trim().length > 0 && !submitBlocked;

  const slashEnabled = Boolean(isRich && onSetSkill && !isAnalyzing);
  const filteredSkills = useMemo(() => {
    if (!slashMatch) return [];
    const q = slashMatch.query.trim().toLowerCase();
    if (!q) return skillOptions;
    return skillOptions.filter((opt) => opt.label.toLowerCase().includes(q));
  }, [slashMatch, skillOptions]);
  const slashOpen = slashEnabled && slashMatch !== null;

  useEffect(() => { adjust(); }, [value, adjust]);

  // Reset highlighted index when query changes or filtered list shrinks.
  useEffect(() => {
    setSlashIndex(0);
  }, [slashMatch?.query]);

  useEffect(() => {
    if (slashIndex >= filteredSkills.length && filteredSkills.length > 0) {
      setSlashIndex(filteredSkills.length - 1);
    }
  }, [filteredSkills.length, slashIndex]);

  // Close slash popover on outside click.
  useEffect(() => {
    if (!slashOpen) return;
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        slashMenuRef.current &&
        !slashMenuRef.current.contains(target) &&
        textareaRef.current &&
        !textareaRef.current.contains(target)
      ) {
        setSlashMatch(null);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [slashOpen, textareaRef]);

  const applySlashSkill = (opt: { value: string; label: string }) => {
    if (!onSetSkill) return;
    onSetSkill(opt.value);
    if (slashMatch) {
      const before = value.slice(0, slashMatch.start);
      const after = value.slice(slashMatch.end);
      // Avoid leaving double spaces when removing `/query` mid-sentence.
      const nextValue =
        before.endsWith(" ") && after.startsWith(" ")
          ? `${before}${after.slice(1)}`
          : `${before}${after}`;
      const nextCaret = before.length;
      onChange(nextValue);
      setSlashMatch(null);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    } else {
      setSlashMatch(null);
    }
  };

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextVal = e.target.value;
    onChange(nextVal);
    adjust();
    if (slashEnabled) {
      const caret = e.target.selectionStart ?? nextVal.length;
      setSlashMatch(detectSlashTrigger(nextVal, caret));
    } else if (slashMatch) {
      setSlashMatch(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (slashOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashMatch(null);
        return;
      }
      if (filteredSkills.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashIndex((i) => (i + 1) % filteredSkills.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashIndex((i) => (i - 1 + filteredSkills.length) % filteredSkills.length);
          return;
        }
        if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
          e.preventDefault();
          const chosen = filteredSkills[slashIndex] ?? filteredSkills[0];
          if (chosen) applySlashSkill(chosen);
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (value.trim() && !submitBlocked) onAnalyze(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); if (value.trim() && !submitBlocked) onAnalyze(); }
  };

  const placeholder =
    customPlaceholder ??
    (isFollowUp
      ? "Ask a follow-up, attach a file, or type / to add a skill\u2026"
      : "Ask a question, attach a contract, or type / to add a skill\u2026");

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
          {slashOpen && (
            <div
              ref={slashMenuRef}
              role="listbox"
              aria-label="Attach a skill"
              className="absolute bottom-full left-0 z-30 mb-2 w-full max-w-[380px] overflow-hidden rounded-2xl border border-[#EAECF0] bg-white shadow-[0_14px_34px_rgba(16,24,40,0.12)]"
            >
              <div className="flex items-center justify-between border-b border-[#F2F4F7] bg-[#F9FAFB] px-3.5 py-2">
                <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#344054]">
                  <Layers className="h-3.5 w-3.5 text-[#4F5BD9]" strokeWidth={2} aria-hidden="true" />
                  <span>Attach a skill</span>
                  {slashMatch?.query && (
                    <span className="rounded bg-[#EEF2FF] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[#4F5BD9]">
                      /{slashMatch.query}
                    </span>
                  )}
                </div>
                <span className="text-[10.5px] text-[#98A2B3]">↑↓ · Enter</span>
              </div>

              <div className="max-h-[240px] overflow-y-auto p-1.5">
                {filteredSkills.length > 0 ? (
                  filteredSkills.map((opt, idx) => {
                    const isActive = idx === slashIndex;
                    const isSelected = opt.value === skillId;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        onMouseEnter={() => setSlashIndex(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          applySlashSkill(opt);
                        }}
                        className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                          isActive ? "bg-[#EEF2FF] text-[#101828]" : "text-[#344054] hover:bg-[#F9FAFB]"
                        }`}
                      >
                        <span
                          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors ${
                            isActive || isSelected
                              ? "bg-[#4F5BD9] text-white"
                              : "bg-[#EEF2FF] text-[#4F5BD9]"
                          }`}
                        >
                          <Layers className="h-3.5 w-3.5" strokeWidth={1.9} aria-hidden="true" />
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                          {opt.label}
                        </span>
                        {isSelected && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#EEF2FF] px-2 py-0.5 text-[10.5px] font-semibold text-[#4F5BD9]">
                            <Check className="h-3 w-3" strokeWidth={2.2} aria-hidden="true" />
                            Attached
                          </span>
                        )}
                      </button>
                    );
                  })
                ) : (
                  <div className="px-3 py-4 text-center">
                    <p className="text-[12.5px] font-medium text-[#475467]">
                      {skillOptions.length === 0
                        ? "No approved skills available yet"
                        : `No skills matching “/${slashMatch?.query}”`}
                    </p>
                    {draftSkillCount > 0 && (
                      <p className="mt-1 text-[11px] text-[#667085]">
                        {draftSkillCount} draft {draftSkillCount === 1 ? "skill" : "skills"} awaiting approval
                      </p>
                    )}
                  </div>
                )}
              </div>

              {onOpenSkills && (
                <div className="border-t border-[#F2F4F7] bg-[#FCFCFD] p-1.5">
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setSlashMatch(null);
                      onOpenSkills();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-[#4F5BD9] transition-colors hover:bg-[#EEF2FF]"
                  >
                    <Plus className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
                    <span>Manage or upload skills…</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {hasAttachments && (
            <div className="flex flex-wrap gap-2 px-5 pt-3.5 pb-0">
              {documents.map((doc) => (
                <ComposerDocumentCard
                  key={`${doc.type}-${doc.id}`}
                  document={doc}
                  onRemove={() => onRemoveDocument(doc)}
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
              onChange={handleTextChange}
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
              onAddFromDrive={onAddFromDrive}
              driveBusy={!!driveStatus}
              driveConnected={driveConnected}
              driveAccount={driveAccount}
              onManageConnections={onManageConnections}
              connectorApps={connectorApps}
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

        {validationMessage && !isUploading && !driveStatus && (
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

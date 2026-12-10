import { RedlineActions } from "./RedlineActions";
import { ExternalActionCards } from "./ExternalActionCards";
import { GoogleDriveIcon } from "../../connectors/ConnectorIcons";
import React, { useRef, useEffect, useState, useMemo, memo, useSyncExternalStore } from "react";
import {
  Copy,
  Printer,
  Check,
  ExternalLink,
  FileText,
  Folder,
  Layers,
  Link2,
  X,
} from "lucide-react";
import type { AnalysisDepth, AnalysisTraceStep, EvidenceCitation, Message, PendingUpload } from "../types";
import type { SelectedDocument } from "../documentSelection";
import { renderContentText, StreamingPlainText } from "../utils";
import { ensureAnalyzeStyles } from "../ensureAnalyzeStyles";
import { useReportScroll } from "../hooks/useReportScroll";
import type { StreamingStore } from "../streamingStore";
import type { AnalysisOpenQuestion } from "../api/analysisJobs";
import QuestionLibraryModal from "./QuestionLibraryModal";
import { AnalysisComposer } from "./AnalysisComposer";
import { ThinkingSteps } from "./ThinkingSteps";
import { LoraAvatar } from "../../../shared/components/LoraAvatar";
import { useAppContext } from "../../../contexts/AppContext";
import { fetchSectionCitation } from "../api/analyzeApi";
import { CitationButtons, FindingActions } from "./ReviewEvidence";

function hasWideTableInMessages(messages: Message[]): boolean {
  return messages.some((m) => {
    if (m.sender !== "gemini" || !m.text) return false;
    if (/\|\s*Requirement\s*\|\s*Status\s*\|\s*Evidence\s*\|\s*Finding\s*\|\s*Action\s*\|/i.test(m.text)) {
      return true;
    }
    return m.text.split("\n").some(
      (line) => line.startsWith("|") && /\|\s*Requirement\s*\|/i.test(line) && /\|\s*Status\s*\|/i.test(line)
    );
  });
}

function resolveReportColumnMaxWidth(hasRefs: boolean, hasWideTable: boolean): string {
  if (hasWideTable && hasRefs) return "100%";
  if (hasWideTable) return "980px";
  if (hasRefs) return "760px";
  return "840px";
}

interface ReportViewProps {
  activeReportDocName: string;
  chatMessages: Message[];
  showCopyToast: boolean;
  onBack: () => void;
  onCopy: () => void;
  onDownload: () => void;
  onPrint: () => void;
  openQuestions?: AnalysisOpenQuestion[];
  askResolved?: boolean;
  askDisabled?: boolean;
  onAskSubmit?: (answers: Record<string, string>) => void;
  isStreaming?: boolean;
  progressMessage?: string;
  streamingStore?: StreamingStore;
  activeTraceSteps?: AnalysisTraceStep[];
  turnStartedAt?: number | null;
  /** Stops the running analysis (shown while it runs). */
  onStop?: () => void;
  onSendFollowUp?: (text: string) => void;
  questionsLibrary?: string[];
  onOpenHistory?: () => void;
  followUpDocuments?: SelectedDocument[];
  onRemoveFollowUpDocument?: (doc: SelectedDocument) => void;
  followUpPlaybookDocId?: string | null;
  onToggleFollowUpPlaybook?: (doc: SelectedDocument) => void;
  onAttachFiles?: () => void;
  onOpenVault?: () => void;
  onAddFromDrive?: () => void;
  connectorApps?: import("./ComposerToolbarMenus").ComposerConnectorApp[];
  /** Opens the Google Drive picker with a search filled in (from a "Pick from Google Drive" card). */
  onPickFromDrive?: (query: string) => void;
  driveStatus?: string;
  driveConnected?: boolean;
  driveAccount?: string | null;
  onManageConnections?: () => void;
  isUploading?: boolean;
  pendingUploads?: PendingUpload[];
  isDragging?: boolean;
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: () => void;
  onDrop?: (e: React.DragEvent) => void;
  analysisDepth?: AnalysisDepth;
  onSetAnalysisDepth?: (depth: AnalysisDepth) => void;
  skillOptions?: { value: string; label: string }[];
  skillId?: string;
  draftSkillCount?: number;
  onSetSkill?: (skillId: string) => void;
  onOpenSkills?: () => void;
  validationMessage?: string;
  reviewSettings?: React.ReactNode;
  reviewSettingsSaving?: boolean;
  intake?: React.ReactNode;
  sessionId?: string | null;
  onOpenCitation?: (sessionId: string, citation: EvidenceCitation) => void;
}

/** Unique source entry for the references panel */
interface RefEntry {
  index: number;
  title: string;
  citation: string;
  url: string;
}

function buildRefList(messages: Message[]): RefEntry[] {
  const seen = new Map<string, RefEntry>();
  let counter = 1;
  for (const msg of messages) {
    if (msg.sender !== "gemini" || !msg.sources) continue;
    for (const s of msg.sources) {
      const key = s.title + "||" + s.citation;
      if (!seen.has(key)) {
        // Build the best available URL from the citation / title
        const url = s.citation.startsWith("http")
          ? s.citation
          : `https://www.google.com/search?q=${encodeURIComponent(s.title)}`;
        seen.set(key, { index: counter++, title: s.title, citation: s.citation, url });
      }
    }
  }
  return Array.from(seen.values());
}

/** References side panel */
function ReferencesPanel({ refs }: { refs: RefEntry[] }) {
  if (refs.length === 0) return null;

  return (
    <aside className="analyze-refs-panel hidden lg:flex no-print">
      <div className="flex shrink-0 items-center gap-2 px-5 pt-5 pb-3">
        <Link2 className="h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" strokeWidth={1.75} />
        <p className="m-0 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#98A2B3]">
          References
        </p>
      </div>
      <div className="flex-1 overflow-y-auto px-3 pb-5">
        <div className="space-y-0.5">
          {refs.map((ref) => (
            <a
              key={ref.index}
              href={ref.url}
              target="_blank"
              rel="noreferrer noopener"
              className="analyze-refs-item group"
            >
              <span className="analyze-refs-citation shrink-0">{ref.index}</span>
              <div className="min-w-0 flex-1">
                <p className="analyze-refs-title m-0 line-clamp-2">{ref.title}</p>
                <p className="m-0 mt-0.5 truncate text-[11px] text-[#98A2B3]">
                  {ref.citation}
                </p>
              </div>
              <ExternalLink
                className="h-3 w-3 shrink-0 text-[#D0D5DD] opacity-0 transition-opacity group-hover:opacity-100 mt-0.5"
                strokeWidth={1.75}
              />
            </a>
          ))}
        </div>
      </div>
    </aside>
  );
}

/** field:"documentRoles" answer format the backend parser expects: "docId:role;docId:role". */
function composeDocumentRolesAnswer(
  perDocumentRoles: Array<{ docId: string; title: string }>,
  selections: Record<string, "target" | "reference">
): string {
  return perDocumentRoles
    .map(({ docId }) => (selections[docId] ? `${docId}:${selections[docId]}` : ""))
    .filter(Boolean)
    .join(";");
}

function DocumentRolePicker({
  perDocumentRoles,
  selections,
  disabled,
  onChange,
}: {
  perDocumentRoles: Array<{ docId: string; title: string }>;
  selections: Record<string, "target" | "reference">;
  disabled?: boolean;
  onChange: (docId: string, role: "target" | "reference") => void;
}) {
  return (
    <div className="space-y-2">
      {perDocumentRoles.map(({ docId, title }) => (
        <div
          key={docId}
          className="flex items-center justify-between gap-3 rounded-md border border-[#E4E4E7] bg-[#FAFAFA] px-2.5 py-1.5"
        >
          <span className="text-[12.5px] text-[#3F3F46] truncate" title={title}>
            {title}
          </span>
          <div className="flex gap-1 shrink-0">
            {(["reference", "target"] as const).map((role) => {
              const selected = selections[docId] === role;
              return (
                <button
                  key={role}
                  type="button"
                  disabled={disabled}
                  onClick={() => onChange(docId, role)}
                  className={`px-2 py-1 rounded text-[11.5px] border transition-colors ${
                    selected
                      ? "border-[#3F3F46] bg-[#3F3F46] text-white"
                      : "border-[#E4E4E7] bg-white text-[#52525B] hover:border-[#A1A1AA]"
                  } disabled:opacity-60`}
                >
                  {role === "reference" ? "Playbook" : "Target"}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function AskQuestionCard({
  questions,
  resolved,
  disabled,
  onSubmit,
}: {
  questions: AnalysisOpenQuestion[];
  resolved?: boolean;
  disabled?: boolean;
  onSubmit?: (answers: Record<string, string>) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const q of questions) initial[q.id] = "";
    return initial;
  });
  const [docRoleSelections, setDocRoleSelections] = useState<
    Record<string, Record<string, "target" | "reference">>
  >(() => {
    const initial: Record<string, Record<string, "target" | "reference">> = {};
    for (const q of questions) if (q.perDocumentRoles) initial[q.id] = {};
    return initial;
  });

  const isFilled = (q: AnalysisOpenQuestion) => {
    if (q.perDocumentRoles && q.perDocumentRoles.length > 0) {
      const selections = docRoleSelections[q.id] || {};
      return q.perDocumentRoles.every((d) => Boolean(selections[d.docId]));
    }
    return (answers[q.id] || "").trim().length > 0;
  };
  const allFilled = questions.every(isFilled);

  const buildSubmission = (): Record<string, string> => {
    const out = { ...answers };
    for (const q of questions) {
      if (q.perDocumentRoles && q.perDocumentRoles.length > 0) {
        out[q.id] = composeDocumentRolesAnswer(q.perDocumentRoles, docRoleSelections[q.id] || {});
      }
    }
    return out;
  };

  return (
    <div className="rounded-xl border border-[#E4E4E7] bg-white px-5 py-4 shadow-sm">
      <p className="text-[13.5px] text-[#3F3F46] leading-[1.65] mb-3 m-0">
        I need a few details before I can finish this analysis:
      </p>
      <div className="space-y-3.5">
        {questions.map((q) => (
          <div key={q.id} className="space-y-1.5">
            <label className="block text-[12.5px] font-medium text-[#52525B] leading-snug">
              {q.question}
              {q.severity === "critical" && (
                <span className="ml-1 text-[#DC2626]">*</span>
              )}
            </label>
            {q.perDocumentRoles && q.perDocumentRoles.length > 0 ? (
              <DocumentRolePicker
                perDocumentRoles={q.perDocumentRoles}
                selections={docRoleSelections[q.id] || {}}
                disabled={resolved || disabled}
                onChange={(docId, role) =>
                  setDocRoleSelections((prev) => ({
                    ...prev,
                    [q.id]: { ...(prev[q.id] || {}), [docId]: role },
                  }))
                }
              />
            ) : q.options && q.options.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {q.options.map((opt) => {
                  const selected = answers[q.id] === opt;
                  return (
                    <button
                      key={opt}
                      type="button"
                      disabled={resolved || disabled}
                      onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt }))}
                      className={`px-2.5 py-1 rounded-md text-[12px] border transition-colors ${
                        selected
                          ? "border-[#3F3F46] bg-[#3F3F46] text-white"
                          : "border-[#E4E4E7] bg-[#FAFAFA] text-[#52525B] hover:border-[#A1A1AA]"
                      } disabled:opacity-60`}
                    >
                      {opt}
                    </button>
                  );
                })}
              </div>
            ) : (
              <input
                type="text"
                value={answers[q.id] || ""}
                disabled={resolved || disabled}
                onChange={(e) =>
                  setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))
                }
                placeholder={
                  q.placeholder
                    ? (q.placeholder.startsWith("e.g.") ? q.placeholder : `e.g. ${q.placeholder}`)
                    : q.example
                    ? (q.example.startsWith("e.g.") ? q.example : `e.g. ${q.example}`)
                    : "e.g. Your answer"
                }
                className="w-full rounded-md border border-[#E4E4E7] bg-[#FAFAFA] px-2.5 py-1.5 text-[13px] text-[#3F3F46] outline-none focus:border-[#A1A1AA] disabled:opacity-60"
              />
            )}
          </div>
        ))}
      </div>
      {!resolved && (
        <button
          type="button"
          disabled={disabled || !allFilled}
          onClick={() => onSubmit?.(buildSubmission())}
          className="mt-3.5 w-full rounded-lg primary-gradient text-white text-[13px] font-medium py-2 disabled:opacity-40 hover:opacity-90 transition-opacity border-none cursor-pointer"
        >
          Continue analysis
        </button>
      )}
      {resolved && (
        <p className="mt-3 text-[12px] text-[#71717A] italic m-0">Answers submitted.</p>
      )}
    </div>
  );
}

function StreamStatus({ message }: { message: string }) {
  return (
    <span className="analyze-status-shimmer" aria-live="polite">
      {message}
    </span>
  );
}

function LiveThinkingPanel({
  store,
  steps,
  progressMessage,
  startedAt,
}: {
  store: StreamingStore;
  steps: AnalysisTraceStep[];
  progressMessage?: string;
  startedAt?: number | null;
}) {
  const text = useSyncExternalStore(store.subscribe, store.getText, store.getText);
  return (
    <ThinkingSteps
      steps={steps}
      isRunning
      isStreamingText={Boolean(text)}
      progressMessage={progressMessage}
      startedAt={startedAt}
    />
  );
}

const USER_URL_RE = /https?:\/\/[^\s<>"'\]…]+/gi;

function splitUserUrlTrailing(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if (/[.,;:!?]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, trailing };
}

function renderUserMessageWithLinks(text: string): React.ReactNode {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(USER_URL_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      nodes.push(text.slice(cursor, start));
    }
    const raw = match[0];
    const { url, trailing } = splitUserUrlTrailing(raw);
    if (url) {
      nodes.push(
        <a
          key={`${start}-${url}`}
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="analyze-user-link"
        >
          {url}
        </a>
      );
    }
    if (trailing) nodes.push(trailing);
    cursor = start + raw.length;
  }
  if (cursor === 0) return text;
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

interface ReportMessageListProps {
  onPickFromDrive?: (query: string) => void;
  driveBusy?: boolean;
  chatMessages: Message[];
  openQuestions: AnalysisOpenQuestion[];
  progressMessage?: string;
  askResolved: boolean;
  askDisabled: boolean;
  streamingStore?: StreamingStore;
  activeTraceSteps: AnalysisTraceStep[];
  turnStartedAt?: number | null;
  onAskSubmit?: (answers: Record<string, string>) => void;
  onCopy: () => void;
  onPrint: () => void;
  onOpenCitation?: (sessionId: string, citation: EvidenceCitation) => void;
  onNextStep?: (text: string) => void;
  nextStepsDisabled?: boolean;
}

const ReportMessageList = memo(function ReportMessageList({
  chatMessages,
  openQuestions,
  progressMessage,
  askResolved,
  askDisabled,
  streamingStore,
  activeTraceSteps,
  turnStartedAt,
  onAskSubmit,
  onCopy,
  onPrint,
  onOpenCitation,
  onNextStep,
  nextStepsDisabled,
  onPickFromDrive,
  driveBusy = false,
}: ReportMessageListProps) {
  const primaryReport = chatMessages.find(
    (m) => m.sender === "gemini" && !m.loading && !m.streaming && Boolean(m.text)
  );
  const hasWideTable = hasWideTableInMessages(chatMessages);
  const hasRefs = useMemo(() => buildRefList(chatMessages).length > 0, [chatMessages]);

  return (
    <div
      className="mx-auto space-y-7 print-container analyze-prose-container"
      data-has-refs={hasRefs ? "true" : "false"}
      data-has-wide-table={hasWideTable ? "true" : "false"}
    >
      {chatMessages.length === 0 && openQuestions.length === 0 && (
        <div className="analyze-report-message flex items-center gap-2.5">
          <LoraAvatar isLoading size={28} />
          <StreamStatus message={progressMessage || "Thinking…"} />
        </div>
      )}

      {chatMessages.map((message, idx) => {
        const isUser = message.sender === "user";
        const isFirstAi =
          !isUser && chatMessages.findIndex((m) => m.sender === "gemini") === idx;
        const isStreamingMsg = Boolean(message.streaming);

        if (isUser) {
          return (
            <div key={idx} className="analyze-report-message no-print flex flex-col items-end gap-1.5">
              {message.attachments && message.attachments.length > 0 && (
                <div className="flex max-w-[min(85%,38rem)] flex-wrap justify-end gap-1.5">
                  {message.attachments.map((att, aIdx) =>
                    att.kind === "skill" ? (
                      <span
                        key={`${att.kind}-${att.label}-${aIdx}`}
                        title={att.label}
                        className="inline-flex max-w-[240px] items-center gap-1.5 rounded-xl border border-[#C7D2FE] bg-[#EEF2FF] px-2.5 py-1.5 text-[12px] font-medium text-[#3730A3] shadow-[0_1px_2px_rgba(16,24,40,0.03)]"
                      >
                        <Layers className="h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" strokeWidth={1.9} />
                        <span className="truncate">{att.label}</span>
                      </span>
                    ) : (
                      <span
                        key={`${att.kind}-${att.label}-${aIdx}`}
                        title={att.label}
                        className="inline-flex max-w-[260px] items-center gap-1.5 rounded-xl border border-[#E4E7EC] bg-white px-2.5 py-1.5 text-[12px] font-medium text-[#1F2937] shadow-[0_1px_2px_rgba(16,24,40,0.04)]"
                      >
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[#EEF2FF] text-[#4F5BD9]">
                          {att.kind === "folder" ? (
                            <Folder className="h-3 w-3" strokeWidth={2} />
                          ) : (
                            <FileText className="h-3 w-3" strokeWidth={2} />
                          )}
                        </span>
                        <span className="truncate">{att.label}</span>
                        {att.isPlaybook && (
                          <span className="shrink-0 rounded-md bg-[#EEF2FF] px-1.5 py-0.5 text-[10px] font-semibold text-[#4F5BD9]">
                            Playbook
                          </span>
                        )}
                      </span>
                    )
                  )}
                </div>
              )}
              <div className="analyze-user-bubble max-w-[min(80%,36rem)] whitespace-pre-wrap px-4 py-2.5">
                {renderUserMessageWithLinks(message.text)}
              </div>
            </div>
          );
        }

        const hasTrace = Boolean(
          (isStreamingMsg && streamingStore) ||
          (message.traceSteps && message.traceSteps.length > 0) ||
          message.traceSummary
        );

        return (
          <div key={idx} className="analyze-report-message w-full">
            <div className="mb-2 flex items-center gap-2">
              <LoraAvatar isLoading={isStreamingMsg} size={24} className="-ml-[5px]" />
              <p className="m-0 text-[13px] font-semibold leading-none tracking-[-0.01em] text-[#111827]">
                LORA
              </p>
            </div>

            {hasTrace || message.text ? (
              <div className="min-w-0">
                {!isStreamingMsg && (message.coverage?.standards?.length ?? 0) > 0 && onNextStep && <FindingActions onSend={onNextStep} disabled={nextStepsDisabled} />}
                {isStreamingMsg && streamingStore ? (
                  <LiveThinkingPanel
                    store={streamingStore}
                    steps={activeTraceSteps}
                    progressMessage={progressMessage}
                    startedAt={turnStartedAt}
                  />
                ) : (message.traceSteps?.length || message.traceSummary) ? (
                  <ThinkingSteps
                    steps={message.traceSteps ?? []}
                    isRunning={false}
                    durationMs={message.durationMs}
                    summary={message.traceSummary}
                  />
                ) : null}

                <div
                  className={`analyze-report-prose${
                    isStreamingMsg ? " is-streaming" : ""
                  }${hasWideTable ? " analyze-report-prose--wide-table" : ""}`}
                >
                  {isStreamingMsg && streamingStore ? (
                    <StreamingPlainText store={streamingStore} />
                  ) : message.text ? (
                    renderContentText(message.text, message.citations)
                  ) : null}
                </div>
                {!isStreamingMsg && message.sessionId && !!message.citations?.length && onOpenCitation ? (
                  <CitationButtons citations={message.citations} onOpen={citation => onOpenCitation(message.sessionId!, citation)} />
                ) : null}
                {!isStreamingMsg && (message.redlines?.length || message.auditTrail) ? (
                  <RedlineActions redlines={message.redlines ?? []} sessionId={message.sessionId} auditTrail={message.auditTrail} />
                ) : null}
                {!isStreamingMsg && message.drivePick && onPickFromDrive ? (
                  <DrivePickCard query={message.drivePick.query} busy={driveBusy} onPick={onPickFromDrive} />
                ) : null}
                {!isStreamingMsg && !!message.pendingActions?.length ? (
                  <ExternalActionCards actions={message.pendingActions} sessionId={message.sessionId} />
                ) : null}
                {isFirstAi && primaryReport && (
                  <div className="no-print mt-3 -ml-2.5 flex items-center gap-0.5">
                    {[
                      { icon: Copy, label: "Copy", onClick: onCopy },
                      { icon: Printer, label: "Print", onClick: onPrint },
                    ].map(({ icon: Icon, label, onClick }) => (
                      <button
                        key={label}
                        type="button"
                        onClick={onClick}
                        title={label}
                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-none bg-transparent px-2.5 text-[11px] font-medium leading-none text-[#667085] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9]"
                      >
                        <Icon className="block h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                        <span className="hidden leading-none sm:inline">{label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        );
      })}

      {openQuestions.length > 0 && (
        <div className="analyze-report-message no-print">
          <AskQuestionCard
            key={openQuestions.map((q) => q.id).join("-")}
            questions={openQuestions}
            resolved={askResolved}
            disabled={askDisabled}
            onSubmit={onAskSubmit}
          />
        </div>
      )}
    </div>
  );
});

export default function ReportView({
  activeReportDocName,
  chatMessages,
  showCopyToast,
  onBack,
  onCopy,
  onDownload,
  onPrint,
  openQuestions = [],
  askResolved = false,
  askDisabled = false,
  onAskSubmit,
  isStreaming = false,
  progressMessage,
  streamingStore,
  activeTraceSteps = [],
  onStop,
  turnStartedAt = null,
  onSendFollowUp,
  questionsLibrary = [],
  onOpenHistory,
  followUpDocuments = [],
  onRemoveFollowUpDocument,
  followUpPlaybookDocId = null,
  onToggleFollowUpPlaybook,
  onAttachFiles,
  onOpenVault,
  onAddFromDrive,
  connectorApps,
  onPickFromDrive,
  driveStatus,
  driveConnected,
  driveAccount,
  onManageConnections,
  isUploading = false,
  pendingUploads = [],
  isDragging = false,
  onDragOver,
  onDragLeave,
  onDrop,
  analysisDepth = "lite",
  onSetAnalysisDepth,
  skillOptions = [],
  skillId = "",
  draftSkillCount = 0,
  onSetSkill,
  onOpenSkills,
  validationMessage,
  reviewSettings: _reviewSettings,
  reviewSettingsSaving,
  intake,
  sessionId: propSessionId,
  onOpenCitation,
}: ReportViewProps) {
  const { authToken } = useAppContext();
  const effectiveSessionId =
    propSessionId ??
    [...chatMessages].reverse().find((m) => m.sessionId)?.sessionId ??
    null;
  const sessionIdRef = useRef<string | null>(effectiveSessionId);
  sessionIdRef.current = effectiveSessionId;
  const authTokenRef = useRef<string | null>(authToken);
  authTokenRef.current = authToken;
  const sectionCacheRef = useRef<Map<string, EvidenceCitation | null>>(new Map());
  const lookupAbortRef = useRef<AbortController | null>(null);

  const reportBodyRef = useRef<HTMLDivElement>(null);
  const popoverCloseTimerRef = useRef<number | null>(null);
  const [questionModalOpen, setQuestionModalOpen] = useState(false);
  const [mobileRefsOpen, setMobileRefsOpen] = useState(false);
  const [chatInput, setChatInput] = useState("");
  const [activePopover, setActivePopover] = useState<{
    docTitle: string;
    pointer: string;
    quote: string;
    loading?: boolean;
    x: number;
    y: number;
    citation?: EvidenceCitation;
    sessionId?: string;
  } | null>(null);

  const citationIndex = useMemo(() => {
    const map = new Map<string, { citation: EvidenceCitation; sessionId?: string }>();
    for (const msg of chatMessages) {
      for (const c of msg.citations ?? []) {
        map.set(c.id, { citation: c, sessionId: msg.sessionId });
      }
    }
    return map;
  }, [chatMessages]);
  const citationIndexRef = useRef(citationIndex);
  citationIndexRef.current = citationIndex;

  useEffect(() => {
    ensureAnalyzeStyles();
  }, []);

  useReportScroll(reportBodyRef);

  // Follow live streamed tokens gently while staying responsive if the user scrolls up to read.
  useEffect(() => {
    if (!isStreaming || !streamingStore) return;
    let rafId: number | null = null;
    const scrollIfNearBottom = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const el = reportBodyRef.current;
        if (!el) return;
        const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (distFromBottom < 140) {
          el.scrollTop = el.scrollHeight;
        }
      });
    };
    scrollIfNearBottom();
    const unsubscribe = streamingStore.subscribe(scrollIfNearBottom);
    return () => {
      unsubscribe();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [isStreaming, streamingStore]);

  const followUpBlocked = isStreaming || reviewSettingsSaving || (openQuestions.length > 0 && !askResolved);

  const handleSendFollowUp = () => {
    const text = chatInput.trim();
    if (!text || !onSendFollowUp || followUpBlocked) return;
    setChatInput("");
    onSendFollowUp(text);
  };

  // Clicking the truncated text itself expands/collapses every long cell in
  // that row. No separate visual button is necessary.
  useEffect(() => {
    const container = reportBodyRef.current;
    if (!container) return;

    function toggleRow(control: HTMLElement) {
      const row = control.closest("tr");
      if (!row) return;
      const expanded = !row.classList.contains("md-row-expanded");
      row.classList.toggle("md-row-expanded", expanded);
      row.querySelectorAll(".md-clause-text").forEach((textSpan) => {
        textSpan.classList.toggle("md-clause-expanded", expanded);
        textSpan.setAttribute("aria-expanded", String(expanded));
        textSpan.setAttribute(
          "aria-label",
          expanded ? "Collapse row" : "Expand row"
        );
        textSpan.setAttribute(
          "title",
          expanded ? "Click to collapse row" : "Click to expand row"
        );
      });
    }

    function handleToggleClick(e: MouseEvent) {
      const target = e.target as HTMLElement;
      if (target.closest("a")) return;
      const control = target.closest<HTMLElement>(".md-clause-text");
      if (control) toggleRow(control);
    }

    function handleToggleKeyDown(e: KeyboardEvent) {
      if (e.key !== "Enter" && e.key !== " ") return;
      const control = (e.target as HTMLElement).closest<HTMLElement>(
        ".md-clause-text"
      );
      if (!control) return;
      e.preventDefault();
      toggleRow(control);
    }

    container.addEventListener("click", handleToggleClick);
    container.addEventListener("keydown", handleToggleKeyDown);

    function cancelPopoverClose() {
      if (popoverCloseTimerRef.current !== null) {
        window.clearTimeout(popoverCloseTimerRef.current);
        popoverCloseTimerRef.current = null;
      }
    }

    function schedulePopoverClose() {
      cancelPopoverClose();
      popoverCloseTimerRef.current = window.setTimeout(() => {
        setActivePopover(null);
      }, 180);
    }

    function openCitationFromElement(target: HTMLElement) {
      cancelPopoverClose();
      lookupAbortRef.current?.abort();
      lookupAbortRef.current = null;

      const doc = target.getAttribute("data-doc") || "Document";
      const label = target.getAttribute("data-label") || "";
      const pointer = target.getAttribute("data-pointer") || label || "Clause";
      const quote = target.getAttribute("data-quote") || "";
      const citationId = target.getAttribute("data-citation-id") || "";
      const isInline = target.classList.contains("md-inline-citation");

      if (!quote && !isInline) return;

      const linked = citationId ? citationIndexRef.current.get(citationId) : undefined;
      const rect = target.getBoundingClientRect();
      const popoverWidth = Math.min(390, window.innerWidth - 32);
      const popoverHeight = 250;
      const x = Math.min(rect.left, window.innerWidth - popoverWidth - 16);
      const fitsBelow = rect.bottom + 8 + popoverHeight < window.innerHeight - 12;
      const y = fitsBelow
        ? rect.bottom + 8
        : Math.max(16, rect.top - popoverHeight - 8);
      const pos = { x: Math.max(16, x), y: Math.max(16, y) };

      if (quote) {
        setActivePopover({
          docTitle: doc,
          pointer,
          quote,
          ...pos,
          citation: linked?.citation,
          sessionId: linked?.sessionId ?? sessionIdRef.current ?? undefined,
        });
        return;
      }

      // On-demand section lookup from the session's uploaded documents so every citation shows real clause text.
      const sid = sessionIdRef.current;
      const token = authTokenRef.current;
      const refKey = label || pointer;
      if (!sid || !token || !refKey) return;

      const cacheKey = `${sid}:${refKey.toLowerCase()}`;
      if (sectionCacheRef.current.has(cacheKey)) {
        const cached = sectionCacheRef.current.get(cacheKey);
        if (!cached) {
          setActivePopover({
            docTitle: refKey,
            pointer: "Not found in uploaded files",
            quote: "",
            ...pos,
          });
          return;
        }
        setActivePopover({
          docTitle: cached.docName,
          pointer: cached.where,
          quote: cached.text,
          ...pos,
          citation: cached,
          sessionId: sid,
        });
        return;
      }

      setActivePopover({
        docTitle: doc,
        pointer: refKey,
        quote: "",
        loading: true,
        ...pos,
      });

      const controller = new AbortController();
      lookupAbortRef.current = controller;
      void fetchSectionCitation(token, sid, refKey, controller.signal)
        .then((found) => {
          if (controller.signal.aborted) return;
          sectionCacheRef.current.set(cacheKey, found);
          if (!found) {
            setActivePopover((prev) =>
              prev && prev.pointer === refKey
                ? { ...prev, loading: false, docTitle: refKey, pointer: "Not found in uploaded files", quote: "" }
                : prev
            );
            return;
          }
          setActivePopover((prev) =>
            prev && prev.pointer === refKey
              ? {
                  ...prev,
                  loading: false,
                  docTitle: found.docName,
                  pointer: found.where,
                  quote: found.text,
                  citation: found,
                  sessionId: sid,
                }
              : prev
          );
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setActivePopover((prev) => (prev && prev.pointer === refKey ? { ...prev, loading: false } : prev));
        });
    }

    function handleCitationPointer(e: MouseEvent) {
      const target = (e.target as HTMLElement).closest<HTMLElement>(".md-citation-badge, .md-inline-citation, .md-citation-card");
      if (!target) return;
      // Clicking a bottom citation card opens SourcePane directly via its own onClick; hover shows the preview card.
      if (e.type === "click" && target.classList.contains("md-citation-card")) {
        setActivePopover(null);
        return;
      }
      openCitationFromElement(target);
    }

    function handleCitationMouseOut(e: MouseEvent) {
      const leaving = (e.target as HTMLElement).closest<HTMLElement>(".md-citation-badge, .md-inline-citation, .md-citation-card");
      if (!leaving) return;
      const next = e.relatedTarget as HTMLElement | null;
      if (next?.closest(".analyze-citation-popover, .md-citation-badge, .md-inline-citation, .md-citation-card")) return;
      schedulePopoverClose();
    }

    function handleCitationKeyDown(e: KeyboardEvent) {
      if (e.key !== "Enter" && e.key !== " ") return;
      const target = (e.target as HTMLElement).closest<HTMLElement>(".md-citation-badge, .md-inline-citation");
      if (!target) return;
      e.preventDefault();
      openCitationFromElement(target);
    }

    container.addEventListener("mouseover", handleCitationPointer);
    container.addEventListener("mouseout", handleCitationMouseOut);
    container.addEventListener("click", handleCitationPointer);
    container.addEventListener("keydown", handleCitationKeyDown);

    return () => {
      cancelPopoverClose();
      container.removeEventListener("click", handleToggleClick);
      container.removeEventListener("keydown", handleToggleKeyDown);
      container.removeEventListener("mouseover", handleCitationPointer);
      container.removeEventListener("mouseout", handleCitationMouseOut);
      container.removeEventListener("click", handleCitationPointer);
      container.removeEventListener("keydown", handleCitationKeyDown);
    };
  }, []);

  const allRefs = useMemo(() => buildRefList(chatMessages), [chatMessages]);
  const hasRefs = allRefs.length > 0;
  const hasWideTable = useMemo(() => hasWideTableInMessages(chatMessages), [chatMessages]);
  const columnMaxWidth = resolveReportColumnMaxWidth(hasRefs, hasWideTable);

  return (
    <>
      <div className="analyze-report-surface flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* Body: main column (header + messages + composer share one aligned width) + optional RHS references panel */}
        <div className="min-h-0 flex-1 flex min-w-0">
          {/* Main left column */}
          <div
            className="min-h-0 flex-1 flex flex-col min-w-0"
            style={{ ["--analyze-col-max-width" as string]: columnMaxWidth }}
          >
            {/* Header */}
            <header className="no-print flex shrink-0 items-center justify-center border-b border-[#EAECF0]/80 bg-white/85 px-6 py-2.5 backdrop-blur-md">
              <div
                className="analyze-chat-session flex h-9 w-full items-center justify-between gap-3"
                style={{ maxWidth: columnMaxWidth }}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={onBack}
                    className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-transparent bg-transparent px-2 text-[12.5px] font-medium text-[#475467] transition-colors hover:border-[#EAECF0] hover:bg-[#F9FAFB] hover:text-[#101828]"
                    aria-label="Back to Analyze"
                    title="New analysis"
                  >
                    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M9.75 3.5L5.25 8L9.75 12.5"
                        stroke="currentColor"
                        strokeWidth="1.75"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span className="hidden sm:inline">Back</span>
                  </button>
                  <span className="h-4 w-px shrink-0 bg-[#E4E7EC]" aria-hidden="true" />
                  <p
                    className="m-0 truncate text-[13.5px] font-semibold tracking-[-0.015em] text-[#101828]"
                    title={activeReportDocName}
                  >
                    {activeReportDocName}
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {hasRefs && (
                    <button
                      type="button"
                      onClick={() => setMobileRefsOpen(true)}
                      className="lg:hidden no-print inline-flex items-center gap-1.5 rounded-lg bg-[#EEF2FF] px-2.5 py-1 text-[12px] font-semibold text-[#4F5BD9] transition-colors hover:bg-[#e0e7ff]"
                    >
                      <Link2 className="h-3.5 w-3.5" />
                      <span>Refs ({allRefs.length})</span>
                    </button>
                  )}

                  {onOpenHistory && (
                    <button
                      type="button"
                      onClick={onOpenHistory}
                      className="no-print analyze-history-btn"
                      aria-label="Analysis history"
                    >
                      <svg width="14" height="14" viewBox="0 0 18 18" fill="none" aria-hidden="true">
                        <rect x="2.5" y="3" width="13" height="12" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
                        <path d="M5.75 6.75H12.25M5.75 9.5H10.25M5.75 12.25H8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                      </svg>
                      <span>History</span>
                    </button>
                  )}
                </div>
              </div>
            </header>

            <div ref={reportBodyRef} className="analyze-report-scroll min-h-0 flex-1 overflow-y-auto px-6 pb-4 pt-6">
              {intake && (
                <div
                  className="mx-auto mb-3 analyze-prose-container"
                  data-has-refs={hasRefs ? "true" : "false"}
                  data-has-wide-table={hasWideTable ? "true" : "false"}
                >
                  {intake}
                </div>
              )}
              <ReportMessageList
                chatMessages={chatMessages}
                openQuestions={openQuestions}
                progressMessage={progressMessage}
                askResolved={askResolved}
                askDisabled={askDisabled}
                streamingStore={streamingStore}
                activeTraceSteps={activeTraceSteps}
                turnStartedAt={turnStartedAt}
                onAskSubmit={onAskSubmit}
                onCopy={onCopy}
                onPrint={onPrint}
                onOpenCitation={onOpenCitation}
                onNextStep={onSendFollowUp}
                nextStepsDisabled={followUpBlocked}
                onPickFromDrive={onPickFromDrive}
                driveBusy={!!driveStatus}
              />
            </div>

            <div className="analyze-composer-fade no-print shrink-0 px-6 pb-5 pt-6">
              <AnalysisComposer
                variant="followup"
                maxWidth={columnMaxWidth}
                value={chatInput}
                onChange={setChatInput}
                onAnalyze={handleSendFollowUp}
                onAttachFiles={onAttachFiles ?? (() => {})}
                onOpenVault={onOpenVault}
                onAddFromDrive={onAddFromDrive}
                connectorApps={connectorApps}
                driveStatus={driveStatus}
                driveConnected={driveConnected}
                driveAccount={driveAccount}
                onManageConnections={onManageConnections}
                onOpenQuestions={() => setQuestionModalOpen(true)}
                documents={followUpDocuments}
                onRemoveDocument={onRemoveFollowUpDocument ?? (() => {})}
                playbookDocId={followUpPlaybookDocId}
                onTogglePlaybook={onToggleFollowUpPlaybook}
                allowSinglePlaybookToggle
                analysisDepth={analysisDepth}
                showDepth
                onSetAnalysisDepth={onSetAnalysisDepth ?? (() => {})}
                skillOptions={skillOptions}
                skillId={skillId}
                draftSkillCount={draftSkillCount}
                onSetSkill={onSetSkill}
                onOpenSkills={onOpenSkills}
                canAnalyze={Boolean(chatInput.trim()) && !followUpBlocked}
                isAnalyzing={followUpBlocked}
                onStop={isStreaming ? onStop : undefined}
                isStopping={progressMessage === "Stopping…"}
                isUploading={isUploading}
                pendingUploads={pendingUploads}
                isDragging={isDragging}
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onDrop={onDrop}
                validationMessage={validationMessage}
                placeholder={
                  isStreaming
                    ? "Analysis is still writing…"
                    : openQuestions.length > 0 && !askResolved
                    ? "Answer the questions above to continue…"
                    : "Ask a follow-up or attach another document…"
                }
              />
            </div>
          </div>

          {/* RHS references panel — only shown when there are sources */}
          <ReferencesPanel refs={allRefs} />
        </div>

        {/* Question library modal */}
        {questionModalOpen && (
          <QuestionLibraryModal
            questionsLibrary={questionsLibrary}
            onApply={(text) => {
              setChatInput(text);
              setQuestionModalOpen(false);
            }}
            onClose={() => setQuestionModalOpen(false)}
          />
        )}

        {/* Mobile References Sheet */}
        {mobileRefsOpen && (
          <div className="lg:hidden fixed inset-0 z-50 flex flex-col justify-end bg-black/40 backdrop-blur-xs">
            <div className="bg-white rounded-t-2xl max-h-[75vh] flex flex-col overflow-hidden shadow-2xl">
              <div className="flex items-center justify-between px-5 py-3.5 border-b border-[#E4E4E7]">
                <div className="flex items-center gap-2">
                  <Link2 className="h-4 w-4 text-[#4F5BD9]" />
                  <span className="text-sm font-semibold text-[#111827]">
                    References ({allRefs.length})
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setMobileRefsOpen(false)}
                  className="p-1 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100"
                  aria-label="Close references"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="overflow-y-auto px-4 py-3 space-y-1">
                {allRefs.map((ref) => (
                  <a
                    key={ref.index}
                    href={ref.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="analyze-refs-item group"
                  >
                    <span className="analyze-refs-citation shrink-0">{ref.index}</span>
                    <div className="min-w-0 flex-1">
                      <p className="analyze-refs-title m-0 line-clamp-2">{ref.title}</p>
                      <p className="m-0 mt-0.5 truncate text-[11px] text-[#98A2B3]">
                        {ref.citation}
                      </p>
                    </div>
                    <ExternalLink
                      className="h-3 w-3 shrink-0 text-[#98A2B3] mt-0.5"
                      strokeWidth={1.75}
                    />
                  </a>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Floating Citation Clause Popover Card */}
        {activePopover && (
          <div
            className="analyze-citation-popover fixed z-50 rounded-2xl border border-[#EAECF0] bg-white p-3.5 shadow-[0_16px_36px_-4px_rgba(16,24,40,0.18)]"
            style={{
              top: `${activePopover.y}px`,
              left: `${activePopover.x}px`,
              width: "390px",
              maxWidth: "calc(100vw - 32px)",
            }}
            onMouseEnter={() => {
              if (popoverCloseTimerRef.current !== null) {
                window.clearTimeout(popoverCloseTimerRef.current);
                popoverCloseTimerRef.current = null;
              }
            }}
            onMouseLeave={() => setActivePopover(null)}
          >
            <div className="flex items-center justify-between gap-2 border-b border-[#F2F4F7] pb-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[#EEF2FF] text-[#4F5BD9]">
                  <FileText className="h-3.5 w-3.5" strokeWidth={1.9} />
                </span>
                <div className="min-w-0">
                  <p className="m-0 truncate text-[12px] font-semibold text-[#101828]" title={activePopover.docTitle}>
                    {activePopover.docTitle}
                  </p>
                  <p className="m-0 truncate text-[11px] font-medium text-[#4F5BD9]">
                    {activePopover.pointer}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActivePopover(null)}
                className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-lg border-none bg-transparent text-[#98A2B3] transition-colors hover:bg-[#F2F4F7] hover:text-[#344054]"
                aria-label="Close citation preview"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {activePopover.loading ? (
              <div className="mt-2.5 space-y-2 rounded-xl border border-[#F2F4F7] bg-[#F9FAFB] px-3 py-3">
                <div className="h-3 w-11/12 rounded bg-[#EAECF0] animate-pulse" />
                <div className="h-3 w-4/5 rounded bg-[#EAECF0] animate-pulse" />
                <div className="h-3 w-2/3 rounded bg-[#EAECF0] animate-pulse" />
              </div>
            ) : activePopover.quote ? (
              <div className="mt-2.5 max-h-[180px] overflow-y-auto rounded-xl border border-[#F2F4F7] bg-[#F9FAFB] px-3 py-2.5 text-[12.5px] leading-relaxed text-[#344054] whitespace-pre-wrap [scrollbar-width:thin]">
                “{activePopover.quote}”
              </div>
            ) : (
              <p className="m-0 mt-2.5 rounded-xl border border-[#F2F4F7] bg-[#F9FAFB] px-3 py-2.5 text-[12px] text-[#667085]">
                No matching clause found in the uploaded documents for this reference.
              </p>
            )}

            {activePopover.citation && activePopover.sessionId && onOpenCitation && (
              <div className="mt-2.5 flex justify-end">
                <button
                  type="button"
                  onClick={() => {
                    const c = activePopover.citation!;
                    const sid = activePopover.sessionId!;
                    setActivePopover(null);
                    onOpenCitation(sid, c);
                  }}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-lg border-none bg-[#EEF2FF] px-2.5 py-1 text-[11.5px] font-semibold text-[#4F5BD9] transition-colors hover:bg-[#E0E7FF]"
                >
                  <span>Open in document</span>
                  <ExternalLink className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Copy toast */}
        {showCopyToast && (
          <div className="fixed bottom-6 right-6 z-50 flex select-none items-center gap-2 rounded-full bg-[#111827] px-4 py-2.5 text-[13px] font-medium text-white">
            <Check className="h-4 w-4 shrink-0 text-[#3D9B8F]" />
            Copied to clipboard
          </div>
        )}
      </div>
    </>
  );
}

/** Shown when the agent could not find a file the user named: opens the Google Drive picker with that search. */
function DrivePickCard({ query, busy, onPick }: { query: string; busy: boolean; onPick: (query: string) => void }) {
  return (
    <div className="no-print mt-3 flex flex-wrap items-center gap-3 rounded-xl border border-[#E4E7EC] bg-[#F8FAFC] px-3.5 py-3">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] border border-[#EAECF0] bg-white">
        <GoogleDriveIcon size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="m-0 text-[12.5px] font-semibold text-[#101828]">Can't see “{query}” yet</p>
        <p className="m-0 mt-0.5 text-[11.5px] text-[#667085]">Pick it once in Google Drive, then send your request again.</p>
      </div>
      <button type="button" disabled={busy} onClick={() => onPick(query)}
        className="analyze-popover-connect-pill disabled:opacity-60">
        Pick from Google Drive
      </button>
    </div>
  );
}

import { useState, useRef, useEffect } from "react";
import { FileText, Save, Upload, Minus, Plus, Loader2, Clock, ArrowLeft, AlertCircle, MessageSquare } from "lucide-react";
import type { Editor } from "@tiptap/react";
import type { RichTextSelectionSnapshot } from "../../../shared/components/RichTextEditor";
import EditorToolbar from "./EditorToolbar";
import EditorCanvas from "./EditorCanvas";
import DraftChatPanel from "./DraftChatPanel";
import { DRAFT_WORKSPACE_STYLES } from "../styles/draftWorkspaceStyles";
import { useStyleSheet } from "../../../shared/styles/ensureStyleSheet";
import { useResizableRail } from "../hooks/useResizableSplit";
import type { DraftChatMessage } from "../hooks/useDraftChat";

export interface DraftSplitWorkspaceProps {
  sessionTitle: string;
  documentTitle: string;
  messages: DraftChatMessage[];
  chatInput: string;
  onChatInputChange: (v: string) => void;
  onChatSubmit: () => void;
  onFileSelect: (file: File) => void;
  onRemoveFile: () => void;
  attachedFileName?: string;
  isStreaming: boolean;
  progressMessage?: string;
  isParsing: boolean;
  isDragging: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  editorContent: string;
  isFullySigned: boolean;
  isSaving: boolean;
  savingMsg: string;
  showFloatingMenu: boolean;
  floatingMenuPos: { x: number; y: number };
  selectedTextRange: { start: number; end: number } | null;
  activeDropdown: string | null;
  askAiQuery: string;
  tiptapEditorRef: React.MutableRefObject<Editor | null>;
  onEditorChange: (html: string) => void;
  onEditorReady: (editor: Editor) => void;
  onSelectionChange: (sel: RichTextSelectionSnapshot | null) => void;
  onApplyRewrite: (type: string, param?: string) => void;
  onSetActiveDropdown: (d: string | null) => void;
  onSetAskAiQuery: (q: string) => void;
  onSetShowFloatingMenu: (show: boolean) => void;
  onSetSelectedTextRange: (r: { start: number; end: number } | null) => void;
  onSealDocument: () => void;
  onSetEditorContent: (content: string) => void;
  onInsertHtml: (html: string) => void;
  onToolbarFormat: (action: string) => void;
  onPushUndoSnapshot: (snapshot: string) => void;
  onSave: () => void;
  onExport: () => void;
  onAskSubmit?: (messageId: string, answers: Record<string, string>) => void;
  onBack?: () => void;
  onOpenHistory?: () => void;
  /** When true, renders the "Draft unavailable" message instead of the editor. */
  draftUnavailable?: boolean;
}

export default function DraftSplitWorkspace(props: DraftSplitWorkspaceProps) {
  useStyleSheet("draft-workspace-styles", DRAFT_WORKSPACE_STYLES);
  const [zoom, setZoom] = useState(100);
  const [mobileTab, setMobileTab] = useState<"editor" | "chat">("editor");
  const [editorInstance, setEditorInstance] = useState<Editor | null>(null);
  const { railWidth, containerRef, onDragStart } = useResizableRail(480);
  const draftUnavailable = props.draftUnavailable ?? false;
  const editorScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!props.isStreaming) return;
    const el = editorScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 300) {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }
  }, [props.editorContent, props.isStreaming]);

  const handleEditorReady = (editor: Editor) => {
    setEditorInstance(editor);
    props.onEditorReady(editor);
  };

  return (
    <>
      <div className="dpa-results-bg draft-workspace flex h-full min-h-0 flex-1 flex-col overflow-hidden p-3">
        <div className="draft-card mb-3 shrink-0">
        <header className="draft-workspace-header flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {props.onBack && (
              <button
                type="button"
                onClick={props.onBack}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#98A2B3] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9]"
                aria-label="Back to drafting"
                title="Back to drafting"
              >
                <ArrowLeft className="h-4 w-4" />
              </button>
            )}
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#EEF2FF] text-[#4F5BD9]">
              <FileText className="h-4 w-4" strokeWidth={1.75} />
            </div>
            <div className="min-w-0">
              <p className="m-0 text-[10px] font-medium uppercase tracking-[0.14em] text-[#98A2B3]">
                Legal Space · Draft
              </p>
              <div className="mt-0.5 flex min-w-0 items-center gap-2">
                <p className="m-0 truncate text-[16px] font-semibold tracking-[-0.02em] text-[#1a1a1a]">
                  {props.documentTitle}
                </p>
                <span className="score-badge shrink-0 bg-[#EEF2FF] text-[10px] font-medium text-[#4F5BD9]">
                  v1.0
                </span>
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {props.isSaving && (
              <span className="mr-1 inline-flex items-center gap-1 text-[11px] text-[#98A2B3]">
                <Loader2 className="h-3 w-3 animate-spin" />
                Saving
              </span>
            )}
            {!props.isSaving && props.savingMsg && (
              <span className="score-badge bg-badge-green text-[11px] font-medium text-badge-green-text">
                {props.savingMsg}
              </span>
            )}
            {props.onOpenHistory && (
              <button
                type="button"
                onClick={props.onOpenHistory}
                className="draft-history-btn"
                aria-label="View draft history"
              >
                <Clock className="h-[15px] w-[15px]" strokeWidth={1.75} />
                <span>History</span>
              </button>
            )}
            <button
              type="button"
              onClick={props.onSave}
              disabled={props.isSaving || props.isFullySigned}
              className="draft-icon-ghost disabled:cursor-not-allowed disabled:opacity-40"
              aria-label="Save draft"
              title="Save draft"
            >
              <Save className="h-4 w-4" />
            </button>
            <button type="button" onClick={props.onExport} className="draft-export-btn primary-gradient">
              <Upload className="h-3.5 w-3.5" />
              Export
            </button>
          </div>
        </header>

        <div className="relative z-30 overflow-visible px-2">
          <div className="overflow-x-auto">
            <EditorToolbar
              editor={editorInstance ?? props.tiptapEditorRef.current}
              editorContent={props.editorContent}
              onSetEditorContent={props.onSetEditorContent}
              onInsertHtml={props.onInsertHtml}
              onToolbarFormat={props.onToolbarFormat}
              onPushUndoSnapshot={props.onPushUndoSnapshot}
            />
          </div>
        </div>
        </div>

        {/* Mobile Segmented View Switcher */}
        <div className="lg:hidden flex items-center bg-white border border-[#E4E4E7] p-1 rounded-xl mb-2.5 shrink-0 shadow-2xs">
          <button
            type="button"
            onClick={() => setMobileTab("editor")}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-lg text-[12px] font-semibold transition-all ${
              mobileTab === "editor"
                ? "bg-[#EEF2FF] text-[#4F5BD9]"
                : "text-[#667085] hover:text-[#1a1a1a]"
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Document</span>
          </button>
          <button
            type="button"
            onClick={() => setMobileTab("chat")}
            className={`flex-1 flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-lg text-[12px] font-semibold transition-all ${
              mobileTab === "chat"
                ? "bg-[#EEF2FF] text-[#4F5BD9]"
                : "text-[#667085] hover:text-[#1a1a1a]"
            }`}
          >
            <MessageSquare className="w-3.5 h-3.5" />
            <span>Chat Assistant</span>
            {props.isStreaming && (
              <span className="w-2 h-2 rounded-full bg-[#4F5BD9] animate-pulse ml-0.5" />
            )}
          </button>
        </div>

        <div ref={containerRef} className="flex min-h-0 flex-1 overflow-hidden">
          <div className={`draft-editor-canvas relative min-h-0 min-w-0 flex-1 overflow-hidden ${mobileTab === "editor" ? "flex flex-col" : "hidden lg:flex lg:flex-col"}`}>
            {draftUnavailable ? (
              <div className="flex h-full items-center justify-center px-8 py-12">
                <div className="flex max-w-sm flex-col items-center gap-4 text-center">
                  <div className="flex h-12 w-12 items-center justify-center rounded-full bg-[#FEF3F2] text-[#F04438]">
                    <AlertCircle className="h-5 w-5" strokeWidth={1.75} />
                  </div>
                  <div>
                    <p className="m-0 text-[15px] font-semibold text-[#1a1a1a]">
                      Draft unavailable
                    </p>
                    <p className="m-0 mt-1.5 text-[13px] leading-relaxed text-[#667085]">
                      This draft could not be displayed because the drafting process was not completed successfully. Please create a new draft to continue.
                    </p>
                  </div>
                  {props.onBack && (
                    <button
                      type="button"
                      onClick={props.onBack}
                      className="mt-1 rounded-lg border border-[#D0D5DD] bg-white px-4 py-2 text-[13px] font-medium text-[#344054] transition-colors hover:bg-[#F9FAFB]"
                    >
                      Start a new draft
                    </button>
                  )}
                </div>
              </div>
            ) : (
            <div ref={editorScrollRef} className="scrollbar-hide h-full overflow-y-auto px-8 py-6 sm:px-12">
              <div className="draft-editor-paper mx-auto" style={{ zoom: zoom / 100 }}>
                {props.isStreaming && (
                  <div className="draft-streaming-badge mb-4">
                    <span className="draft-streaming-dot" />
                    Writing draft live…
                  </div>
                )}
                <EditorCanvas
                  embedded
                  editorContent={props.editorContent}
                  isFullySigned={props.isFullySigned || props.isStreaming}
                  showFloatingMenu={props.showFloatingMenu}
                  floatingMenuPos={props.floatingMenuPos}
                  selectedTextRange={props.selectedTextRange}
                  activeDropdown={props.activeDropdown}
                  askAiQuery={props.askAiQuery}
                  tiptapEditorRef={props.tiptapEditorRef}
                  onEditorChange={props.onEditorChange}
                  onEditorReady={handleEditorReady}
                  onSelectionChange={props.onSelectionChange}
                  onApplyRewrite={props.onApplyRewrite}
                  onSetActiveDropdown={props.onSetActiveDropdown}
                  onSetAskAiQuery={props.onSetAskAiQuery}
                  onSetShowFloatingMenu={props.onSetShowFloatingMenu}
                  onSetSelectedTextRange={props.onSetSelectedTextRange}
                  onSealDocument={props.onSealDocument}
                  onSetEditorContent={props.onSetEditorContent}
                />
              </div>
            </div>
            )}

            {!draftUnavailable && (
            <div className="draft-zoom-pill absolute bottom-5 left-5 flex items-center gap-0.5 px-1.5 py-1">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(75, z - 10))}
                className="flex h-6 w-6 items-center justify-center rounded-full text-[#667085] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9]"
                aria-label="Zoom out"
              >
                <Minus className="h-3 w-3" />
              </button>
              <span className="w-10 text-center text-[11px] font-medium tabular-nums text-[#667085]">
                {zoom}%
              </span>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(150, z + 10))}
                className="flex h-6 w-6 items-center justify-center rounded-full text-[#667085] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9]"
                aria-label="Zoom in"
              >
                <Plus className="h-3 w-3" />
              </button>
            </div>
            )}
          </div>

          <div
            className="draft-resize-handle h-full hidden lg:block"
            onMouseDown={onDragStart}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize follow-ups panel"
          />

          <div
            className={`draft-followup-rail min-h-0 h-full overflow-hidden ${mobileTab === "chat" ? "flex-1 w-full" : "hidden lg:block"}`}
            style={{ width: undefined }}
          >
            <div className="h-full w-full lg:w-[var(--rail-w)]" style={{ ["--rail-w" as any]: `${railWidth}px` }}>
            <DraftChatPanel
              title={props.sessionTitle}
              messages={props.messages}
              inputValue={props.chatInput}
              onInputChange={props.onChatInputChange}
              onSubmit={props.onChatSubmit}
              onFileSelect={props.onFileSelect}
              onRemoveFile={props.onRemoveFile}
              attachedFileName={props.attachedFileName}
              isLoading={props.isStreaming}
              progressMessage={props.progressMessage}
              isParsing={props.isParsing}
              isDragging={props.isDragging}
              onDragOver={props.onDragOver}
              onDragLeave={props.onDragLeave}
              onDrop={props.onDrop}
              composerPlaceholder="Ask a follow-up…"
              onAskSubmit={props.onAskSubmit}
            />
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

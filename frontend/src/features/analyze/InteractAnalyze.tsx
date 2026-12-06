import { useState, useRef, useEffect } from "react";
import { useAppContext } from "../../contexts/AppContext";
import AiProgressOverlay from "../../shared/components/AiProgressOverlay";
import SideDrawer from "./components/SideDrawer";
import ReportView from "./components/ReportView";
import { AnalysisComposer } from "./components/AnalysisComposer";
import { VaultPickerSheet } from "./components/VaultPickerSheet";
import { SkillPickerSheet } from "./components/SkillPickerSheet";
import { AnalysisStarters } from "./components/AnalysisStarters";
import { AnalysisHistoryPanel } from "./components/AnalysisHistoryPanel";
import { IntakeCard } from "./components/IntakeCard";
import { PlaybookCheckModal } from "./components/PlaybookCheckModal";
import { SourcePane } from "./components/SourcePane";
import { useAnalyzeData } from "./hooks/useAnalyzeData";
import { useAnalysis } from "./hooks/useAnalysis";
import { useUpload } from "./hooks/useUpload";
import { useAnalysisHistory } from "./hooks/useAnalysisHistory";
import { getSelectedDocuments } from "./documentSelection";
import { ACCEPTED_UPLOAD_ACCEPT_STRING } from "./constants";
import type { AnswerStyle, AnalysisDepth, EvidenceCitation, MessageAttachment, SidePanelType } from "./types";
import { createAnalyzeFolder } from "./api/analyzeApi";
import { toPromptLibraryId } from "./api/analysisJobs";
import { PREMIUM_CHAT_LANDING_STYLES } from "../../shared/styles/premiumChatLandingStyles";
import { useStyleSheet } from "../../shared/styles/ensureStyleSheet";
import { ensureAnalyzeStyles } from "./ensureAnalyzeStyles";
import { useAnalyzeSkills } from "../skills/useApprovedSkillOptions";

export default function InteractAnalyze() {
  useStyleSheet("premium-chat-landing", PREMIUM_CHAT_LANDING_STYLES);
  const { authToken: ctxToken, fetchDocuments } = useAppContext();
  const authToken = ctxToken ?? "";
  const onRefresh = fetchDocuments;

  const {
    folders,
    savedDrafts,
    ephemeralFiles,
    promptLibrary,
    questionsLibrary,
    fetchFoldersAndDocs,
    toggleFolderSelection,
    toggleFolderExpanded,
    toggleFileSelection,
    toggleDraftSelection,
    deselectDocument,
    selectFilesByIds,
    addEphemeralFiles,
    removeEphemeralFile,
  } = useAnalyzeData(authToken);

  const analysis = useAnalysis(authToken);
  const upload = useUpload(authToken, folders, fetchFoldersAndDocs, onRefresh);
  const history = useAnalysisHistory(authToken);

  const [customPromptText, setCustomPromptText] = useState("");
  const [promptLibraryId, setPromptLibraryId] = useState<string | undefined>();
  const [answerStyle, setAnswerStyle] = useState<AnswerStyle>("auto");
  const [analysisDepth, setAnalysisDepth] = useState<AnalysisDepth>("lite");
  const [playbookDocId, setPlaybookDocId] = useState<string | null>(null);
  const [skillId, setSkillId] = useState("");
  const { skills, options: skillOptions, draftCount: draftSkillCount, refresh: refreshSkills } = useAnalyzeSkills();
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const [playbookPromptOpen, setPlaybookPromptOpen] = useState(false);
  const [isUploadingPlaybook, setIsUploadingPlaybook] = useState(false);
  const [playbookUploadError, setPlaybookUploadError] = useState("");
  const [validationMessage, setValidationMessage] = useState("");

  // ── Modal open flags ─────────────────────────────────────────────────────
  const [isSidePanelOpen, setIsSidePanelOpen] = useState(false);
  const [sidePanelType, setSidePanelType] = useState<SidePanelType>("upload");
  const [newFolderName, setNewFolderName] = useState("");
  const [vaultPickerOpen, setVaultPickerOpen] = useState(false);
  const [promptModalOpen, setPromptModalOpen] = useState(false);
  const [questionModalOpen, setQuestionModalOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [sentSelectionKeys, setSentSelectionKeys] = useState<Set<string>>(() => new Set());
  const [followUpPlaybookDocId, setFollowUpPlaybookDocId] = useState<string | null>(null);
  const [source, setSource] = useState<{ sessionId: string; citation: EvidenceCitation } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const playbookFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ensureAnalyzeStyles();
  }, []);

  const selectedDocuments = getSelectedDocuments(folders, savedDrafts, ephemeralFiles);
  const followUpDocuments = selectedDocuments.filter(
    (doc) => !sentSelectionKeys.has(`${doc.type}:${doc.id}`)
  );
  const hasPrompt = customPromptText.trim().length > 0;
  const canAnalyze = hasPrompt;

  const collectDocumentIds = (docs: typeof selectedDocuments): string[] => {
    const ids: string[] = [];
    for (const doc of docs) {
      if (doc.type === "folder") {
        const folder = folders.find((f) => f.id === doc.id);
        for (const f of folder?.files ?? []) ids.push(f.id);
      } else {
        ids.push(doc.id);
      }
    }
    return [...new Set(ids)];
  };

  const handleOpenHistory = () => {
    setHistoryOpen(true);
    history.fetchHistory();
  };

  const handleSelectHistorySession = async (item: Parameters<typeof history.loadSession>[0]) => {
    const restored = await history.loadSession(item);
    if (!restored) return;
    setHistoryOpen(false);
    setSentSelectionKeys(new Set(selectedDocuments.map((d) => `${d.type}:${d.id}`)));
    setFollowUpPlaybookDocId(null);
    analysis.restoreSession(
      restored.messages,
      restored.docName,
      restored.sessionId,
      restored.review
    );
    setSource(null);
  };

  const handleAddNewFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFolderName.trim()) return;
    try {
      const ok = await createAnalyzeFolder(authToken, newFolderName.trim());
      if (ok) {
        await fetchFoldersAndDocs();
        setNewFolderName("");
        setIsSidePanelOpen(false);
      }
    } catch (err) {
      console.error("Failed to create folder", err);
    }
  };

  const activeSkillOption = skillOptions.find((o) => o.value === skillId) ?? null;
  const skillExpectsPlaybook = Boolean(
    activeSkillOption &&
      /playbook|redlin|review|audit|compliance|negotiat|contract/i.test(
        `${activeSkillOption.label} ${activeSkillOption.description}`
      )
  );

  const executeRunAnalysis = (
    overridePlaybookDocId: string | null = playbookDocId,
    extraEphemeralFiles: typeof ephemeralFiles = []
  ) => {
    const nextEphemeral = extraEphemeralFiles.length
      ? [...ephemeralFiles, ...extraEphemeralFiles]
      : ephemeralFiles;
    const nextSentKeys = new Set(selectedDocuments.map((d) => `${d.type}:${d.id}`));
    for (const f of extraEphemeralFiles) nextSentKeys.add(`ephemeral:${f.id}`);
    const attachments: MessageAttachment[] = [
      ...selectedDocuments.map((doc) => ({
        kind: doc.type === "folder" ? ("folder" as const) : ("document" as const),
        label: doc.title,
        ...(doc.id === overridePlaybookDocId ? { isPlaybook: true } : {}),
      })),
      ...extraEphemeralFiles.map((f) => ({
        kind: "document" as const,
        label: f.title,
        ...(f.id === overridePlaybookDocId ? { isPlaybook: true } : {}),
      })),
      ...(activeSkillOption ? [{ kind: "skill" as const, label: activeSkillOption.label }] : []),
    ];
    setValidationMessage("");
    setSentSelectionKeys(nextSentKeys);
    setFollowUpPlaybookDocId(null);
    analysis.handleStartAnalysis(
      folders,
      savedDrafts,
      nextEphemeral,
      customPromptText,
      answerStyle,
      analysisDepth,
      promptLibraryId,
      overridePlaybookDocId,
      skillId || null,
      attachments
    );
  };

  const handleRunAnalysis = () => {
    if (!hasPrompt) {
      setValidationMessage("Tell LORA what you want to know, or pick a suggestion below.");
      return;
    }
    if (skillExpectsPlaybook && selectedDocuments.length > 0 && !playbookDocId) {
      setPlaybookUploadError("");
      setPlaybookPromptOpen(true);
      return;
    }
    executeRunAnalysis(playbookDocId);
  };

  const handlePlaybookFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    e.target.value = "";
    if (!files?.length) return;
    setPlaybookUploadError("");
    setIsUploadingPlaybook(true);
    try {
      const result = await upload.quickUploadFiles(files);
      if (result.fileIds.length > 0) {
        const added = result.fileIds.map((id) => ({ id, title: result.fileTitles[id] || id }));
        const newPlaybookId = result.fileIds[0]!;
        addEphemeralFiles(added);
        setPlaybookDocId(newPlaybookId);
        setPlaybookPromptOpen(false);
        executeRunAnalysis(newPlaybookId, added);
      } else if (result.error) {
        setPlaybookUploadError(result.error);
      }
    } catch (err) {
      setPlaybookUploadError(err instanceof Error ? err.message : "Failed to upload playbook.");
    } finally {
      setIsUploadingPlaybook(false);
    }
  };

  const handleRemoveDocument = (doc: (typeof selectedDocuments)[number]) => {
    if (playbookDocId === doc.id) setPlaybookDocId(null);
    if (followUpPlaybookDocId === doc.id) setFollowUpPlaybookDocId(null);
    if (doc.type === "ephemeral") {
      removeEphemeralFile(doc.id);
    } else {
      deselectDocument(doc.id, doc.type, doc.folderId);
    }
  };

  const handleSendFollowUp = (text: string) => {
    const extraDocIds = collectDocumentIds(followUpDocuments);
    const pbId = followUpPlaybookDocId;
    const attachments: MessageAttachment[] = [
      ...followUpDocuments.map((doc) => ({
        kind: doc.type === "folder" ? ("folder" as const) : ("document" as const),
        label: doc.title,
        ...(doc.id === pbId ? { isPlaybook: true } : {}),
      })),
      ...(activeSkillOption ? [{ kind: "skill" as const, label: activeSkillOption.label }] : []),
    ];
    if (followUpDocuments.length > 0) {
      setSentSelectionKeys((prev) => {
        const next = new Set(prev);
        for (const doc of followUpDocuments) next.add(`${doc.type}:${doc.id}`);
        return next;
      });
      setFollowUpPlaybookDocId(null);
    }
    analysis.handleSendChatMessage(
      text,
      folders,
      savedDrafts,
      answerStyle,
      analysisDepth,
      ephemeralFiles,
      skillId || null,
      extraDocIds,
      pbId,
      attachments
    );
  };

  const attachUploadedFiles = (result: { fileIds: string[]; fileTitles: Record<string, string>; error?: string }) => {
    if (result.fileIds.length > 0) {
      addEphemeralFiles(result.fileIds.map((id) => ({ id, title: result.fileTitles[id] || id })));
    }
    if (result.error) {
      setValidationMessage(result.error);
      if (result.fileIds.length === 0) {
        setSidePanelType("upload");
        setIsSidePanelOpen(true);
      }
    }
  };

  const handleFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) {
      setValidationMessage("");
      const result = await upload.quickUploadFiles(e.target.files);
      attachUploadedFiles(result);
    }
    e.target.value = "";
  };

  const handleApplyStarter = (text: string, libraryId?: string) => {
    setCustomPromptText(text);
    setPromptLibraryId(toPromptLibraryId(libraryId));
    setValidationMessage("");
  };

  const handleComposerDrop = async (e: React.DragEvent) => {
    setValidationMessage("");
    const result = await upload.quickUploadFromDrop(e);
    attachUploadedFiles(result);
  };

  if (analysis.viewMode === "report") {
    const documents = analysis.review?.intake ?? [];
    return (
      <>
        {!!analysis.analysisError && (
          <AiProgressOverlay
            visible
            message={analysis.analysisProgress}
            error={analysis.analysisError}
            label="Analyzing"
            subtitle={analysis.activeReportDocName || "document"}
            onRetry={() => {
              analysis.setAnalysisError("");
              executeRunAnalysis(playbookDocId);
            }}
            onDismiss={() => analysis.setAnalysisError("")}
          />
        )}
        <ReportView
          activeReportDocName={analysis.activeReportDocName}
          chatMessages={analysis.chatMessages}
          showCopyToast={analysis.showCopyToast}
          onBack={() => {
            setSentSelectionKeys(new Set());
            setFollowUpPlaybookDocId(null);
            setSource(null);
            analysis.setViewMode("form");
          }}
          onCopy={analysis.handleCopyReport}
          onDownload={analysis.handleDownloadReport}
          onPrint={analysis.handlePrintReport}
          openQuestions={analysis.openQuestions}
          askResolved={analysis.askResolved}
          askDisabled={analysis.isAnalyzing}
          onAskSubmit={analysis.handleResumeAsk}
          isStreaming={analysis.isAnalyzing}
          progressMessage={analysis.analysisProgress}
          streamingStore={analysis.streamingStore}
          activeTraceSteps={analysis.activeTraceSteps}
          onStop={analysis.isAnalyzing ? () => { void analysis.stopAnalysis(); } : undefined}
          turnStartedAt={analysis.turnStartedAt}
          onSendFollowUp={handleSendFollowUp}
          questionsLibrary={questionsLibrary}
          onOpenHistory={handleOpenHistory}
          followUpDocuments={followUpDocuments}
          onRemoveFollowUpDocument={handleRemoveDocument}
          followUpPlaybookDocId={followUpPlaybookDocId}
          onToggleFollowUpPlaybook={(doc) =>
            setFollowUpPlaybookDocId((prev) => (prev === doc.id ? null : doc.id))
          }
          onAttachFiles={() => fileInputRef.current?.click()}
          onOpenVault={() => setVaultPickerOpen(true)}
          isUploading={upload.isUploading}
          pendingUploads={upload.pendingFiles}
          isDragging={upload.isDraggingFile}
          onDragOver={upload.handleDragOver}
          onDragLeave={upload.handleDragLeave}
          onDrop={handleComposerDrop}
          analysisDepth={analysisDepth}
          onSetAnalysisDepth={setAnalysisDepth}
          skillOptions={skillOptions}
          skillId={skillId}
          draftSkillCount={draftSkillCount}
          onSetSkill={setSkillId}
          onOpenSkills={() => {
            void refreshSkills();
            setSkillPickerOpen(true);
          }}
          validationMessage={validationMessage}
          intake={documents.length > 0 ? <div className="space-y-2">{documents.map(doc => <IntakeCard key={doc.docId} document={doc} />)}</div> : null}
          onOpenCitation={(sessionId, citation) => setSource({ sessionId, citation })}
        />
        {source && <SourcePane authToken={authToken} sessionId={source.sessionId} citation={source.citation} onClose={() => setSource(null)} />}
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_UPLOAD_ACCEPT_STRING}
          multiple
          className="hidden"
          onChange={handleFileInputChange}
        />
        {vaultPickerOpen && (
          <VaultPickerSheet
            folders={folders}
            savedDrafts={savedDrafts}
            onToggleFolderSelection={toggleFolderSelection}
            onToggleFolderExpanded={toggleFolderExpanded}
            onToggleFileSelection={toggleFileSelection}
            onToggleDraftSelection={toggleDraftSelection}
            onClose={() => setVaultPickerOpen(false)}
          />
        )}
        {skillPickerOpen && (
          <SkillPickerSheet
            skills={skills}
            selectedSkillId={skillId}
            onSelectSkill={setSkillId}
            onRefreshSkills={refreshSkills}
            onClose={() => setSkillPickerOpen(false)}
          />
        )}
        {historyOpen && (
          <AnalysisHistoryPanel
            history={history.history}
            loading={history.loading}
            loadingSession={history.loadingSession}
            error={history.error}
            onClose={() => setHistoryOpen(false)}
            onSelectSession={handleSelectHistorySession}
            onDeleteEntry={history.deleteEntry}
          />
        )}
      </>
    );
  }

  return (
    <>
      <div className="dpa-results-bg analyze-landing flex-1 flex flex-col min-h-0 overflow-y-auto relative font-sans">

        {/* History button — top-right of the landing page */}
        <div className="no-print absolute top-3 right-4 sm:top-4 sm:right-5 z-10">
          <button
            type="button"
            onClick={handleOpenHistory}
            className="analyze-history-btn"
            aria-label="Analysis history"
          >
            <svg width="14" height="14" viewBox="0 0 18 18" fill="none" aria-hidden="true">
              <rect x="2.5" y="3" width="13" height="12" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
              <path d="M5.75 6.75H12.25M5.75 9.5H10.25M5.75 12.25H8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            <span>History</span>
          </button>
        </div>

        {(analysis.isAnalyzing || !!analysis.analysisError) && analysis.viewMode === "form" && (
          <AiProgressOverlay
            visible
            message={analysis.analysisProgress}
            error={analysis.analysisError}
            label="Analyzing"
            subtitle={analysis.activeReportDocName || "document"}
            onRetry={
              analysis.analysisError
                ? () => {
                    analysis.setAnalysisError("");
                    executeRunAnalysis(playbookDocId);
                  }
                : undefined
            }
            onDismiss={
              analysis.analysisError ? () => analysis.setAnalysisError("") : undefined
            }
          />
        )}

        <div className="flex-1 flex flex-col items-center justify-center min-h-0 px-4 sm:px-6 py-8 my-auto">
          <p className="pcl-rise-1 mb-3 text-[10px] font-medium uppercase tracking-[0.14em] text-[#98A2B3]">
            Legal Space · Analyze
          </p>
          <h1 className="pcl-rise-1 pcl-heading text-center">
            What would you like to analyze?
          </h1>
          <p className="pcl-rise-1 mt-2 max-w-lg text-center text-[14px] leading-relaxed text-dark-200">
            Attach an agreement, paste a clause, or ask a legal compliance question.
          </p>

          <div className="pcl-rise-2 w-full mt-8 flex flex-col items-center" style={{ maxWidth: 720 }}>
            <AnalysisComposer
              variant="landing"
              value={customPromptText}
              onChange={(v) => {
                setCustomPromptText(v);
                setPromptLibraryId(undefined);
                if (v.trim()) setValidationMessage("");
              }}
              onAnalyze={handleRunAnalysis}
              onAttachFiles={() => fileInputRef.current?.click()}
              onOpenVault={() => setVaultPickerOpen(true)}
              onOpenPrompts={() => setPromptModalOpen(true)}
              onOpenQuestions={() => setQuestionModalOpen(true)}
              documents={selectedDocuments}
              onRemoveDocument={handleRemoveDocument}
              playbookDocId={playbookDocId}
              onTogglePlaybook={(doc) =>
                setPlaybookDocId((prev) => (prev === doc.id ? null : doc.id))
              }
              answerStyle={answerStyle}
              analysisDepth={analysisDepth}
              onSetAnswerStyle={setAnswerStyle}
              skillOptions={skillOptions}
              skillId={skillId}
              draftSkillCount={draftSkillCount}
              onSetSkill={setSkillId}
              onOpenSkills={() => {
                void refreshSkills();
                setSkillPickerOpen(true);
              }}
              onSetAnalysisDepth={setAnalysisDepth}
              canAnalyze={canAnalyze}
              isAnalyzing={analysis.isAnalyzing}
              isUploading={upload.isUploading}
              pendingUploads={upload.pendingFiles}
              uploadProgress={upload.uploadProgress}
              validationMessage={validationMessage}
              isDragging={upload.isDraggingFile}
              onDragOver={upload.handleDragOver}
              onDragLeave={upload.handleDragLeave}
              onDrop={handleComposerDrop}
            />

            <div className="w-full mt-6">
              <AnalysisStarters
                promptLibrary={promptLibrary}
                questionsLibrary={questionsLibrary}
                onApply={handleApplyStarter}
                promptModalOpen={promptModalOpen}
                questionModalOpen={questionModalOpen}
                onPromptModalOpenChange={setPromptModalOpen}
                onQuestionModalOpenChange={setQuestionModalOpen}
              />
            </div>
          </div>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_UPLOAD_ACCEPT_STRING}
          multiple
          className="hidden"
          onChange={handleFileInputChange}
        />
        <input
          ref={playbookFileInputRef}
          type="file"
          accept={ACCEPTED_UPLOAD_ACCEPT_STRING}
          className="hidden"
          onChange={handlePlaybookFileInputChange}
        />

        {playbookPromptOpen && activeSkillOption && (
          <PlaybookCheckModal
            skillName={activeSkillOption.label}
            attachedDocuments={selectedDocuments}
            isUploading={isUploadingPlaybook}
            uploadError={playbookUploadError}
            onUploadPlaybook={() => playbookFileInputRef.current?.click()}
            onSelectFromVault={() => {
              setPlaybookPromptOpen(false);
              setVaultPickerOpen(true);
            }}
            onPickAttachedPlaybook={(docId) => {
              setPlaybookDocId(docId);
              setPlaybookPromptOpen(false);
              executeRunAnalysis(docId);
            }}
            onContinueWithoutPlaybook={() => {
              setPlaybookPromptOpen(false);
              executeRunAnalysis(null);
            }}
            onClose={() => setPlaybookPromptOpen(false)}
          />
        )}

        {vaultPickerOpen && (
          <VaultPickerSheet
            folders={folders}
            savedDrafts={savedDrafts}
            onToggleFolderSelection={toggleFolderSelection}
            onToggleFolderExpanded={toggleFolderExpanded}
            onToggleFileSelection={toggleFileSelection}
            onToggleDraftSelection={toggleDraftSelection}
            onClose={() => setVaultPickerOpen(false)}
          />
        )}

        {skillPickerOpen && (
          <SkillPickerSheet
            skills={skills}
            selectedSkillId={skillId}
            onSelectSkill={setSkillId}
            onRefreshSkills={refreshSkills}
            onClose={() => setSkillPickerOpen(false)}
          />
        )}

        {isSidePanelOpen && (
          <SideDrawer
            sidePanelType={sidePanelType}
            folders={folders}
            newFolderName={newFolderName}
            uploadSelectedFolder={upload.uploadSelectedFolder}
            isDraggingFile={upload.isDraggingFile}
            isUploading={upload.isUploading}
            pendingFiles={upload.pendingFiles}
            batchError={upload.batchError}
            successMessage={upload.successMessage}
            suggestedFolderName={upload.suggestedFolderName}
            uploadProgress={upload.uploadProgress}
            onClose={() => setIsSidePanelOpen(false)}
            onSetNewFolderName={setNewFolderName}
            onSetUploadSelectedFolder={upload.setUploadSelectedFolder}
            onAddNewFolder={handleAddNewFolder}
            onDragOver={upload.handleDragOver}
            onDragLeave={upload.handleDragLeave}
            onDrop={upload.handleDrop}
            onFileBrowseChange={upload.handleFileBrowseChange}
            onFolderBrowseChange={upload.handleFolderBrowseChange}
            onRemoveFile={upload.removeFile}
            onClearFiles={upload.clearFiles}
            onUploadSubmit={(e) =>
              upload.executeUploadSubmission(e, (uploadedFileIds) => {
                setIsSidePanelOpen(false);
                if (uploadedFileIds && uploadedFileIds.length > 0) {
                  selectFilesByIds(uploadedFileIds);
                } else {
                  setVaultPickerOpen(true);
                }
              })
            }
          />
        )}

        {historyOpen && (
          <AnalysisHistoryPanel
            history={history.history}
            loading={history.loading}
            loadingSession={history.loadingSession}
            error={history.error}
            onClose={() => setHistoryOpen(false)}
            onSelectSession={handleSelectHistorySession}
            onDeleteEntry={history.deleteEntry}
          />
        )}
      </div>
    </>
  );
}

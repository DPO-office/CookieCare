import { useEffect, useRef, useState } from "react";
import { CustomFolder, SavedDraft, Message, type MessageAttachment, AnswerStyle, AnalysisDepth, type AnalysisTraceStep, type ReviewContext } from "../types";
import { collectAnalysisDocumentIds } from "../documentSelection";
import type { EphemeralFile } from "./useAnalyzeData";
import { createStreamingStore, type StreamingStore } from "../streamingStore";
import { createSmoothReportStreamer, type SmoothReportStreamer } from "../utils/smoothReportStreamer";
import {
  ANALYSIS_MAX_DOCS,
  cancelAnalysisJob,
  enqueueAnalysisJob,
  waitForAnalysisJob,
  type AnalysisJobOutcome,
  type AnalysisOpenQuestion,
} from "../api/analysisJobs";

type RunContext = {
  documentIds: string[];
  instruction: string;
  promptLibraryId?: string;
  firstDocName: string;
  documentRoles?: Record<string, "target" | "reference">;
  /** A skill picked for this conversation; follow-ups keep using it. */
  skillId?: string;
};

function buildInstruction(
  prompt: string,
  answerStyle: AnswerStyle
): string {
  // "auto" adds nothing: the format is then chosen from the content. A picked format is the user's explicit choice.
  const extras: string[] = [];
  if (answerStyle === "tabular") {
    extras.push("Present findings as a table.");
  } else if (answerStyle === "narrative") {
    extras.push("Present the response in narrative form without tables.");
  }
  return [prompt.trim(), ...extras].join("\n\n");
}

/** The API knows only the explicit choices. */
const wireAnswerStyle = (style: AnswerStyle) => (style === "auto" ? undefined : style);

export function useAnalysis(authToken: string) {
  const [viewMode, setViewMode] = useState<"form" | "report">("form");
  const [activeReportDocName, setActiveReportDocName] = useState("");
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analysisProgress, setAnalysisProgress] = useState("");
  const [analysisError, setAnalysisError] = useState("");
  const [chatMessages, setChatMessages] = useState<Message[]>([]);
  const [showCopyToast, setShowCopyToast] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [review, setReview] = useState<ReviewContext | null>(null);
  const [openQuestions, setOpenQuestions] = useState<AnalysisOpenQuestion[]>([]);
  const [askResolved, setAskResolved] = useState(false);
  const [activeTraceSteps, setActiveTraceSteps] = useState<AnalysisTraceStep[]>([]);
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);

  const runContextRef = useRef<RunContext | null>(null);
  /** The job now running, so Stop can cancel it. */
  const currentJobIdRef = useRef<string | null>(null);
  const streamBufferRef = useRef("");
  const streamingStoreRef = useRef<StreamingStore>(createStreamingStore());
  const streamerRef = useRef<SmoothReportStreamer | null>(null);
  const turnGenRef = useRef(0);
  const progressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingProgressRef = useRef("");
  const activeTraceStepsRef = useRef<AnalysisTraceStep[]>([]);
  const turnStartedAtRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      turnGenRef.current++;
      streamerRef.current?.abort();
      streamerRef.current = null;
    };
  }, []);

  const startNewStreamer = () => {
    streamerRef.current?.abort();
    streamerRef.current = createSmoothReportStreamer({
      onUpdate: (text) => streamingStoreRef.current.setText(text),
    });
  };

  const upsertTraceStep = (step: AnalysisTraceStep) => {
    const prev = activeTraceStepsRef.current;
    const idx = prev.findIndex((s) => s.id === step.id);
    const next = idx < 0 ? [...prev, step] : prev.map((s, i) => (i === idx ? { ...s, ...step } : s));
    activeTraceStepsRef.current = next;
    setActiveTraceSteps(next);
  };

  const resetTraceSteps = (startTimer: boolean) => {
    activeTraceStepsRef.current = [];
    setActiveTraceSteps([]);
    const now = startTimer ? Date.now() : null;
    turnStartedAtRef.current = now;
    setTurnStartedAt(now);
  };

  const finalizedLiveSteps = (): AnalysisTraceStep[] =>
    activeTraceStepsRef.current.map((s) => (s.status === "running" ? { ...s, status: "done" } : s));

  const cancelProgressFlush = () => {
    if (progressTimerRef.current != null) {
      clearTimeout(progressTimerRef.current);
      progressTimerRef.current = null;
    }
  };

  const flushProgressToUi = () => {
    progressTimerRef.current = null;
    setAnalysisProgress(pendingProgressRef.current);
  };

  const scheduleProgressUpdate = (message: string) => {
    pendingProgressRef.current = message;
    if (progressTimerRef.current != null) return;
    progressTimerRef.current = setTimeout(flushProgressToUi, 350);
  };

  const appendStreamToken = (delta: string) => {
    if (!delta) return;
    streamBufferRef.current += delta;
    streamerRef.current?.pushDelta(delta);
  };

  const resetLiveStream = () => {
    streamerRef.current?.abort();
    streamerRef.current = null;
    streamBufferRef.current = "";
    streamingStoreRef.current.setText("");
  };

  const handleProgress = (message: string) => {
    // Clear leftover only before the first report token. Never wipe a live memo
    // when audit/verify progress fires after render streaming has started.
    if (message === "Writing the report…" && !streamBufferRef.current) {
      streamBufferRef.current = "";
      streamingStoreRef.current.setText("");
      startNewStreamer();
    }
    scheduleProgressUpdate(message);
  };

  const beginStreamingReply = (
    userText: string,
    replaceThread: boolean,
    attachments?: MessageAttachment[]
  ): number => {
    const turnGen = ++turnGenRef.current;
    streamBufferRef.current = "";
    streamingStoreRef.current.setText("");
    startNewStreamer();
    setViewMode("report");
    setChatMessages((prev) => {
      const base = replaceThread ? [] : prev.filter((m) => !m.loading && !m.streaming);
      const hasUser = Boolean(userText) && base.some((m) => m.sender === "user" && m.text === userText);
      const userMsg: Message = {
        sender: "user",
        text: userText,
        ...(attachments?.length ? { attachments } : {}),
      };
      return [
        ...base,
        ...(hasUser || !userText ? [] : [userMsg]),
        { sender: "gemini" as const, text: "", streaming: true },
      ];
    });
    return turnGen;
  };

  const applyOutcome = async (
    outcome: AnalysisJobOutcome,
    userText: string,
    turnGen: number
  ): Promise<boolean> => {
    const elapsedMs = turnStartedAtRef.current ? Math.max(0, Date.now() - turnStartedAtRef.current) : undefined;

    if (outcome.kind === "failed") {
      streamerRef.current?.abort();
      streamerRef.current = null;
      if (turnGenRef.current !== turnGen) return false;
      const liveSteps = finalizedLiveSteps();
      resetTraceSteps(false);
      setAnalysisError(outcome.error);
      setChatMessages((prev) =>
        prev.map((m) =>
          m.streaming
            ? {
                ...m,
                streaming: false,
                text: m.text || streamBufferRef.current || "Analysis failed. Please try again.",
                ...(liveSteps.length ? { traceSteps: liveSteps } : {}),
                ...(elapsedMs != null ? { durationMs: elapsedMs } : {}),
              }
            : m
        )
      );
      return false;
    }

    if (outcome.kind === "needs_input") {
      streamerRef.current?.abort();
      streamerRef.current = null;
      if (turnGenRef.current !== turnGen) return false;
      resetTraceSteps(false);
      setSessionId(outcome.sessionId || null);
      setOpenQuestions(outcome.openQuestions);
      setAskResolved(false);
      setChatMessages((prev) => {
        const withoutStream = prev.filter((m) => !m.streaming || m.text.trim());
        const cleaned = withoutStream.map((m) => ({ ...m, streaming: false }));
        const hasUser = cleaned.some((m) => m.sender === "user" && m.text === userText);
        return hasUser ? cleaned : [...cleaned, { sender: "user", text: userText }];
      });
      setViewMode("report");
      return true;
    }

    const finalText =
      outcome.kind === "out_of_scope"
        ? outcome.declineMessage
        : outcome.kind === "success" && outcome.report.trim()
          ? outcome.report
          : streamBufferRef.current || "Analysis completed with no report generated.";

    await streamerRef.current?.finish(finalText);
    if (turnGenRef.current !== turnGen) return false;
    streamerRef.current = null;

    const serverSteps = outcome.result?.traceSteps;
    const finalTraceSteps =
      Array.isArray(serverSteps) && serverSteps.length > 0 ? serverSteps : finalizedLiveSteps();
    const finalDurationMs = outcome.result?.durationMs ?? elapsedMs;
    const finalTraceSummary = outcome.result?.traceSummary;
    const reviewResult = outcome.result;
    if (reviewResult?.title?.trim()) {
      setActiveReportDocName(reviewResult.title.trim());
    }
    if (reviewResult?.intake && reviewResult.settings) {
      setReview({ intake: reviewResult.intake, settings: reviewResult.settings });
    }
    resetTraceSteps(false);
    cancelProgressFlush();

    setSessionId(
      outcome.kind === "out_of_scope" || outcome.kind === "success"
        ? outcome.sessionId || null
        : null
    );
    setOpenQuestions([]);
    setAskResolved(false);
    const assistantMsg: Message = {
      sender: "gemini",
      text: finalText,
      streaming: false,
      ...(finalTraceSteps.length ? { traceSteps: finalTraceSteps } : {}),
      ...(finalDurationMs != null ? { durationMs: finalDurationMs } : {}),
      ...(finalTraceSummary ? { traceSummary: finalTraceSummary } : {}),
      ...(outcome.kind === "success" && outcome.result?.redlines?.length
        ? { redlines: outcome.result.redlines, ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}) } : {}),
      ...(outcome.kind === "success" && outcome.result?.auditTrail ? { auditTrail: outcome.result.auditTrail } : {}),
      ...(outcome.kind === "success" && outcome.result?.drivePick?.query ? { drivePick: outcome.result.drivePick } : {}),
      ...(outcome.kind === "success" && outcome.result?.pendingActions?.length
        ? { pendingActions: outcome.result.pendingActions, ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}) } : {}),
      ...(outcome.result?.coverage ? { coverage: outcome.result.coverage } : {}),
      ...(outcome.result?.citations?.length ? { citations: outcome.result.citations, sessionId: outcome.result.sessionId } : {}),
    };
    setChatMessages((prev) => {
      const withoutLoading = prev.filter((m) => !m.loading);
      const next: Message[] = withoutLoading.some(
        (m) => m.sender === "user" && m.text === userText
      )
        ? withoutLoading
        : [...withoutLoading, { sender: "user" as const, text: userText }];
      const streamIdx = [...next].reverse().findIndex((m) => m.sender === "gemini" && m.streaming);
      const realIdx = streamIdx === -1 ? -1 : next.length - 1 - streamIdx;
      if (realIdx >= 0) {
        const updated = [...next];
        updated[realIdx] = assistantMsg;
        return updated;
      }
      return [...next, assistantMsg];
    });
    streamBufferRef.current = "";
    streamingStoreRef.current.setText("");
    setViewMode("report");
    return true;
  };

  const handleStartAnalysis = async (
    folders: CustomFolder[],
    savedDrafts: SavedDraft[],
    ephemeralFiles: EphemeralFile[],
    customPromptText: string,
    answerStyle: AnswerStyle,
    analysisDepth: AnalysisDepth,
    promptLibraryId?: string,
    playbookDocId?: string | null,
    skillId?: string | null,
    attachments?: MessageAttachment[]
  ) => {
    const { documentIds, firstTitle } = collectAnalysisDocumentIds(folders, savedDrafts, ephemeralFiles);

    if (documentIds.length > ANALYSIS_MAX_DOCS) {
      alert(
        `Please select at most ${ANALYSIS_MAX_DOCS} documents. The analysis engine cannot process more than that in one run.`
      );
      return;
    }

    const documentRoles: Record<string, "target" | "reference"> | undefined =
      playbookDocId && documentIds.includes(playbookDocId)
        ? Object.fromEntries(
            documentIds.map((id) => [
              id,
              id === playbookDocId ? ("reference" as const) : ("target" as const),
            ])
          )
        : undefined;

    const instruction = buildInstruction(customPromptText, answerStyle);
    const reportLabel = firstTitle || "Legal analysis";
    runContextRef.current = {
      documentIds,
      instruction,
      promptLibraryId,
      firstDocName: reportLabel,
      documentRoles,
      ...(skillId ? { skillId } : {}),
    };

    setActiveReportDocName(reportLabel);
    setOpenQuestions([]);
    setAskResolved(false);
    setSessionId(null);
    setReview(null);
    streamBufferRef.current = "";
    streamingStoreRef.current.setText("");
    resetTraceSteps(true);
    cancelProgressFlush();
    setIsAnalyzing(true);
    setAnalysisError("");
    setAnalysisProgress("Thinking…");
    const turnGen = beginStreamingReply(customPromptText.trim(), true, attachments);

    try {
      const jobId = await enqueueAnalysisJob(authToken, "/api/analysis/run", {
        instruction,
        ...(documentIds.length ? { documentIds } : {}),
        documentRoles,
        promptLibraryId: promptLibraryId || undefined,
        answerStyle: wireAnswerStyle(answerStyle),
        thinkingMode: analysisDepth,
        ...(playbookDocId ? { settings: { playbookDocId } } : {}),
        ...(skillId ? { skillId } : {}),
      });
      currentJobIdRef.current = jobId;

      const outcome = await waitForAnalysisJob({
        authToken,
        jobId,
        onProgress: handleProgress,
        onToken: appendStreamToken,
        onTraceStep: upsertTraceStep,
      });
      await applyOutcome(outcome, customPromptText.trim(), turnGen);
    } catch (err: any) {
      console.error("Analysis failed", err);
      streamerRef.current?.abort();
      streamerRef.current = null;
      if (turnGenRef.current === turnGen) {
        const liveSteps = finalizedLiveSteps();
        resetTraceSteps(false);
        setAnalysisError(err.message || "Failed to perform analysis. Please check your connection.");
        setChatMessages((prev) =>
          prev.map((m) =>
            m.streaming
              ? {
                  ...m,
                  streaming: false,
                  text: m.text || streamBufferRef.current || err.message || "Analysis failed.",
                  ...(liveSteps.length ? { traceSteps: liveSteps } : {}),
                }
              : m
          )
        );
      }
    } finally {
      if (turnGenRef.current === turnGen) {
        cancelProgressFlush();
        flushProgressToUi();
        setIsAnalyzing(false);
        setAnalysisProgress("");
      }
    }
  };

  const handleResumeAsk = async (answers: Record<string, string>) => {
    if (!sessionId) {
      setAnalysisError("Cannot resume: missing analysis session.");
      return;
    }

    const userSummary = Object.values(answers)
      .map((v) => v.trim())
      .filter(Boolean)
      .join("; ");

    setAskResolved(true);
    setIsAnalyzing(true);
    setAnalysisProgress("Continuing…");
    setAnalysisError("");
    resetTraceSteps(true);
    const turnGen = beginStreamingReply(userSummary || "Answers submitted", false);

    try {
      const jobId = await enqueueAnalysisJob(authToken, "/api/analysis/resume-ask", {
        sessionId,
        answers,
      });

      const outcome = await waitForAnalysisJob({
        authToken,
        jobId,
        onProgress: handleProgress,
        onToken: appendStreamToken,
        onTraceStep: upsertTraceStep,
      });
      await applyOutcome(outcome, userSummary || "Answers submitted", turnGen);
    } catch (err: any) {
      console.error("Resume analysis failed", err);
      streamerRef.current?.abort();
      streamerRef.current = null;
      if (turnGenRef.current === turnGen) {
        resetTraceSteps(false);
        setAskResolved(false);
        setAnalysisError(err.message || "Failed to resume analysis.");
        setChatMessages((prev) =>
          prev.map((m) =>
            m.streaming
              ? { ...m, streaming: false, text: m.text || streamBufferRef.current || err.message }
              : m
          )
        );
      }
    } finally {
      if (turnGenRef.current === turnGen) {
        cancelProgressFlush();
        flushProgressToUi();
        setIsAnalyzing(false);
        setAnalysisProgress("");
      }
    }
  };

  const handleSendChatMessage = async (
    userText: string,
    folders: CustomFolder[],
    savedDrafts: SavedDraft[],
    answerStyle: AnswerStyle,
    analysisDepth: AnalysisDepth = "lite",
    ephemeralFiles: EphemeralFile[] = [],
    skillId?: string | null,
    extraDocumentIds: string[] = [],
    extraPlaybookDocId: string | null = null,
    attachments?: MessageAttachment[]
  ) => {
    const trimmed = userText.trim();
    if (!trimmed) return;

    const ctx = runContextRef.current;
    const effectiveSkillId = skillId !== undefined ? skillId : (ctx?.skillId ?? null);
    const baseIds =
      ctx?.documentIds.length
        ? ctx.documentIds
        : collectAnalysisDocumentIds(folders, savedDrafts, ephemeralFiles).documentIds;
    const documentIds = [...new Set([...baseIds, ...extraDocumentIds])];

    let documentRoles: Record<string, "target" | "reference"> | undefined = ctx?.documentRoles
      ? { ...ctx.documentRoles }
      : undefined;
    if (extraPlaybookDocId && documentIds.includes(extraPlaybookDocId)) {
      documentRoles = { ...(documentRoles ?? {}) };
      for (const id of documentIds) {
        if (!documentRoles[id]) documentRoles[id] = "target";
      }
      documentRoles[extraPlaybookDocId] = "reference";
    } else if (documentRoles && extraDocumentIds.length) {
      for (const id of extraDocumentIds) {
        if (!documentRoles[id]) documentRoles[id] = "target";
      }
    }

    if (ctx) {
      ctx.documentIds = documentIds;
      ctx.documentRoles = documentRoles;
      if (skillId !== undefined) ctx.skillId = skillId;
    } else {
      runContextRef.current = {
        instruction: trimmed,
        firstDocName: activeReportDocName || "Document",
        documentIds,
        documentRoles,
        skillId: effectiveSkillId,
      };
    }

    const followUpInstruction = buildInstruction(trimmed, answerStyle);

    setIsAnalyzing(true);
    setAnalysisError("");
    setAnalysisProgress("Thinking…");
    resetTraceSteps(true);
    const turnGen = beginStreamingReply(trimmed, false, attachments);

    try {
      const jobId = await enqueueAnalysisJob(authToken, "/api/analysis/run", {
        instruction: followUpInstruction,
        documentIds: documentIds.length ? documentIds : undefined,
        documentRoles,
        promptLibraryId: ctx?.promptLibraryId,
        sessionId: sessionId || undefined,
        answerStyle: wireAnswerStyle(answerStyle),
        thinkingMode: analysisDepth,
        ...(extraPlaybookDocId ? { settings: { playbookDocId: extraPlaybookDocId } } : {}),
        ...(effectiveSkillId ? { skillId: effectiveSkillId } : {}),
      });
      currentJobIdRef.current = jobId;

      const outcome = await waitForAnalysisJob({
        authToken,
        jobId,
        onProgress: handleProgress,
        onToken: appendStreamToken,
        onTraceStep: upsertTraceStep,
      });
      await applyOutcome(outcome, trimmed, turnGen);
    } catch (err: any) {
      console.error("Chat failed", err);
      streamerRef.current?.abort();
      streamerRef.current = null;
      if (turnGenRef.current === turnGen) {
        const liveSteps = finalizedLiveSteps();
        resetTraceSteps(false);
        setChatMessages((prev) =>
          prev.map((m) =>
            m.streaming
              ? {
                  ...m,
                  streaming: false,
                  text:
                    m.text ||
                    streamBufferRef.current ||
                    "I encountered an error while processing your request. Please try again.",
                  ...(liveSteps.length ? { traceSteps: liveSteps } : {}),
                }
              : m
          )
        );
      }
    } finally {
      if (turnGenRef.current === turnGen) {
        cancelProgressFlush();
        flushProgressToUi();
        setIsAnalyzing(false);
        setAnalysisProgress("");
      }
    }
  };

  const restoreSession = (
    messages: Message[],
    docName: string,
    restoredSessionId?: string | null,
    restoredReview?: ReviewContext
  ) => {
    if (messages.length === 0) return;

    turnGenRef.current++;
    cancelProgressFlush();
    resetTraceSteps(false);
    resetLiveStream();
    setIsAnalyzing(false);
    setAnalysisProgress("");
    setAnalysisError("");
    setOpenQuestions([]);
    setAskResolved(false);
    setSessionId(restoredSessionId || null);
    setReview(restoredReview ?? null);
    runContextRef.current = null;
    setActiveReportDocName(docName);
    setChatMessages(messages);
    setViewMode("report");
  };

  const handleCopyReport = () => {
    const latest = chatMessages.filter((m) => m.sender === "gemini").slice(-1)[0];
    navigator.clipboard.writeText(latest?.text || "");
    setShowCopyToast(true);
    setTimeout(() => setShowCopyToast(false), 2000);
  };

  const handleDownloadReport = () => {
    const reportText = chatMessages.map((m) => `[${m.sender.toUpperCase()}]\n${m.text}`).join("\n\n");
    const blob = new Blob([reportText], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "Legal_Assessment_Memorandum.txt";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handlePrintReport = () => window.print();

  const cancelAnalysis = () => {
    // Leaving the run also stops it on the server, so a job nobody is waiting for does not keep spending.
    if (isAnalyzing && currentJobIdRef.current) void cancelAnalysisJob(authToken, currentJobIdRef.current).catch(() => {});
    turnGenRef.current++;
    cancelProgressFlush();
    resetTraceSteps(false);
    resetLiveStream();
    setIsAnalyzing(false);
    setAnalysisProgress("");
    setAnalysisError("");
    setChatMessages([]);
    setViewMode("form");
  };

  /** Stop the running analysis: the server ends the work and answers with what was done so far. */
  const stopAnalysis = async () => {
    const id = currentJobIdRef.current;
    if (!id) return;
    setAnalysisProgress("Stopping…");
    try { await cancelAnalysisJob(authToken, id); } catch { /* the job may already have finished */ }
  };

  return {
    stopAnalysis,
    viewMode,
    setViewMode,
    activeReportDocName,
    isAnalyzing,
    analysisProgress,
    analysisError,
    setAnalysisError,
    chatMessages,
    showCopyToast,
    openQuestions,
    askResolved,
    sessionId,
    review,
    setReview,
    activeTraceSteps,
    turnStartedAt,
    handleStartAnalysis,
    handleResumeAsk,
    handleSendChatMessage,
    handleCopyReport,
    handleDownloadReport,
    handlePrintReport,
    restoreSession,
    cancelAnalysis,
    streamingStore: streamingStoreRef.current,
  };
}

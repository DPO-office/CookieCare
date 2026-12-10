import { useState, useCallback } from "react";
import { fetchJob } from "../../../shared/utils/jobStatus";
import {
  fetchAnalysisHistory,
  fetchAnalysisSession,
  deleteAnalysisHistoryEntry,
  type AnalysisHistoryItem,
  type AnalysisSessionSnapshot,
} from "../api/analyzeApi";
import type { Message, ReviewContext } from "../types";

export type { AnalysisHistoryItem };

function snapshotToMessages(
  instruction: string,
  renderedOutput?: string | null,
  conversation?: AnalysisSessionSnapshot["conversation"],
  sessionId?: string
): Message[] {
  // Full conversation replay (multi-turn)
  if (conversation?.turns && conversation.turns.length > 0) {
    const msgs = conversation.turns
      .filter((t) => t.text?.trim())
      .map((t) => ({
        sender: t.role === "user" ? ("user" as const) : ("gemini" as const),
        text: t.text,
        ...(t.traceSteps?.length ? { traceSteps: t.traceSteps } : {}),
        ...(t.durationMs != null ? { durationMs: t.durationMs } : {}),
        ...(t.traceSummary ? { traceSummary: t.traceSummary } : {}),
        ...(t.redlines?.length ? { redlines: t.redlines, ...(sessionId ? { sessionId } : {}) } : {}),
        ...(t.auditTrail ? { auditTrail: t.auditTrail } : {}),
        ...(t.coverage ? { coverage: t.coverage } : {}),
        ...(t.citations?.length ? { citations: t.citations, sessionId } : {}),
        ...(t.pendingActions?.length ? { pendingActions: t.pendingActions, sessionId } : {}),
      }));
    if (msgs.length > 0) return msgs;
  }

  // Single-turn: prompt + rendered report
  const msgs: Message[] = [];
  if (instruction) msgs.push({ sender: "user", text: instruction });
  if (renderedOutput?.trim()) msgs.push({ sender: "gemini", text: renderedOutput.trim() });
  return msgs;
}

export function useAnalysisHistory(authToken: string) {
  const [history, setHistory] = useState<AnalysisHistoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await fetchAnalysisHistory(authToken);
      setHistory(items);
    } catch {
      setError("Failed to load history.");
    } finally {
      setLoading(false);
    }
  }, [authToken]);

  /**
   * Load a session and return restored { messages, docName }.
   *
   * Strategy (fastest path first):
   * 1. If the history item already carries renderedOutput → use it immediately,
   *    no extra network call.
   * 2. If there's a sessionId → fetch full session snapshot for conversation turns.
   * 3. Otherwise fall back to just the title as a user message.
   */
  const loadSession = useCallback(
    async (
      item: AnalysisHistoryItem
    ): Promise<{
      messages: Message[];
      docName: string;
      sessionId: string | null;
      review?: ReviewContext;
    } | null> => {
      const docName = item.title || "Untitled analysis";

      // Fetch full session snapshot first so multi-turn conversations and trace steps restore completely.
      if (item.sessionId) {
        setLoadingSession(true);
        try {
          const snapshot = await fetchAnalysisSession(authToken, item.sessionId);
          if (snapshot) {
            const messages = snapshotToMessages(
              item.title,
              snapshot.renderedOutput,
              snapshot.conversation,
              snapshot.sessionId
            );
            if (messages.length > 0) {
              return { messages, docName, sessionId: snapshot.sessionId,
                ...(snapshot.intake && snapshot.settings ? { review: { intake: snapshot.intake, settings: snapshot.settings } } : {}) };
            }
          }
        } catch {
          // fall through to cached renderedOutput fallback
        } finally {
          setLoadingSession(false);
        }
      }

      // Fallback when snapshot is unavailable — use cached renderedOutput from history item
      const output = item.renderedOutput ?? (await fetchJob(authToken, item.jobId).catch(() => null))?.result?.renderedOutput;
      if (typeof output === "string" && output.trim()) {
        return {
          messages: snapshotToMessages(item.title, output),
          docName,
          sessionId: item.sessionId,
        };
      }

      // Last resort — show at least the prompt so the view isn't empty
      if (item.title) {
        return {
          messages: [{ sender: "user", text: item.title }],
          docName,
          sessionId: item.sessionId,
        };
      }

      return null;
    },
    [authToken]
  );

  const deleteEntry = useCallback(
    async (jobId: string): Promise<boolean> => {
      const ok = await deleteAnalysisHistoryEntry(authToken, jobId);
      if (ok) setHistory((prev) => prev.filter((item) => item.jobId !== jobId));
      return ok;
    },
    [authToken]
  );

  return {
    history,
    loading,
    loadingSession,
    error,
    fetchHistory,
    loadSession,
    deleteEntry,
  };
}

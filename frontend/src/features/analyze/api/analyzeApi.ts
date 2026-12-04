/**
 * Analyze feature — API layer.
 *
 * All network calls for the Analyze feature live here.
 * Components and hooks must not call fetch() directly.
 */

import { apiUrl } from "../../../config";
import type { AnalysisTraceStep, RedlineDelivery } from "../types";

/**
 * Create a new folder in the document vault.
 * Returns true on success, false on failure.
 */
export async function createAnalyzeFolder(
  authToken: string,
  name: string,
): Promise<boolean> {
  const res = await fetch(apiUrl("/api/folders"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ name }),
  });
  return res.ok;
}

export interface AnalysisHistoryItem {
  jobId: string;
  sessionId: string | null;
  title: string;
  status: string;
  createdAt: string;
  renderedOutput?: string | null;
}

/** Delete a history entry by jobId. Returns true on success. */
export async function deleteAnalysisHistoryEntry(
  authToken: string,
  jobId: string,
): Promise<boolean> {
  const res = await fetch(apiUrl(`/api/analysis/history/${encodeURIComponent(jobId)}`), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${authToken}` },
  });
  return res.ok;
}

/** Fetch the user's past analysis runs, newest first. */
export async function fetchAnalysisHistory(
  authToken: string,
  limit = 50,
): Promise<AnalysisHistoryItem[]> {
  const res = await fetch(apiUrl(`/api/analysis/history?limit=${limit}`), {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) throw new Error("Failed to load analysis history");
  const data = await res.json();
  return data.history ?? [];
}

export interface AnalysisSessionSnapshot {
  sessionId: string;
  renderedOutput?: string;
  declineMessage?: string;
  conversation?: {
    turns?: Array<{
      role: "user" | "model";
      text: string;
      traceSteps?: AnalysisTraceStep[];
      durationMs?: number;
      traceSummary?: string;
      redlines?: RedlineDelivery[];
      auditTrail?: { entries: unknown[] } & Record<string, unknown>;
    }>;
  };
}

/** Fetch the full snapshot of one analysis session. */
export async function fetchAnalysisSession(
  authToken: string,
  sessionId: string,
): Promise<AnalysisSessionSnapshot | null> {
  const res = await fetch(apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}`), {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) return null;
  return res.json();
}

/** Downloads the marked-up document (Word with tracked changes, or HTML) built from an answer's suggested changes. */
export async function downloadRedline(authToken: string, sessionId: string, docId: string, format: "docx" | "html"): Promise<void> {
  const res = await fetch(apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/redlines/${encodeURIComponent(docId)}?format=${format}`), {
    headers: { Authorization: `Bearer ${authToken}` },
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Download failed (${res.status})`);
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? `suggested-changes.${format}`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** One document of the user's, in the shape the document screens use (for opening a working copy in the editor). */
export async function fetchDocumentById(authToken: string, id: string): Promise<unknown | null> {
  const res = await fetch(apiUrl(`/api/documents/${encodeURIComponent(id)}`), { headers: { Authorization: `Bearer ${authToken}` } });
  return res.ok ? res.json() : null;
}

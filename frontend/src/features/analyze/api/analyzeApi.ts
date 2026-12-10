/**
 * Analyze feature — API layer.
 *
 * All network calls for the Analyze feature live here.
 * Components and hooks must not call fetch() directly.
 */

import { apiUrl } from "../../../config";
import type { AnalysisCoverage, AnalysisTraceStep, DriveWriteBackStatus, DriveWriteBackView, EvidenceCitation, PendingExternalAction, RedlineDelivery,
  ReviewContext, ReviewSettings } from "../types";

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

export interface AnalysisSessionSnapshot extends Partial<ReviewContext> {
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
      coverage?: AnalysisCoverage;
      citations?: EvidenceCitation[];
      pendingActions?: PendingExternalAction[];
    }>;
  };
}

export async function saveReviewSettings(authToken: string, sessionId: string, patch: ReviewSettings): Promise<ReviewSettings> {
  const response = await fetch(apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/settings`), {
    method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify(patch),
  });
  if (!response.ok) throw new Error("Could not save review settings.");
  return (await response.json()).settings;
}

export interface SourcePassage { before: string; quote: string; after: string; pdf: boolean }

export async function fetchSourcePassage(authToken: string, sessionId: string, citation: EvidenceCitation, signal: AbortSignal): Promise<SourcePassage> {
  const response = await fetch(apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/source/${encodeURIComponent(citation.docId)}?start=${citation.start}&end=${citation.end}`), {
    headers: { Authorization: `Bearer ${authToken}` }, signal,
  });
  if (!response.ok) throw new Error("Could not load the source passage.");
  return response.json();
}

export async function fetchSectionCitation(
  authToken: string,
  sessionId: string,
  ref: string,
  signal?: AbortSignal
): Promise<EvidenceCitation | null> {
  const response = await fetch(
    apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/section?ref=${encodeURIComponent(ref)}`),
    { headers: { Authorization: `Bearer ${authToken}` }, signal }
  );
  if (!response.ok) return null;
  return response.json();
}

export async function fetchSourcePdf(authToken: string, citation: EvidenceCitation, signal: AbortSignal): Promise<File | null> {
  const response = await fetch(apiUrl(`/api/documents/${encodeURIComponent(citation.docId)}/raw`), {
    headers: { Authorization: `Bearer ${authToken}` }, signal,
  });
  return response.ok ? new File([await response.blob()], citation.docName, { type: "application/pdf" }) : null;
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

/** Uploads the marked-up DOCX to the user's connected Google Drive (default: converted to an editable Google Doc). */
export async function saveRedlineToDrive(
  authToken: string,
  sessionId: string,
  docId: string,
  convertToGoogleDoc = true,
): Promise<{ ref: string; name: string; mimeType: string; webUrl: string | null }> {
  const res = await fetch(
    apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/redlines/${encodeURIComponent(docId)}/save-to-drive`),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ convertToGoogleDoc }),
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Could not save to Google Drive (${res.status})`);
  return data.file;
}

const writeBackUrl = (sessionId: string, path: string) => apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/${path}`);

async function writeBackCall<T>(authToken: string, url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { ...init, headers: { ...(init.body ? { "Content-Type": "application/json" } : {}), Authorization: `Bearer ${authToken}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Google Drive request failed (${res.status})`);
  return data as T;
}

/** Whether the original Drive file of an analysed document can take its suggested changes, and the last attempt. */
export function fetchDriveWriteBack(authToken: string, sessionId: string, docId: string): Promise<DriveWriteBackStatus> {
  return writeBackCall(authToken, writeBackUrl(sessionId, `redlines/${encodeURIComponent(docId)}/drive`));
}

/** The user's approval: LORA writes the suggested changes into the original file (or comments only). */
export function applyDriveWriteBack(authToken: string, sessionId: string, docId: string, mode: "edit" | "comment"): Promise<DriveWriteBackView> {
  return writeBackCall(authToken, writeBackUrl(sessionId, `redlines/${encodeURIComponent(docId)}/drive`),
    { method: "POST", body: JSON.stringify({ mode }) });
}

export function undoDriveWriteBack(authToken: string, sessionId: string, writeBackId: string): Promise<DriveWriteBackView> {
  return writeBackCall(authToken, writeBackUrl(sessionId, `write-backs/${encodeURIComponent(writeBackId)}/undo`), { method: "POST" });
}

/** Approves and executes a queued external write/create/edit/delete action. */
export async function approveExternalAction(
  authToken: string,
  sessionId: string,
  actionId: string,
): Promise<PendingExternalAction> {
  const res = await fetch(
    apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/actions/${encodeURIComponent(actionId)}/approve`),
    {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Approval failed (${res.status})`);
  return data.action;
}

/** Cancels a queued external write/create/edit/delete action without executing it. */
export async function rejectExternalAction(
  authToken: string,
  sessionId: string,
  actionId: string,
): Promise<PendingExternalAction> {
  const res = await fetch(
    apiUrl(`/api/analysis/session/${encodeURIComponent(sessionId)}/actions/${encodeURIComponent(actionId)}/reject`),
    {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
    },
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Could not cancel action (${res.status})`);
  return data.action;
}

/** One document of the user's, in the shape the document screens use (for opening a working copy in the editor). */
export async function fetchDocumentById(authToken: string, id: string): Promise<unknown | null> {
  const res = await fetch(apiUrl(`/api/documents/${encodeURIComponent(id)}`), { headers: { Authorization: `Bearer ${authToken}` } });
  return res.ok ? res.json() : null;
}

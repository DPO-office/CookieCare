import { apiUrl } from "../../../config";
import type { AnalysisCoverage, AnalysisTraceStep, EvidenceCitation, RedlineDelivery, ReviewContext } from "../types";

/** Mirrors backend UserQuestion from modules/analysis/pac/types. */
export type AnalysisOpenQuestion = {
  id: string;
  field: string;
  question: string;
  severity: "critical" | "optional";
  options?: string[];
  placeholder?: string;
  example?: string;
  /** field:"documentRoles" only — one target/reference choice per uploaded document. */
  perDocumentRoles?: Array<{ docId: string; title: string }>;
};

export type AnalysisFinding = {
  findingId?: string;
  kind?: string;
  category?: string;
  status?: string;
  claim?: string;
  severity?: string;
  evidence?: Array<{ quotedText?: string }>;
};

export type AnalysisJobResult = Partial<ReviewContext> & {
  status?: string;
  sessionId?: string;
  title?: string;
  findings?: AnalysisFinding[];
  renderedOutput?: string;
  declineMessage?: string;
  openQuestions?: AnalysisOpenQuestion[];
  conversation?: unknown;
  critique?: unknown;
  traceSteps?: AnalysisTraceStep[];
  durationMs?: number;
  traceSummary?: string;
  redlines?: RedlineDelivery[];
  /** A file the user named was not found in Google Drive: offer the Drive picker with this search. */
  drivePick?: { query: string };
  pendingActions?: import("../types").PendingExternalAction[];
  auditTrail?: { entries: unknown[] } & Record<string, unknown>;
  coverage?: AnalysisCoverage;
  citations?: EvidenceCitation[];
};

export type AnalysisJobOutcome =
  | {
      kind: "needs_input";
      sessionId: string;
      openQuestions: AnalysisOpenQuestion[];
      result: AnalysisJobResult;
    }
  | {
      kind: "out_of_scope";
      sessionId?: string;
      declineMessage: string;
      result: AnalysisJobResult;
    }
  | {
      kind: "success";
      sessionId?: string;
      report: string;
      findings: AnalysisFinding[];
      result: AnalysisJobResult;
    }
  | {
      kind: "failed";
      error: string;
    };

export type WaitForAnalysisJobOptions = {
  authToken: string;
  jobId: string;
  onProgress?: (message: string) => void;
  onToken?: (delta: string) => void;
  onTraceStep?: (step: AnalysisTraceStep) => void;
};

export const ANALYSIS_MAX_DOCS = 10;

/** Category ids that map to Analysis PAC skills via promptLibraryId. */
const SKILL_PROMPT_LIBRARY_IDS = new Set([
  "general-review",
  "commercial",
  "privacy",
  "privacy-gdpr-dpa",
]);

export function toPromptLibraryId(categoryId?: string): string | undefined {
  if (!categoryId) return undefined;
  const id = categoryId.trim().toLowerCase();
  return SKILL_PROMPT_LIBRARY_IDS.has(id) ? id : undefined;
}

function formatFindingsFallback(findings: AnalysisFinding[]): string {
  if (!findings.length) return "";
  const lines = [
    "# Analysis Report",
    "",
    "| Status | Kind | Category | Severity | Claim |",
    "|---|---|---|---|---|",
  ];
  for (const f of findings) {
    const claim = (f.claim || "").replace(/\|/g, "/");
    lines.push(
      `| ${f.status || "—"} | ${f.kind || "—"} | ${f.category || "—"} | ${f.severity || "—"} | ${claim} |`
    );
  }
  return lines.join("\n");
}

export function extractAnalysisReport(result: AnalysisJobResult | undefined): string {
  if (!result) return "";
  const rendered = result.renderedOutput?.trim();
  if (rendered) return rendered;
  const decline = result.declineMessage?.trim();
  if (decline) return decline;
  return formatFindingsFallback(result.findings ?? []);
}

/**
 * Subscribe to /api/jobs/sse until the given analysis PAC job completes, fails, or pauses for ASK.
 */
export function waitForAnalysisJob(
  options: WaitForAnalysisJobOptions
): Promise<AnalysisJobOutcome> {
  const { authToken, jobId, onProgress, onToken, onTraceStep } = options;

  return new Promise((resolve) => {
    let eventSource: EventSource | null = null;
    let settled = false;
    let pollInFlight = false;
    let consecutivePollErrors = 0;
    let reconnectAttempt = 0;
    let reconnectTimer: number | null = null;
    let pollTimer: number | null = null;
    let lastProgressMessage = "";

    const finish = (outcome: AnalysisJobOutcome) => {
      if (settled) return;
      settled = true;
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      resolve(outcome);
    };

    const emitProgress = (msg: string) => {
      if (msg === lastProgressMessage) return;
      lastProgressMessage = msg;
      onProgress?.(msg);
    };

    const handleJobSnapshot = (job: any) => {
      if (settled || !job || typeof job !== "object") return;
      if (job.message) emitProgress(String(job.message));

      const status = typeof job.status === "string" ? job.status.toLowerCase() : "";
      if (status === "processing" || status === "queued") {
        if (!job.message) emitProgress("Thinking…");
        return;
      }

      if (status === "failed") {
        finish({ kind: "failed", error: job.error || "Analysis job failed." });
        return;
      }

      if (status === "completed") {
        let rawResult = job.result;
        if (typeof rawResult === "string") {
          try {
            rawResult = JSON.parse(rawResult);
          } catch {
            rawResult = {};
          }
        }
        const result = (rawResult && typeof rawResult === "object" ? rawResult : {}) as AnalysisJobResult;
        const sessionId = result.sessionId || "";

        if (result.status === "needs_input") {
          finish({
            kind: "needs_input",
            sessionId,
            openQuestions: result.openQuestions ?? [],
            result,
          });
          return;
        }

        if (result.status === "out_of_scope") {
          finish({
            kind: "out_of_scope",
            sessionId: sessionId || undefined,
            declineMessage:
              result.declineMessage ||
              "This request is outside document analysis. Please rephrase as a document-analysis question.",
            result,
          });
          return;
        }

        const report = extractAnalysisReport(result);
        finish({
          kind: "success",
          sessionId: sessionId || undefined,
          report:
            report ||
            (result.status === "blocked"
              ? "Analysis completed, but report validation was blocked. Please check document coverage and retry."
              : "Analysis completed with no report generated."),
          findings: result.findings ?? [],
          result,
        });
      }
    };

    const pollJobOnce = async () => {
      if (settled || pollInFlight) return;
      pollInFlight = true;
      try {
        const res = await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}`), {
          headers: { Authorization: `Bearer ${authToken}` },
        });
        if (settled) return;

        if (res.status === 401 || res.status === 403) {
          finish({
            kind: "failed",
            error: "Your session expired. Please sign in again and retry.",
          });
          return;
        }
        if (res.status === 404) {
          finish({
            kind: "failed",
            error: "Analysis job was not found. Please retry.",
          });
          return;
        }
        if (!res.ok) {
          throw new Error(`Job poll returned HTTP ${res.status}`);
        }

        const job = await res.json();
        if (settled) return;
        consecutivePollErrors = 0;
        handleJobSnapshot(job);
      } catch {
        if (settled) return;
        consecutivePollErrors += 1;
        if (consecutivePollErrors >= 8) {
          finish({
            kind: "failed",
            error: "Connection to the analysis engine was interrupted. Please retry.",
          });
        }
      } finally {
        pollInFlight = false;
      }
    };

    const connectSse = () => {
      if (settled) return;
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      const es = new EventSource(
        apiUrl(`/api/jobs/sse?token=${encodeURIComponent(authToken)}`)
      );
      eventSource = es;

      es.onopen = () => {
        if (settled || eventSource !== es) return;
        reconnectAttempt = 0;
        void pollJobOnce();
      };

      es.onmessage = (event) => {
        if (settled || eventSource !== es) return;
        let payload: any;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }

        if (payload.event === "draft_token" && payload.jobId === jobId) {
          const delta = payload.delta || "";
          if (delta) onToken?.(delta);
          return;
        }

        if (payload.event === "analysis_step" && payload.jobId === jobId && payload.step) {
          onTraceStep?.(payload.step as AnalysisTraceStep);
          return;
        }

        if (payload.event === "job_update" && payload.job?.id === jobId) {
          handleJobSnapshot(payload.job);
        }
      };

      es.onerror = () => {
        if (settled || eventSource !== es) return;
        void pollJobOnce();
        if (es.readyState === EventSource.CLOSED && reconnectTimer === null) {
          es.close();
          eventSource = null;
          const delayMs = Math.min(5000, 1500 * (reconnectAttempt + 1));
          reconnectAttempt += 1;
          reconnectTimer = window.setTimeout(() => {
            reconnectTimer = null;
            connectSse();
          }, delayMs);
        }
      };
    };

    connectSse();
    pollTimer = window.setInterval(() => {
      void pollJobOnce();
    }, 4000);
  });
}

export async function enqueueAnalysisJob(
  authToken: string,
  path: string,
  body: unknown
): Promise<string> {
  const res = await fetch(apiUrl(path), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Analysis request failed");
  if (res.status !== 202 || !data.job_id) {
    throw new Error("Expected async job_id from analysis API");
  }
  return data.job_id as string;
}

/** Stops a running analysis job. What was done so far is kept, and the answer says it was stopped. */
export async function cancelAnalysisJob(authToken: string, jobId: string): Promise<boolean> {
  const res = await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}/cancel`), {
    method: "POST",
    headers: { Authorization: `Bearer ${authToken}` },
  });
  return res.ok;
}

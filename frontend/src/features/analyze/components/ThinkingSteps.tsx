import { useEffect, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, ChevronDown, Loader2 } from "lucide-react";
import type { AnalysisTraceStep } from "../types";

export interface ThinkingStepsProps {
  steps: AnalysisTraceStep[];
  isRunning: boolean;
  /** True once answer tokens have started streaming into the message body. */
  isStreamingText?: boolean;
  /** Fallback status string before the first structured step arrives. */
  progressMessage?: string;
  /** Authoritative turn duration from the server once finished. */
  durationMs?: number;
  /** Compact one-line summary from the server (e.g. "Checked 10 rules · Verified 12 quotes · 46s"). */
  summary?: string;
  /** Client start timestamp (ms) while the turn is running live. */
  startedAt?: number | null;
}

function formatElapsed(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return "<1s";
  const secs = Math.round(safe / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function ThinkingSteps({
  steps,
  isRunning,
  isStreamingText = false,
  progressMessage,
  durationMs,
  summary,
  startedAt,
}: ThinkingStepsProps) {
  // null = follow automatic lifecycle (open while working, collapse when streaming/done).
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [liveMs, setLiveMs] = useState<number>(() =>
    startedAt ? Math.max(0, Date.now() - startedAt) : 0
  );

  // Reset manual override whenever a brand-new run starts.
  useEffect(() => {
    if (isRunning) setManualOpen(null);
  }, [isRunning, startedAt]);

  // Smooth 1-second timer while running.
  useEffect(() => {
    if (!isRunning || !startedAt) return;
    setLiveMs(Math.max(0, Date.now() - startedAt));
    const timer = setInterval(() => {
      setLiveMs(Math.max(0, Date.now() - startedAt));
    }, 1000);
    return () => clearInterval(timer);
  }, [isRunning, startedAt]);

  // Nothing to show if finished with zero steps and no summary.
  if (!isRunning && steps.length === 0 && !summary) {
    return null;
  }

  const autoOpen = isRunning && !isStreamingText && steps.length > 0;
  const isOpen = manualOpen !== null ? manualOpen : autoOpen;
  const canToggle = steps.length > 0;

  const activeRunningStep = [...steps].reverse().find((s) => s.status === "running");
  const hasWarnings = steps.some((s) => s.status === "warn");

  const headerLabel = (() => {
    if (isRunning) {
      if (isStreamingText) return "Writing response…";
      if (activeRunningStep) return activeRunningStep.label;
      return progressMessage || "Reviewing your request…";
    }
    if (summary) return summary;
    const dur = durationMs != null ? ` · ${formatElapsed(durationMs)}` : "";
    return steps.length > 1
      ? `Completed ${steps.length} steps${dur}`
      : `Reviewed${dur}`;
  })();

  const runningBadge = (() => {
    if (!isRunning) return null;
    if (liveMs >= 1000) return formatElapsed(liveMs);
    return null;
  })();

  return (
    <div
      className={`analyze-thinking no-print${isOpen ? " is-open" : ""}${
        isRunning ? " is-running" : ""
      }`}
    >
      <button
        type="button"
        disabled={!canToggle}
        onClick={() => canToggle && setManualOpen(!isOpen)}
        aria-expanded={canToggle ? isOpen : undefined}
        className="analyze-thinking-trigger"
      >
        <span className="analyze-thinking-icon" aria-hidden="true">
          {isRunning ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#4F5BD9]" strokeWidth={2} />
          ) : hasWarnings ? (
            <AlertTriangle className="h-3.5 w-3.5 text-[#D97706]" strokeWidth={2} />
          ) : (
            <CheckCircle2 className="h-3.5 w-3.5 text-[#4F5BD9]" strokeWidth={2} />
          )}
        </span>

        <span className={`analyze-thinking-title${isRunning ? " analyze-status-shimmer" : ""}`}>
          {headerLabel}
        </span>

        <span className="analyze-thinking-meta">
          {isRunning && steps.length > 0 && isStreamingText && (
            <span className="analyze-thinking-pill">
              {steps.length} {steps.length === 1 ? "step" : "steps"}
            </span>
          )}
          {runningBadge && <span className="analyze-thinking-timer">{runningBadge}</span>}
          {canToggle && (
            <ChevronDown
              className={`analyze-thinking-chevron${isOpen ? " is-open" : ""}`}
              strokeWidth={2}
            />
          )}
        </span>
      </button>

      {isOpen && steps.length > 0 && (
        <ol className="analyze-thinking-list" aria-label="Analysis work steps">
          {steps.map((step) => (
            <li
              key={step.id}
              className={`analyze-thinking-step is-${step.status}`}
            >
              <span className="analyze-thinking-step-dot" aria-hidden="true">
                {step.status === "running" ? (
                  <Loader2 className="h-3 w-3 animate-spin text-[#4F5BD9]" strokeWidth={2.2} />
                ) : step.status === "warn" ? (
                  <AlertTriangle className="h-3 w-3 text-[#D97706]" strokeWidth={2.2} />
                ) : (
                  <Check className="h-3 w-3 text-[#16A34A]" strokeWidth={2.4} />
                )}
              </span>
              <div className="analyze-thinking-step-body">
                <p className="analyze-thinking-step-label">{step.label}</p>
                {step.detail && (
                  <p
                    className={`analyze-thinking-step-detail${
                      step.status === "warn" ? " is-warn" : ""
                    }`}
                  >
                    {step.detail}
                  </p>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export default ThinkingSteps;

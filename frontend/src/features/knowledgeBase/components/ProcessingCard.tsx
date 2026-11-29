import { memo, useEffect, useMemo, useState } from "react";
import { AlertCircle, Bell, BellRing, Check, ChevronDown, FileSearch, FileText, ListTree, Loader2, RotateCcw,
  ShieldCheck, X } from "lucide-react";
import type { IngestionProgress, IngestionStage } from "../types";
import { useStyleSheet } from "../../../shared/styles/ensureStyleSheet";

const CARD_SHADOW = "0 1px 2px rgba(16,24,40,0.04), 0 0 0 1px rgba(16,24,40,0.06)";

/** Motion for the live view — strictly GPU-composited (transform/opacity only); stops for reduced motion. */
export const PROCESSING_STYLES = `
@keyframes kb-sweep { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
@keyframes kb-breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.62; } }
@keyframes kb-pop { 0% { transform: scale(0.6); opacity: 0; } 70% { transform: scale(1.08); } 100% { transform: scale(1); opacity: 1; } }
@keyframes kb-rise { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
@keyframes kb-countdown { from { transform: scaleX(1); } to { transform: scaleX(0); } }
.kb-sweep { animation: kb-sweep 1.8s ease-in-out infinite; will-change: transform; }
.kb-reading { animation: kb-breathe 1.6s ease-in-out infinite; }
.kb-pop { animation: kb-pop 0.35s ease-out both; }
.kb-rise { animation: kb-rise 0.3s ease-out both; }
.kb-countdown { transform-origin: left center; animation: kb-countdown 3500ms linear forwards; will-change: transform; }
@media (prefers-reduced-motion: reduce) { .kb-sweep, .kb-reading, .kb-pop, .kb-rise, .kb-countdown { animation: none; } }
`;

type PhaseId = "read" | "outline" | "sections" | "check";

/** The ten pipeline stages, told as four things a person would recognise. */
const PHASES: Array<{ id: PhaseId; title: string; doing: string; icon: typeof FileText }> = [
  { id: "read", title: "Reading the PDF", icon: FileText,
    doing: "Checking the file and pulling out its text, page by page, with tables and page furniture marked." },
  { id: "outline", title: "Finding the structure", icon: ListTree,
    doing: "Looking at the whole document to map its chapters, sections and schedules." },
  { id: "sections", title: "Reading each section", icon: FileSearch,
    doing: "Splitting each section into sub-sections, definitions and references, and checking every quote against the PDF." },
  { id: "check", title: "Checking and saving", icon: ShieldCheck,
    doing: "Linking citations, checking the result against the original pages and flagging anything uncertain for review." },
];
const STAGE_PHASE: Record<string, PhaseId> = { verify: "read", classify: "read", extract: "read", map: "read",
  structure: "sections", references: "check", reconstruct: "check", model: "check", validate: "check", persist: "check" };

function phaseOf(progress: IngestionProgress | null): PhaseId {
  const active = progress?.stages.find(stage => stage.status === "running" || stage.status === "failed")
    ?? progress?.stages.find(stage => stage.status === "pending");
  if (!active) return "check";
  const phase = STAGE_PHASE[active.id] ?? "read";
  // Until the outline is planned, the structure stage is still finding the document's units.
  return phase === "sections" && !progress?.sectionMap?.length ? "outline" : phase;
}

function elapsed(since: string | null | undefined, now: number): string | null {
  if (!since) return null;
  const seconds = Math.max(0, Math.round((now - new Date(since).getTime()) / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes}m ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

/** "Section 1798.140" -> "1798.140", "Article 4" -> "4", "THE SCHEDULE" -> "Schedule". */
function shortLabel(address: string[]): string {
  const last = address.at(-1) ?? "";
  const numbered = /^(?:section|article|rule|regulation|chapter|part|title|recital)\s+(.+)$/iu.exec(last);
  if (numbered) return numbered[1]!;
  return last.replace(/^the\s+/iu, "").replace(/\b\w+/gu, word => word[0]!.toUpperCase() + word.slice(1).toLowerCase());
}

function StageIcon({ status }: { status: IngestionStage["status"] }) {
  if (status === "done") return <Check className="h-3.5 w-3.5 shrink-0 text-[#3D9B8F]" strokeWidth={2.5} />;
  if (status === "running") return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#606beb]" />;
  if (status === "failed") return <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#B54A45]" />;
  return <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center"><span className="h-1.5 w-1.5 rounded-full bg-[#D0D5DD]" /></span>;
}

/** Isolated 1s timer leaf so ProcessingCard and SectionMap never re-render every second. */
function ElapsedLabel({ startedAt, active }: { startedAt: string | null | undefined; active: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !startedAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);
  if (!active) return null;
  const label = elapsed(startedAt, now);
  return label ? <>{` · running for ${label}`}</> : null;
}

/** Every unit the outline found, filling in as each is read: the work made visible, on this document. */
const SectionMap = memo(function SectionMap({ sections }: { sections: NonNullable<IngestionProgress["sectionMap"]> }) {
  const groups = useMemo(() => {
    const result: Array<{ label: string | null; items: typeof sections }> = [];
    for (const section of sections) {
      const label = section.address.length > 1 ? section.address.slice(0, -1).join(" › ") : null;
      const last = result.at(-1);
      if (last && last.label === label) last.items.push(section); else result.push({ label, items: [section] });
    }
    return result;
  }, [sections]);
  return (
    <div className="space-y-2.5">
      {groups.map((group, index) => (
        <div key={`${group.label}-${index}`}>
          {group.label && <p className="mb-1 truncate text-[10.5px] font-medium uppercase tracking-[0.08em] text-[#98A2B3]">{group.label}</p>}
          <div className="flex flex-wrap gap-1">
            {group.items.map((section) => (
              <span key={section.address.join("/")} title={`${section.address.join(" › ")} · ${section.status}`}
                className={`inline-flex h-6 min-w-[28px] items-center justify-center rounded-md px-1.5 text-[10.5px] font-medium tabular-nums transition-colors duration-500 ${
                  section.status === "done" ? "bg-[#E3F4F1] text-[#2F7E74]"
                    : section.status === "reading" ? "kb-reading bg-[#EEF2FF] text-[#4F5BD9] ring-1 ring-[#A5ACF5]"
                      : "bg-[#F2F4F7] text-[#98A2B3]"}`}>
                {section.status === "done" ? <span className="kb-pop inline-flex items-center gap-0.5">{shortLabel(section.address)}</span>
                  : shortLabel(section.address)}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
});

interface ProcessingCardProps {
  title: string;
  fileName: string | null;
  progress: IngestionProgress | null;
  acting: boolean;
  actionError: string | null;
  notify: { supported: boolean; enabled: boolean; request: () => void };
  onCancel: () => void;
  onRetry: () => void;
  onBack: () => void;
}

export function ProcessingCard({ title, fileName, progress, acting, actionError, notify, onCancel, onRetry, onBack }: ProcessingCardProps) {
  useStyleSheet("kb-processing-styles", PROCESSING_STYLES);
  const [showSteps, setShowSteps] = useState(false);
  const phase = progress?.phase ?? "processing";
  const failed = phase === "failed";
  const unsupported = phase === "unsupported";
  const percent = progress?.percent ?? 0;
  const current = phaseOf(progress);
  const currentIndex = PHASES.findIndex(item => item.id === current);
  const failedStage = progress?.stages.find((stage) => stage.status === "failed");
  const sectionMap = progress?.sectionMap ?? null;
  const read = sectionMap?.filter(section => section.status === "done").length ?? 0;
  const reading = sectionMap?.filter(section => section.status === "reading") ?? [];

  // Progress in the tab title, so it can be followed from another tab.
  useEffect(() => {
    const previous = document.title;
    document.title = failed ? `Stopped · ${title}` : unsupported ? previous : `(${percent}%) ${title}`;
    return () => { document.title = previous; };
  }, [failed, unsupported, percent, title]);

  const activity = failed ? (progress?.message ?? failedStage?.errorMessage ?? "Processing stopped")
    : current === "sections" && reading.length
      ? `Reading ${reading[0]!.address.join(" › ")}${reading.length > 1 ? ` and ${reading.length - 1} more at the same time` : ""}`
      : PHASES[currentIndex]?.doing ?? "";

  if (unsupported) {
    return (
      <div className="mx-auto w-full max-w-2xl px-6 py-10">
        <div className="rounded-[24px] bg-white px-8 py-9 text-center" style={{ boxShadow: CARD_SHADOW }}>
          <h2 className="text-[24px] font-semibold tracking-[-0.03em] text-[#1a1a1a]">Document not supported yet</h2>
          <p className="mx-auto mt-2 max-w-md text-[14px] leading-relaxed text-dark-200">{progress?.message ?? "This document can't be processed automatically."}</p>
          <button type="button" className="vlt-btn-ghost mt-6" onClick={onBack}>Back to documents</button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl px-6 py-8 sm:px-10">
      <div className="overflow-hidden rounded-[24px] bg-white" style={{ boxShadow: CARD_SHADOW }}>
        {/* Live header: what this document is, how long it has been running, and how far along it is. */}
        <div className="px-6 pb-5 pt-7 sm:px-9">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="vlt-overline">{failed ? "Ingestion stopped" : "Ingesting"}</p>
              <h2 className="mt-1 truncate text-[22px] font-semibold tracking-[-0.03em] text-[#1a1a1a]">{title}</h2>
              <p className="mt-0.5 truncate text-[12px] text-dark-200">
                {fileName ?? "Original document"}
                <ElapsedLabel startedAt={progress?.startedAt} active={!failed && !unsupported} />
              </p>
            </div>
            <span className={`score-badge text-[12px] font-semibold tabular-nums ${failed ? "bg-badge-red text-badge-red-text" : "bg-[#EEF2FF] text-[#4F5BD9]"}`}>
              {failed ? "Stopped" : `${percent}%`}
            </span>
          </div>
          <div className="relative mt-4 h-[6px] overflow-hidden rounded-full bg-[#F2F4F7]">
            <div className="h-full rounded-full transition-[width] duration-700 ease-out"
              style={{ width: `${Math.max(percent, 3)}%`, background: failed ? "#E4A9A5" : "linear-gradient(to right, #8e98ff, #606beb)" }} />
            {!failed && <div className="kb-sweep absolute inset-y-0 left-0 w-1/3 bg-gradient-to-r from-transparent via-white/60 to-transparent" />}
          </div>
        </div>

        {/* Four phases, the current one explained in plain words. */}
        <ol className="grid grid-cols-1 border-y border-[rgba(16,24,40,0.06)] sm:grid-cols-4">
          {PHASES.map((item, index) => {
            const state = index < currentIndex ? "done" : index === currentIndex ? (failed ? "failed" : "active") : "next";
            const Icon = item.icon;
            return (
              <li key={item.id} className={`flex items-center gap-2.5 px-5 py-3.5 sm:flex-col sm:items-start sm:gap-2 ${state === "active" ? "bg-[#F7F8FF]" : ""}`}>
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${
                  state === "done" ? "bg-[#E3F4F1] text-[#2F7E74]" : state === "active" ? "kb-reading bg-[#606beb] text-white"
                    : state === "failed" ? "bg-[#FEF2F2] text-[#B54A45]" : "bg-[#F2F4F7] text-[#98A2B3]"}`}>
                  {state === "done" ? <Check className="kb-pop h-3.5 w-3.5" strokeWidth={2.5} /> : state === "failed"
                    ? <AlertCircle className="h-3.5 w-3.5" /> : <Icon className="h-3.5 w-3.5" strokeWidth={1.9} />}
                </span>
                <span className={`text-[12.5px] leading-tight ${state === "next" ? "text-[#98A2B3]" : "font-medium text-[#1a1a1a]"}`}>{item.title}</span>
              </li>
            );
          })}
        </ol>

        <div className="px-6 py-6 sm:px-9">
          <p key={activity} className={`kb-rise text-[13.5px] leading-relaxed ${failed ? "rounded-xl bg-[#FEF2F2] px-3 py-2 text-[#B54A45]" : "text-[#344054]"}`}>
            {activity}
          </p>

          {sectionMap && sectionMap.length > 0 && (
            <div className="mt-5">
              <div className="mb-2 flex items-baseline justify-between">
                <p className="vlt-overline">Sections found in this document</p>
                <p className="text-[12px] tabular-nums text-dark-200">
                  <span className="font-semibold text-[#1a1a1a]">{read}</span> of {sectionMap.length} read
                </p>
              </div>
              <SectionMap sections={sectionMap} />
            </div>
          )}
          {!sectionMap && current === "outline" && !failed && (
            <div className="mt-5 flex flex-wrap gap-1" aria-hidden>
              {Array.from({ length: 24 }, (_, i) => (
                <span key={i} className="h-6 w-8 animate-pulse rounded-md bg-[#F2F4F7]" style={{ animationDelay: `${(i % 8) * 120}ms` }} />
              ))}
            </div>
          )}

          {progress?.message && !failed && <p className="mt-4 text-[12px] text-dark-200">{progress.message}</p>}
          {actionError && <p className="mt-4 rounded-[16px] bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#B54A45]">{actionError}</p>}

          {progress && (
            <div className="mt-5">
              <button type="button" className="inline-flex items-center gap-1 text-[12px] font-medium text-dark-200 hover:text-[#4F5BD9]"
                onClick={() => setShowSteps(value => !value)} aria-expanded={showSteps}>
                <ChevronDown className={`h-3.5 w-3.5 transition-transform ${showSteps ? "rotate-180" : ""}`} />
                Technical steps
              </button>
              {showSteps && (
                <ul className="kb-rise mt-3 space-y-2 rounded-2xl bg-[#F7F8FB] px-4 py-3">
                  {progress.stages.map((stage) => (
                    <li key={stage.id} className="flex items-center gap-2.5 text-[12.5px]">
                      <StageIcon status={stage.status} />
                      <span className={stage.status === "running" ? "font-medium text-[#1a1a1a]" : stage.status === "failed" ? "text-[#B54A45]" : "text-dark-200"}>
                        {stage.label}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[rgba(16,24,40,0.06)] bg-[#FCFCFD] px-6 py-4 sm:px-9">
          <p className="text-[12px] text-dark-200">
            {failed ? "Nothing was saved for review from this run." : "You can leave this page; processing continues on the server."}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {!failed && notify.supported && (
              <button type="button" className="vlt-btn-ghost" onClick={notify.request} disabled={notify.enabled}>
                {notify.enabled ? <BellRing className="h-3.5 w-3.5 text-[#4F5BD9]" /> : <Bell className="h-3.5 w-3.5" />}
                {notify.enabled ? "We'll notify you" : "Notify me when ready"}
              </button>
            )}
            <button type="button" className="vlt-btn-ghost" onClick={onBack}>Back to documents</button>
            {phase === "processing" && (
              <button type="button" className="vlt-btn-ghost" onClick={onCancel} disabled={acting || !progress}>
                <X className="h-3.5 w-3.5" /> Cancel
              </button>
            )}
            {failed && !(failedStage && ["verify", "classify"].includes(failedStage.id)) && (
              <button type="button" className="vlt-btn-primary" onClick={onRetry} disabled={acting}>
                {acting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                Retry processing
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

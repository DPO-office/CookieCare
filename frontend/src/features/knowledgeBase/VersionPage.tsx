import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, FileText } from "lucide-react";
import { DASHBOARD_STYLES } from "../dashboard/styles/dashboardStyles";
import { VAULT_STYLES } from "../vault/styles/vaultStyles";
import { useStyleSheet } from "../../shared/styles/ensureStyleSheet";
import { useAppContext } from "../../contexts/AppContext";
import { ProcessingCard } from "./components/ProcessingCard";
import { PhaseBadge } from "./components/PhaseBadge";
import { VersionStepper } from "./components/VersionStepper";
import { useIngestionProgress } from "./hooks/useIngestionProgress";
import { useFinishMoment } from "./hooks/useFinishMoment";
import { ReadyCard } from "./components/ReadyCard";
import { ReviewWorkspace } from "./components/ReviewWorkspace";

function VersionView({ sourceId, versionId }: { sourceId: string; versionId: string }) {
  useStyleSheet("dashboard-styles", DASHBOARD_STYLES);
  useStyleSheet("vault-styles", VAULT_STYLES);
  const { authToken } = useAppContext();
  const navigate = useNavigate();
  const ingestion = useIngestionProgress(authToken ?? "", sourceId, versionId);
  const progress = ingestion.progress;
  const details = progress?.document;
  const phase = progress?.phase ?? "processing";
  const inReview = phase === "review" || phase === "locked";
  const finish = useFinishMoment(progress?.phase, details?.title ?? "Document");

  const header = inReview ? (
    // Review needs the room: one compact bar instead of the tall header card.
    <section className="dashboard-hero flex flex-wrap items-center justify-between gap-3 px-5 py-3">
      <div className="flex min-w-0 items-center gap-3">
        <Link to="/knowledge-base" className="vlt-icon-btn shrink-0" title="All documents" aria-label="All documents">
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <h1 className="truncate text-[18px] font-semibold tracking-[-0.02em] text-[#1a1a1a]">{details?.title ?? "Loading document…"}</h1>
            {details && (
              <span className="shrink-0 rounded-md border border-[rgba(16,24,40,0.1)] px-1.5 py-px text-[11px] font-medium tabular-nums text-[#667085]"
                title={`Version ${details.uploadRevision}`}>v{details.uploadRevision}</span>
            )}
          </div>
          {details && (
            <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[12.5px] text-dark-200">
              <FileText className="h-3.5 w-3.5 shrink-0 text-[#98A2B3]" strokeWidth={1.75} />
              <span className="truncate">{details.fileName}</span>
              {details.pageCount ? <><span className="text-[#D0D5DD]">·</span><span className="shrink-0">{details.pageCount} pages</span></> : null}
            </p>
          )}
        </div>
      </div>
      <VersionStepper current={phase === "locked" ? 2 : 1} />
    </section>
  ) : (
    <section className="dashboard-hero px-6 py-6 sm:px-8">
      <Link to="/knowledge-base"
        className="mb-4 inline-flex items-center gap-1.5 text-[12px] font-medium text-dark-200 hover:text-[#4F5BD9]">
        <ArrowLeft className="h-3.5 w-3.5" />
        All documents
      </Link>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          <p className="mb-2 text-[10px] font-medium uppercase tracking-[0.14em] text-[#98A2B3]">
            {details ? `${details.instrumentId} · version ${details.uploadRevision}` : "Knowledge base"}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="truncate text-[clamp(1.5rem,3.5vw,1.875rem)] font-semibold leading-[1.15] tracking-[-0.03em] text-[#1a1a1a]">
              {details?.title ?? "Loading document…"}
            </h1>
            {progress && <PhaseBadge phase={phase} />}
          </div>
          {details && (
            <p className="mt-1.5 text-[13px] text-dark-200">
              {details.fileName}
              {details.pageCount ? ` · ${details.pageCount} pages` : ""}
              {details.jurisdiction ? ` · ${details.jurisdiction}` : ""}
            </p>
          )}
        </div>
        <VersionStepper current={0} />
      </div>
    </section>
  );

  return (
      /* In review the page fits the window and each panel scrolls on its own; nothing scrolls the page. */
      <div className={`vlt dpa-results-bg flex min-h-0 flex-1 flex-col font-sans ${inReview && !finish.justFinished ? "overflow-hidden" : "overflow-y-auto"}`}>
        <div className={inReview && !finish.justFinished ? "flex min-h-0 w-full flex-1 flex-col gap-3 px-3 py-3 sm:px-4"
          : "mx-auto flex w-full max-w-7xl flex-col gap-5 px-6 py-8 sm:px-10"}>
          {header}
          {ingestion.error && !progress && (
            <p className="rounded-lg bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#B54A45]">{ingestion.error}</p>
          )}
          {inReview && finish.justFinished ? (
            <ReadyCard title={details?.title ?? "Document"} summary={progress?.summary ?? null} onOpen={finish.dismiss} />
          ) : inReview ? (
            <section className="dashboard-section-card flex min-h-0 flex-1 flex-col bg-white">
              <ReviewWorkspace authToken={authToken ?? ""} sourceId={sourceId} versionId={versionId}
                onPhaseChange={ingestion.refresh} />
            </section>
          ) : (
            <ProcessingCard
              title={details?.title ?? "Document"}
              fileName={details?.fileName ?? null}
              progress={progress}
              acting={ingestion.acting}
              actionError={ingestion.actionError}
              notify={finish.notify}
              onCancel={() => void ingestion.cancel()}
              onRetry={() => void ingestion.retry()}
              onBack={() => navigate("/knowledge-base")}
            />
          )}
        </div>
      </div>
  );
}

export default function VersionPage() {
  const { sourceId, versionId } = useParams();
  if (!sourceId || !versionId) return <Navigate to="/knowledge-base" replace />;
  // Keyed so switching versions resets polling state.
  return <VersionView key={`${sourceId}/${versionId}`} sourceId={sourceId} versionId={versionId} />;
}

/** Old links went to /knowledge-base/review/:sourceId/:versionId. */
export function LegacyReviewRedirect() {
  const { sourceId, versionId } = useParams();
  if (!sourceId || !versionId) return <Navigate to="/knowledge-base" replace />;
  return <Navigate to={`/knowledge-base/${encodeURIComponent(sourceId)}/${encodeURIComponent(versionId)}`} replace />;
}

import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Plus, RefreshCw, Search } from "lucide-react";
import { DASHBOARD_STYLES } from "../dashboard/styles/dashboardStyles";
import { VAULT_STYLES } from "../vault/styles/vaultStyles";
import { useStyleSheet } from "../../shared/styles/ensureStyleSheet";
import { useAppContext } from "../../contexts/AppContext";
import { SourcesTable } from "./components/SourcesTable";
import { UploadModal } from "./components/UploadModal";
import { SOURCE_TABS } from "./constants";
import { useKbSources } from "./hooks/useKbSources";
import { useKbUpload } from "./hooks/useKbUpload";
import type { KbSourceSummary, UploadDetails } from "./types";

export default function IngestionHome() {
  useStyleSheet("dashboard-styles", DASHBOARD_STYLES);
  useStyleSheet("vault-styles", VAULT_STYLES);
  const { authToken, currentUser } = useAppContext();
  const token = authToken ?? "";
  const navigate = useNavigate();
  const list = useKbSources(token);
  const uploader = useKbUpload(token, currentUser?.id);
  const [modalOpen, setModalOpen] = useState(false);
  const [existing, setExisting] = useState<KbSourceSummary | null>(null);

  const openUpload = (source: KbSourceSummary | null) => {
    uploader.reset();
    setExisting(source);
    setModalOpen(true);
  };

  const submit = async (file: File, details: UploadDetails) => {
    const result = await uploader.upload(file, details, existing);
    if (!result) return;
    setModalOpen(false);
    void list.refresh();
    navigate(`/knowledge-base/${encodeURIComponent(result.sourceId)}/${encodeURIComponent(result.versionId)}`);
  };

  const open = (source: KbSourceSummary) =>
    navigate(`/knowledge-base/${encodeURIComponent(source.sourceId)}/${encodeURIComponent(source.versionId)}`);

  return (
    <>
      <div className="vlt dpa-results-bg flex-1 overflow-y-auto min-h-0 font-sans">
        <div className="mx-auto w-full max-w-7xl px-6 py-8 sm:px-10">
          <div className="flex flex-col gap-5">
            <section className="dashboard-hero px-6 py-7 sm:px-8 sm:py-8">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <p className="mb-3 text-[10px] font-medium uppercase tracking-[0.14em] text-[#98A2B3]">
                    Knowledge base
                  </p>
                  <h1 className="text-[clamp(1.75rem,4vw,2.125rem)] font-semibold leading-[1.12] tracking-[-0.03em] text-[#1a1a1a]">
                    Compliance ingestion
                  </h1>
                  <p className="mt-2 max-w-2xl text-[14px] leading-relaxed text-dark-200">
                    Upload regulations and standards, follow extraction as it runs, then review and
                    correct every article before it becomes part of the approved baseline.
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap gap-2">
                  <button type="button" className="vlt-btn-ghost" onClick={() => void list.refresh()}>
                    <RefreshCw className="h-3.5 w-3.5" />
                    Refresh
                  </button>
                  <button type="button" className="vlt-btn-primary" onClick={() => openUpload(null)}>
                    <Plus className="h-3.5 w-3.5" />
                    Upload compliance
                  </button>
                </div>
              </div>
            </section>

            {list.error && (
              <p className="rounded-[16px] bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#B54A45]">{list.error}</p>
            )}

            <section className="dashboard-section-card overflow-hidden">
              <div className="flex flex-col gap-3 border-b border-[rgba(16,24,40,0.06)] px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                <div className="relative min-w-0 flex-1 max-w-md">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#98A2B3]" />
                  <input
                    className="vlt-search"
                    placeholder="Search by title, code, file or jurisdiction"
                    value={list.query}
                    onChange={(event) => list.setQuery(event.target.value)}
                  />
                </div>
                <div className="vlt-tabs flex shrink-0 gap-1 overflow-x-auto">
                  {SOURCE_TABS.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      className={`vlt-tab rounded-full px-3 py-1.5 text-[12px] font-medium ${
                        list.tab === tab.id ? "active" : "text-dark-200"
                      }`}
                      onClick={() => list.setTab(tab.id)}
                    >
                      {tab.label}
                      <span className="ml-1.5 opacity-60">{list.tabCounts[tab.id]}</span>
                    </button>
                  ))}
                </div>
              </div>
              <SourcesTable
                sources={list.visible}
                loading={list.loading}
                emptyBecauseFiltered={list.sources.length > 0}
                onOpen={open}
                onNewVersion={openUpload}
              />
            </section>
          </div>
        </div>
      </div>

      <UploadModal
        open={modalOpen}
        existing={existing}
        step={uploader.step}
        busy={uploader.busy}
        error={uploader.error}
        onClose={() => { if (!uploader.busy) setModalOpen(false); }}
        onSubmit={(file, details) => void submit(file, details)}
      />
    </>
  );
}

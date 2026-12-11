import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowUpRight, CheckCircle2, Download, FileCode2, FileJson, FilePenLine, FileText, Loader2 } from "lucide-react";
import { useAppContext } from "../../../contexts/AppContext";
import type { LegalDocument } from "../../../shared/types";
import { downloadRedline, fetchDocumentById, saveRedlineToDrive } from "../api/analyzeApi";
import type { RedlineDelivery } from "../types";
import { pickConnection, useConnections } from "../../connectors/useConnections";
import { GoogleDriveIcon } from "../../connectors/ConnectorIcons";
import { DriveWriteBack } from "./DriveWriteBack";

/**
 * Deliverable card rendered under an answer with suggested changes and/or an audit trail:
 * - Opens the marked-up working copy in the editor
 * - Exports tracked-changes Word (.docx) or HTML
 * - Downloads the structured JSON audit trail inside the same unified card
 */
export function RedlineActions({
  redlines,
  sessionId,
  auditTrail,
}: {
  redlines: RedlineDelivery[];
  sessionId?: string;
  auditTrail?: { entries: unknown[] } & Record<string, unknown>;
}) {
  const { authToken, setActiveDocument } = useAppContext();
  const navigate = useNavigate();
  const { overview } = useConnections();
  const driveConnection = pickConnection(overview, "google-drive");
  const driveConnected = driveConnection?.status === "active";
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [savedDriveLinks, setSavedDriveLinks] = useState<Record<string, { name: string; webUrl: string | null }>>({});

  const extractedCount = Array.isArray(auditTrail?.extractions) ? auditTrail.extractions.length : 0;
  const hasAudit = Boolean(auditTrail && (auditTrail.entries.length > 0 || extractedCount > 0));
  if (redlines.length === 0 && !hasAudit) return null;

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message || "Something went wrong");
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadAudit = () => {
    if (!auditTrail) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(auditTrail, null, 2)], { type: "application/json" })
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = "audit-trail.json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <div className="no-print mt-4 space-y-2">
      <div className="overflow-hidden rounded-2xl border border-[#EAECF0] bg-white shadow-[0_1px_2px_rgba(16,24,40,0.04)]">
        {redlines.map((r, index) => (
          <div key={r.docId} className={`px-4 py-3 ${index > 0 ? "border-t border-[#F2F4F7]" : ""}`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            {/* Left: File identity & change count */}
            <div className="flex min-w-0 items-center gap-3">
              <span
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#EEF2FF] text-[#4F5BD9]"
                aria-hidden="true"
              >
                <FilePenLine className="h-4 w-4" strokeWidth={1.85} />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="truncate text-[13px] font-semibold text-[#101828]"
                    title={r.docName}
                  >
                    {r.docName}
                  </span>
                  <span className="inline-flex shrink-0 items-center rounded-full bg-[#EEF2FF] px-2 py-0.5 text-[11px] font-semibold text-[#4F5BD9]">
                    {r.count} suggested change{r.count === 1 ? "" : "s"}
                  </span>
                </div>
                <p className="m-0 mt-0.5 text-[11.5px] text-[#667085]">
                  Marked-up copy ready to review, accept, or export
                </p>
              </div>
            </div>

            {/* Right: Actions */}
            <div className="flex flex-wrap items-center gap-2">
              {r.workingCopy && (
                <button
                  type="button"
                  disabled={!!busy || !authToken}
                  onClick={() =>
                    run(`open-${r.docId}`, async () => {
                      const doc = await fetchDocumentById(authToken!, r.workingCopy!.fileId);
                      if (!doc) {
                        throw new Error("The working copy could not be opened. It may have been deleted.");
                      }
                      setActiveDocument(doc as LegalDocument);
                      navigate("/negotiate");
                    })
                  }
                  className="primary-gradient inline-flex cursor-pointer items-center gap-1.5 rounded-xl border-none px-3.5 py-1.5 text-[12px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {busy === `open-${r.docId}` ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={2.2} />
                  )}
                  <span>Open in Editor</span>
                </button>
              )}

              {sessionId && (
                <div className="inline-flex items-center overflow-hidden rounded-xl border border-[#E4E7EC] bg-[#F9FAFB]">
                  <button
                    type="button"
                    disabled={!!busy || !authToken}
                    onClick={() =>
                      run(`docx-${r.docId}`, () => downloadRedline(authToken!, sessionId, r.docId, "docx"))
                    }
                    className="inline-flex cursor-pointer items-center gap-1.5 border-none bg-transparent px-2.5 py-1.5 text-[12px] font-medium text-[#344054] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9] disabled:cursor-not-allowed disabled:opacity-50"
                    title="Download Microsoft Word document with tracked changes"
                  >
                    {busy === `docx-${r.docId}` ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#4F5BD9]" />
                    ) : (
                      <FileText className="h-3.5 w-3.5 text-[#4F5BD9]" strokeWidth={1.85} />
                    )}
                    <span>Word</span>
                  </button>
                  <span className="h-4 w-px bg-[#E4E7EC]" aria-hidden="true" />
                  <button
                    type="button"
                    disabled={!!busy || !authToken}
                    onClick={() =>
                      run(`html-${r.docId}`, () => downloadRedline(authToken!, sessionId, r.docId, "html"))
                    }
                    className="inline-flex cursor-pointer items-center gap-1.5 border-none bg-transparent px-2.5 py-1.5 text-[12px] font-medium text-[#344054] transition-colors hover:bg-[#EEF2FF] hover:text-[#4F5BD9] disabled:cursor-not-allowed disabled:opacity-50"
                    title="Download marked-up HTML file"
                  >
                    {busy === `html-${r.docId}` ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#4F5BD9]" />
                    ) : (
                      <FileCode2 className="h-3.5 w-3.5 text-[#667085]" strokeWidth={1.85} />
                    )}
                    <span>HTML</span>
                  </button>
                </div>
              )}

              {sessionId && driveConnected && (
                savedDriveLinks[r.docId]?.webUrl ? (
                  <a
                    href={savedDriveLinks[r.docId]!.webUrl!}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[#BBF7D0] bg-[#F0FDF4] px-3 py-1.5 text-[12px] font-semibold text-[#15803D] no-underline transition-colors hover:bg-[#DCFCE7]"
                    title="Open saved Google Doc"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                    <span>Open in Google Docs</span>
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled={!!busy || !authToken}
                    onClick={() =>
                      run(`drive-${r.docId}`, async () => {
                        const saved = await saveRedlineToDrive(authToken!, sessionId, r.docId, true);
                        setSavedDriveLinks((prev) => ({
                          ...prev,
                          [r.docId]: { name: saved.name, webUrl: saved.webUrl },
                        }));
                      })
                    }
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[#E4E7EC] bg-white px-3 py-1.5 text-[12px] font-medium text-[#344054] shadow-[0_1px_2px_rgba(16,24,40,0.03)] transition-colors hover:border-[#C7D2FE] hover:bg-[#EEF2FF] hover:text-[#4F5BD9] disabled:cursor-not-allowed disabled:opacity-50"
                    title="Save redlined document directly to Google Drive as an editable Google Doc"
                  >
                    {busy === `drive-${r.docId}` ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[#4F5BD9]" />
                    ) : (
                      <GoogleDriveIcon size={14} />
                    )}
                    <span>Save to Google Docs</span>
                  </button>
                )
              )}
            </div>
          </div>
          {sessionId && driveConnected && <DriveWriteBack sessionId={sessionId} redline={r} />}
          </div>
        ))}

        {hasAudit && auditTrail && (
          <div
            className={`flex flex-wrap items-center justify-between gap-2 bg-[#FAFAFC] px-4 py-2 ${
              redlines.length > 0 ? "border-t border-[#F2F4F7]" : ""
            }`}
          >
            <div className="flex items-center gap-2 text-[12px] text-[#475467]">
              <FileJson className="h-3.5 w-3.5 shrink-0 text-[#4F5BD9]" strokeWidth={1.85} />
              <span>
                <strong className="font-semibold text-[#344054]">Audit trail</strong> ·{" "}
                {auditTrail.entries.length} recorded result{auditTrail.entries.length === 1 ? "" : "s"}
                {extractedCount > 0 ? ` · ${extractedCount} extracted item${extractedCount === 1 ? "" : "s"}` : ""}
              </span>
            </div>
            <button
              type="button"
              onClick={handleDownloadAudit}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[#E4E7EC] bg-white px-2.5 py-1 text-[11.5px] font-medium text-[#344054] transition-colors hover:border-[#C7D2FE] hover:bg-[#EEF2FF] hover:text-[#4F5BD9]"
            >
              <Download className="h-3 w-3" strokeWidth={2} />
              <span>Export JSON</span>
            </button>
          </div>
        )}
      </div>

      {error && (
        <p className="m-0 text-[12px] text-[#B42318]" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

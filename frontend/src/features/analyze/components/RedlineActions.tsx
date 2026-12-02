import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Download, FilePenLine, Loader2 } from "lucide-react";
import { useAppContext } from "../../../contexts/AppContext";
import type { LegalDocument } from "../../../shared/types";
import { downloadRedline, fetchDocumentById } from "../api/analyzeApi";
import type { RedlineDelivery } from "../types";

/**
 * Under an answer that suggested changes: open the working copy in the document editor (each change is a pending
 * suggestion to accept or reject), or download the marked-up document (Word with tracked changes, or HTML).
 */
export function RedlineActions({ redlines, sessionId, auditTrail }: { redlines: RedlineDelivery[]; sessionId?: string;
  auditTrail?: { entries: unknown[] } & Record<string, unknown> }) {
  const { authToken, setActiveDocument } = useAppContext();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setError("");
    try { await fn(); } catch (e) { setError((e as Error).message || "Something went wrong"); } finally { setBusy(null); }
  };

  return (
    <div className="no-print mt-3 space-y-2">
      {redlines.map(r => (
        <div key={r.docId} className="flex flex-wrap items-center gap-2 rounded-xl border border-[#E4E7EC] bg-[#FAFAFB] px-3 py-2">
          <span className="text-[12.5px] text-[#344054]">
            <b>{r.count}</b> suggested change{r.count === 1 ? "" : "s"} to {r.docName}
          </span>
          {r.workingCopy && (
            <button type="button" disabled={!!busy || !authToken}
              onClick={() => run(`open-${r.docId}`, async () => {
                const doc = await fetchDocumentById(authToken!, r.workingCopy!.fileId);
                if (!doc) throw new Error("The working copy could not be opened. It may have been deleted.");
                setActiveDocument(doc as LegalDocument);
                navigate("/negotiate");
              })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#09090B] px-2.5 py-1 text-[12px] font-medium text-white disabled:opacity-50">
              {busy === `open-${r.docId}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FilePenLine className="h-3.5 w-3.5" />}
              Open suggested changes
            </button>
          )}
          {sessionId && (["docx", "html"] as const).map(format => (
            <button key={format} type="button" disabled={!!busy || !authToken}
              onClick={() => run(`${format}-${r.docId}`, () => downloadRedline(authToken!, sessionId, r.docId, format))}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#D0D5DD] bg-white px-2.5 py-1 text-[12px] text-[#344054] disabled:opacity-50">
              {busy === `${format}-${r.docId}` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              {format === "docx" ? "Word (tracked changes)" : "HTML"}
            </button>
          ))}
        </div>
      ))}
      {auditTrail && auditTrail.entries.length > 0 && (
        <button type="button"
          onClick={() => {
            const url = URL.createObjectURL(new Blob([JSON.stringify(auditTrail, null, 2)], { type: "application/json" }));
            const a = document.createElement("a");
            a.href = url; a.download = "audit-trail.json"; document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 10_000);
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#D0D5DD] bg-white px-2.5 py-1 text-[12px] text-[#344054]">
          <Download className="h-3.5 w-3.5" /> Audit trail ({auditTrail.entries.length} result{auditTrail.entries.length === 1 ? "" : "s"}, JSON)
        </button>
      )}
      {error && <p className="text-[12px] text-[#B42318]" role="alert">{error}</p>}
    </div>
  );
}

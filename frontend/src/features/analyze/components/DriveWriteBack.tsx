import { useEffect, useState } from "react";
import { ArrowUpRight, Check, Loader2, Undo2, X } from "lucide-react";
import { useAppContext } from "../../../contexts/AppContext";
import { applyDriveWriteBack, fetchDriveWriteBack, undoDriveWriteBack } from "../api/analyzeApi";
import type { DriveWriteBackStatus, DriveWriteBackView, RedlineDelivery } from "../types";
import { GoogleDriveIcon } from "../../connectors/ConnectorIcons";

type Mode = "edit" | "comment";

/**
 * Writes a document's suggested changes into its original file in Google Drive, only after the user confirms.
 * Word files get tracked changes and comments by LORA; Google Docs are edited by LORA's own account with a comment per
 * change (Docs does not let apps add suggestions). The result line offers Open and Undo.
 */
export function DriveWriteBack({ sessionId, redline }: { sessionId: string; redline: RedlineDelivery }) {
  const { authToken } = useAppContext();
  const [status, setStatus] = useState<DriveWriteBackStatus | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [mode, setMode] = useState<Mode>("edit");
  const [busy, setBusy] = useState<"apply" | "undo" | null>(null);
  const [error, setError] = useState("");
  const [showSkipped, setShowSkipped] = useState(false);

  useEffect(() => {
    if (!authToken) return;
    let live = true;
    fetchDriveWriteBack(authToken, sessionId, redline.docId).then(s => { if (live) setStatus(s); }).catch(() => undefined);
    return () => { live = false; };
  }, [authToken, sessionId, redline.docId]);

  if (!status || (!status.available && !status.latest && status.reason !== "agent_unavailable")) return null;

  const setLatest = (latest: DriveWriteBackView) => setStatus(s => (s ? { ...s, latest } : s));
  const apply = async () => {
    setBusy("apply");
    setError("");
    try {
      setLatest(await applyDriveWriteBack(authToken!, sessionId, redline.docId, mode));
      setConfirming(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const undo = async (id: string) => {
    setBusy("undo");
    setError("");
    try {
      setLatest(await undoDriveWriteBack(authToken!, sessionId, id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const latest = status.latest;
  const isDoc = status.fileKind === "google_doc";
  const done = latest?.status === "applied";
  const changeWord = (n: number) => `${n} change${n === 1 ? "" : "s"}`;

  return (
    <div className="mt-2.5 border-t border-[#F2F4F7] pt-2.5 text-[12px] text-[#475467]">
      {done && latest ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-[#344054]">
            <Check className="h-3.5 w-3.5 text-[#15803D]" strokeWidth={2.2} />
            {latest.mode === "comment"
              ? `LORA added ${latest.appliedCount} comment${latest.appliedCount === 1 ? "" : "s"} to “${latest.fileName}”.`
              : latest.fileKind === "docx"
                ? `LORA added ${changeWord(latest.appliedCount)} to “${latest.fileName}” as tracked changes.`
                : `LORA made ${changeWord(latest.appliedCount)} in “${latest.fileName}”, with a comment on each.`}
          </span>
          {latest.webUrl && (
            <a href={latest.webUrl} target="_blank" rel="noreferrer noopener"
              className="inline-flex items-center gap-1 font-medium text-[#4F5BD9] no-underline hover:underline">
              Open <ArrowUpRight className="h-3 w-3" strokeWidth={2.2} />
            </a>
          )}
          {latest.undoable && (
            <button type="button" disabled={!!busy} onClick={() => undo(latest.id)}
              className="inline-flex cursor-pointer items-center gap-1 border-none bg-transparent p-0 font-medium text-[#475467] hover:text-[#101828] disabled:cursor-not-allowed disabled:opacity-50">
              {busy === "undo" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" strokeWidth={2.2} />}
              Undo
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {latest?.status === "undone" && <span>Undone. “{latest.fileName}” is back to how it was.</span>}
          {latest?.status === "failed" && latest.error && <span className="text-[#B42318]">{latest.error}</span>}
          {status.available ? (
            <button type="button" disabled={!!busy || !authToken} onClick={() => { setMode("edit"); setError(""); setConfirming(true); }}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[#E4E7EC] bg-white px-3 py-1.5 text-[12px] font-medium text-[#344054] transition-colors hover:border-[#C7D2FE] hover:bg-[#EEF2FF] hover:text-[#4F5BD9] disabled:cursor-not-allowed disabled:opacity-50">
              <GoogleDriveIcon size={14} />
              {isDoc ? "Apply to the Google Doc" : "Apply to the file in Drive"}
            </button>
          ) : status.reason === "agent_unavailable" ? (
            <span className="text-[#667085]">Editing Google Docs in place is not set up on this server yet.</span>
          ) : null}
        </div>
      )}

      {latest && latest.skipped.length > 0 && latest.status !== "undone" && (
        <div className="mt-1">
          <button type="button" onClick={() => setShowSkipped(v => !v)}
            className="cursor-pointer border-none bg-transparent p-0 text-[12px] text-[#667085] underline-offset-2 hover:underline">
            {latest.skipped.length} could not be placed {showSkipped ? "▴" : "▾"}
          </button>
          {showSkipped && (
            <ul className="m-0 mt-1 list-none space-y-0.5 p-0 text-[11.5px] text-[#667085]">
              {latest.skipped.map((s, i) => (
                <li key={i}>{s.clauseRef ? `Clause ${s.clauseRef}: ` : ""}{s.reason}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {error && !confirming && <p className="m-0 mt-1 text-[12px] text-[#B42318]" role="alert">{error}</p>}

      {confirming && (
        <div className="fixed inset-0 z-[1000] flex items-center justify-center bg-[rgba(16,24,40,0.35)] p-4"
          onClick={busy ? undefined : () => setConfirming(false)}>
          <div role="dialog" aria-modal="true" aria-label="Apply changes in Google Drive" onClick={e => e.stopPropagation()}
            className="w-full max-w-[500px] rounded-2xl bg-white p-6 text-[13px] leading-relaxed text-[#344054] shadow-[0_20px_40px_rgba(16,24,40,0.18)]">
            <div className="mb-3 flex items-start justify-between gap-4">
              <h3 className="m-0 text-[16px] font-semibold text-[#101828]">
                Apply {changeWord(redline.count)} to “{redline.docName}”?
              </h3>
              <button type="button" aria-label="Close" disabled={!!busy} onClick={() => setConfirming(false)}
                className="cursor-pointer border-none bg-transparent p-1 text-[#667085] hover:text-[#101828]">
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="m-0">
              {isDoc
                ? "Google Docs does not let apps add suggestions, so LORA edits the document directly with its own account and adds a comment explaining each change. Version history shows these edits as LORA's. You can undo here as long as nobody edits the document first."
                : "LORA adds the changes to the Word file in your Drive as tracked changes, with a comment explaining each one. Word shows them as LORA's, and you can accept or reject each one. The current version is kept, and you can undo here."}
            </p>
            <fieldset className="m-0 mt-4 space-y-2 border-none p-0">
              <label className="flex cursor-pointer items-start gap-2">
                <input type="radio" name={`wb-${redline.docId}`} className="mt-1" checked={mode === "edit"} onChange={() => setMode("edit")} />
                <span>{isDoc ? "Make the changes" : "Add as tracked changes"}</span>
              </label>
              <label className="flex cursor-pointer items-start gap-2">
                <input type="radio" name={`wb-${redline.docId}`} className="mt-1" checked={mode === "comment"} onChange={() => setMode("comment")} />
                <span>Comments only <span className="text-[#667085]">— the text stays as it is</span></span>
              </label>
            </fieldset>
            <p className="m-0 mt-3 text-[12px] text-[#667085]">
              Changes whose wording is no longer in the file are skipped and listed.
            </p>
            {error && <p className="m-0 mt-3 text-[12px] text-[#B42318]" role="alert">{error}</p>}
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" disabled={!!busy} onClick={() => setConfirming(false)}
                className="cursor-pointer rounded-xl border border-[#E4E7EC] bg-white px-3.5 py-1.5 text-[12.5px] font-medium text-[#344054] hover:bg-[#F9FAFB] disabled:opacity-50">
                Cancel
              </button>
              <button type="button" disabled={!!busy} onClick={apply}
                className="primary-gradient inline-flex cursor-pointer items-center gap-1.5 rounded-xl border-none px-3.5 py-1.5 text-[12.5px] font-semibold text-white hover:opacity-90 disabled:opacity-50">
                {busy === "apply" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {mode === "comment" ? "Add comments" : "Apply changes"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

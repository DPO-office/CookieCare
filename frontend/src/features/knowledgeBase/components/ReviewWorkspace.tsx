import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { useSidebar } from "../../../shared/layout/Sidebar";
import { Loader2, RotateCcw } from "lucide-react";
import { hasBlocking } from "../flags";
import { useReviewWorkspace } from "../hooks/useReviewWorkspace";
import { ArticleEditor } from "./ArticleEditor";
import { ArticleOutline } from "./ArticleOutline";
import { ConfirmDialog } from "./ConfirmDialog";
import { DocumentPane } from "./DocumentPane";
import { LockedBanner } from "./LockedBanner";
import { ReviewBar } from "./ReviewBar";
import { RunDetails } from "./RunDetails";

interface ReviewWorkspaceProps {
  authToken: string;
  sourceId: string;
  versionId: string;
  /** Called after a lock or a re-run, which change the version's phase. */
  onPhaseChange: () => void;
}

type Dialog = "clean" | "all" | "lock" | "rerun" | null;

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return Boolean(element && (["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName) || element.isContentEditable));
}

export function ReviewWorkspace({ authToken, sourceId, versionId, onPhaseChange }: ReviewWorkspaceProps) {
  const ws = useReviewWorkspace(authToken, sourceId, versionId, onPhaseChange);
  const [docOpen, setDocOpen] = useState(true);
  // The app's main menu makes room for the PDF: it folds to icons while the PDF is open and comes back when the PDF
  // is closed. Leaving the review restores it as it was.
  const { setOpen: setMenuOpen, open: menuOpen, isMobile } = useSidebar();
  const menuBefore = useRef(menuOpen);
  useEffect(() => { if (!isMobile) setMenuOpen(!docOpen); }, [docOpen, isMobile, setMenuOpen]);
  useEffect(() => () => setMenuOpen(menuBefore.current), [setMenuOpen]);
  const [page, setPage] = useState<number | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [lockNote, setLockNote] = useState("");
  const [officialText, setOfficialText] = useState(false);
  const [allNote, setAllNote] = useState("");
  const [showRuns, setShowRuns] = useState(false);

  // Follow the selected article in the original document synchronously (no network round-trip).
  const { ensureFreshPdfUrl, setSelectedId, decide, saveCorrection } = ws;
  const showPage = useCallback((next: number | null) => {
    setPage(next);
    void ensureFreshPdfUrl();
  }, [ensureFreshPdfUrl]);

  const selectedFirstPage = ws.selected?.pages?.[0] ?? null;
  useEffect(() => {
    setPage(selectedFirstPage);
  }, [ws.selected?.id, selectedFirstPage]);

  // Keep latest handlers in a ref so the global keydown listener mounts ONCE.
  const keyStateRef = useRef({ ws, dialog });
  keyStateRef.current = { ws, dialog };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { ws: cur, dialog: curDialog } = keyStateRef.current;
      if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target) || curDialog) return;
      if (event.key === "j") { event.preventDefault(); cur.move(1); }
      if (event.key === "k") { event.preventDefault(); cur.move(-1); }
      if (event.key === "a" && cur.selected && !cur.locked && !cur.busy && !hasBlocking(cur.selected) &&
          cur.selected.latest_review?.decision !== "approve") {
        event.preventDefault();
        void cur.decide(cur.selected, "approve", "Checked against the original document");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const select = useCallback((id: string) => setSelectedId(id), [setSelectedId]);
  const handleShowPage = useCallback((next: number) => {
    setDocOpen(true);
    showPage(next);
  }, [showPage]);
  const handleCloseDoc = useCallback(() => setDocOpen(false), []);
  const selectedRef = useRef(ws.selected);
  selectedRef.current = ws.selected;
  const handleDecide = useCallback(
    (decision: Parameters<typeof decide>[1], reason: string) =>
      selectedRef.current ? decide(selectedRef.current, decision, reason) : Promise.resolve(false),
    [decide],
  );
  const handleSave = useCallback(
    (changes: Parameters<typeof saveCorrection>[1], reason: string) =>
      selectedRef.current ? saveCorrection(selectedRef.current, changes, reason) : Promise.resolve(false),
    [saveCorrection],
  );

  if (ws.loading && !ws.bundle) {
    return (
      <div className="flex items-center justify-center py-24 text-[13px] text-dark-200">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-[#606beb]" /> Loading articles…
      </div>
    );
  }
  if (ws.error || !ws.bundle) {
    return <p className="m-6 rounded-lg bg-[#FEF2F2] px-4 py-3 text-[13px] text-[#B54A45]">{ws.error ?? "Could not load the review"}</p>;
  }

  const bundle = ws.bundle;
  if (!bundle.reviewSet) {
    return (
      <div className="px-6 py-16 text-center">
        <p className="text-[14px] font-medium text-[#1a1a1a]">No articles were saved for review from this run</p>
        <p className="mx-auto mt-1 max-w-md text-[12.5px] text-dark-200">
          This version was prepared before review sets existed. Re-run structure extraction to load its articles here.
        </p>
        {ws.actionError && <p className="mt-3 text-[12px] text-[#B54A45]">{ws.actionError}</p>}
        <button type="button" className="vlt-btn-primary mt-5" disabled={ws.busy} onClick={() => void ws.rerunExtraction()}>
          <RotateCcw className="h-3.5 w-3.5" /> Re-run extraction
        </button>
      </div>
    );
  }

  const columns = docOpen ? "264px minmax(0,1fr) minmax(0,1.3fr)" : "264px minmax(0,1fr)";

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] lg:[grid-template-columns:var(--kb-columns)]"
        style={{ "--kb-columns": columns } as CSSProperties}>
        <ArticleOutline
          provisions={ws.provisions}
          visible={ws.visible}
          selectedId={ws.selectedId}
          depth={ws.depth}
          filter={ws.filter}
          counts={ws.filterCounts}
          approved={bundle.counts.approved}
          causes={ws.causes}
          cause={ws.cause}
          query={ws.query}
          onFilter={ws.setFilter}
          onCause={ws.setCause}
          onQuery={ws.setQuery}
          onSelect={select}
        />
        {ws.selected ? (
          <ArticleEditor
            provision={ws.selected}
            references={ws.referencesFor(ws.selected)}
            byDraftId={ws.byDraftId}
            locked={ws.locked}
            busy={ws.busy}
            actionError={ws.actionError}
            documentOpen={docOpen}
            onShowPage={handleShowPage}
            onSelect={select}
            onDecide={handleDecide}
            onSave={handleSave}
            onDecideLink={ws.decideLink}
            onFixLink={ws.fixLink}
            onAddLink={ws.addLink}
          />
        ) : (
          <p className="px-6 py-16 text-center text-[13px] text-dark-200">Select an article to review it.</p>
        )}
        {docOpen && (
          <DocumentPane
            authToken={authToken}
            sourceId={sourceId}
            versionId={versionId}
            pdfUrl={ws.pdfUrl ?? bundle.pdfUrl}
            page={page}
            onClose={handleCloseDoc}
          />
        )}
      </div>

      {bundle.lock ? (
        <LockedBanner lock={bundle.lock} publication={bundle.publication ?? null} busy={ws.busy} error={ws.actionError}
          onExport={() => void ws.exportBaseline()} onPublish={(confirm) => void ws.publish(confirm)} />
      ) : (
        <ReviewBar counts={bundle.counts} cleanCount={ws.cleanCandidates.length} undecidedCount={ws.undecidedSummary.total}
          flagged={ws.filterCounts.flagged} pendingLinks={ws.pendingLinks} busy={ws.busy}
          onDetails={() => setShowRuns(true)} onApproveClean={() => setDialog("clean")}
          onApproveAll={() => { setAllNote(""); ws.clearActionError(); setDialog("all"); }}
          onLock={() => { setLockNote(""); setOfficialText(false); setDialog("lock"); }} />
      )}

      <RunDetails open={showRuns} bundle={bundle} profile={ws.profile} documentIssues={ws.documentIssues} byDraftId={ws.byDraftId} locked={ws.locked}
        busy={ws.busy} onClose={() => setShowRuns(false)} onRerun={() => { setShowRuns(false); setDialog("rerun"); }} />

      <ConfirmDialog open={dialog === "clean"} overline="Bulk approval" title={`Approve ${ws.cleanCandidates.length} clean articles?`}
        confirmLabel="Approve all" busy={ws.busy}
        onClose={() => setDialog(null)}
        onConfirm={() => void ws.approveClean("Bulk approved: unedited, no problem flagged by any automatic check").then((ok) => ok && setDialog(null))}>
        These articles are unreviewed, unedited, and no automatic check flagged anything on them, not even a
        minor point. Each one is approved at its current revision with a note saying it was bulk-approved.
        Flagged articles are not included here; use "Approve all" for those. You can still change any of them before
        locking.
      </ConfirmDialog>

      <ConfirmDialog open={dialog === "all"} overline="Bulk approval, flagged included"
        title={`Approve all ${ws.undecidedSummary.total} undecided articles?`}
        confirmLabel="Approve all" busy={ws.busy} disabled={!allNote.trim()}
        onClose={() => setDialog(null)}
        onConfirm={() => void ws.approveAll(allNote).then((ok) => ok && setDialog(null))}>
        <p>
          This approves every article nobody has decided on yet, at its current revision
          {ws.undecidedSummary.serious > 0 && <>, including <span className="font-semibold text-[#B54A45]">
            {ws.undecidedSummary.serious} with serious problems</span></>}
          {ws.undecidedSummary.otherFlagged > 0 && <>, {ws.undecidedSummary.otherFlagged} with other flags</>}
          {ws.undecidedSummary.edited > 0 && <>, {ws.undecidedSummary.edited} you edited</>}
          {ws.undecidedSummary.reopened > 0 && <> and {ws.undecidedSummary.reopened} reopened by the latest run</>}.
          The flags stay on each article, so they remain visible and in the audit trail.
        </p>
        {ws.undecidedSummary.heldBack > 0 && (
          <p className="mt-2">{ws.undecidedSummary.heldBack} article{ws.undecidedSummary.heldBack === 1 ? "" : "s"} you
            rejected or sent back for changes {ws.undecidedSummary.heldBack === 1 ? "is" : "are"} left as they are.</p>
        )}
        {ws.pendingLinks > 0 && (
          <p className="mt-2">Links are not included: {ws.pendingLinks} link{ws.pendingLinks === 1 ? "" : "s"} still
            need their own decision before you can lock.</p>
        )}
        <textarea className="vlt-input mt-4 min-h-20" maxLength={3500}
          placeholder="What did you check? Saved with every approval (required)"
          value={allNote} onChange={(event) => setAllNote(event.target.value)} />
        {ws.actionError && <p className="mt-2 text-[12px] text-[#B54A45]">{ws.actionError}</p>}
      </ConfirmDialog>

      <ConfirmDialog open={dialog === "lock"} overline="Final step" title="Lock this baseline?"
        confirmLabel="Lock baseline" busy={ws.busy}
        onClose={() => setDialog(null)}
        onConfirm={() => void ws.lock(lockNote, officialText).then((ok) => ok && setDialog(null))}>
        <p>
          All <span className="font-semibold text-[#1a1a1a]">{bundle.counts.total}</span> articles are approved
          {bundle.counts.edited ? `, ${bundle.counts.edited} with your corrections` : ""}. Locking freezes these exact
          revisions and their approved links as the baseline for this version. It can't be undone — later changes
          need a new version.
        </p>
        <label className="mt-4 flex items-start gap-2.5 rounded-lg border border-[rgba(16,24,40,0.08)] px-3 py-2.5 text-[12.5px] text-[#344054]">
          <input type="checkbox" className="mt-0.5" checked={officialText} onChange={(event) => setOfficialText(event.target.checked)} />
          <span>
            <span className="font-medium text-[#1a1a1a]">This PDF is the official published text.</span>{" "}
            Needed to make it searchable for the analysis, drafting and Ask AI agents. Without it, the baseline is
            locked but stays out of search until you confirm.
          </span>
        </label>
        <textarea className="vlt-input mt-4 min-h-[80px]" placeholder="Note for the audit trail (optional)"
          value={lockNote} onChange={(event) => setLockNote(event.target.value)} />
        {ws.actionError && <p className="mt-2 text-[12px] text-[#B54A45]">{ws.actionError}</p>}
      </ConfirmDialog>

      <ConfirmDialog open={dialog === "rerun"} overline="Extraction" title="Re-run structure extraction?"
        confirmLabel="Re-run" busy={ws.busy}
        onClose={() => setDialog(null)}
        onConfirm={() => void ws.rerunExtraction().then((ok) => ok && setDialog(null))}>
        The article structure is extracted again from the saved text. Articles that come out identical keep their
        reviews; anything that changes needs reviewing again.
        {ws.actionError && <p className="mt-2 text-[12px] text-[#B54A45]">{ws.actionError}</p>}
      </ConfirmDialog>
    </div>
  );
}

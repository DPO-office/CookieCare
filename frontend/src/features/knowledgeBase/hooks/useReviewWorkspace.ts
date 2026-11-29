import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchArtifact, fetchLock, fetchReadUrl, fetchReviewBundle, lockVersion, replayStructure, reviseProvision,
  submitProvisionReviews,
} from "../api/kbApi";
import { flagsOf, hasBlocking } from "../flags";
import type {
  ArticleFilter, ArticleIssue, DocumentProfile, DraftRelationship, ProvisionChanges, ReconstructionArtifact,
  ReviewBundle, ReviewCounts, ReviewDecision, ReviewProvision, ValidationReport,
} from "../types";

export function provisionTitle(provision: ReviewProvision): string {
  return provision.original_label || provision.citation?.label || provision.kind;
}

export function isApproved(provision: ReviewProvision): boolean {
  return provision.latest_review?.decision === "approve";
}

export function isEdited(provision: ReviewProvision): boolean {
  return Number(provision.revision) > Number(provision.original_revision);
}

/** Something an automatic check raised that nobody has approved yet. */
export function isFlagged(provision: ReviewProvision): boolean {
  return !isApproved(provision) && (flagsOf(provision).length > 0 || provision.reconstruction_status !== "complete");
}

/** Mirrors backend `countReviews` so local optimistic updates stay 100% consistent without refetching the whole bundle. */
function countReviews(rows: ReviewProvision[]): ReviewCounts {
  const counts: ReviewCounts = {
    total: rows.length,
    approved: 0,
    rejected: 0,
    changesRequested: 0,
    unreviewed: 0,
    needsReview: 0,
    edited: 0,
  };
  for (const row of rows) {
    const decision = row.latest_review?.decision;
    if (decision === "approve") counts.approved++;
    else if (decision === "reject") counts.rejected++;
    else if (decision === "request_changes") counts.changesRequested++;
    else counts.unreviewed++;
    if (row.reconstruction_status !== "complete") counts.needsReview++;
    if (Number(row.revision) > Number(row.original_revision)) counts.edited++;
  }
  return counts;
}

const EMPTY_REFS: Array<DraftRelationship & { targets: ReviewProvision[]; limitedRules: ReviewProvision[] }> = [];

/** Loads one version's review set and drives every reviewer action against exact revisions. */
export function useReviewWorkspace(authToken: string, sourceId: string, versionId: string,
  onPhaseChange?: () => void) {
  const [bundle, setBundle] = useState<ReviewBundle | null>(null);
  const [validation, setValidation] = useState<ValidationReport | null>(null);
  const [relationships, setRelationships] = useState<DraftRelationship[]>([]);
  const [profile, setProfile] = useState<DocumentProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilterState] = useState<ArticleFilter>("all");
  /** Within "Flagged": one kind of problem at a time. */
  const [cause, setCause] = useState<string | null>(null);
  const setFilter = useCallback((next: ArticleFilter) => { setFilterState(next); setCause(null); }, []);
  const [query, setQuery] = useState("");
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const pdfFetchedAt = useRef(0);

  const reload = useCallback(async (signal?: AbortSignal) => {
    const next = await fetchReviewBundle(authToken, sourceId, versionId, signal);
    setBundle(next);
    setPdfUrl(next.pdfUrl);
    pdfFetchedAt.current = Date.now();
    setSelectedId(current => current && next.provisions.some(p => p.id === current)
      ? current : next.provisions[0]?.id ?? null);
    return next;
  }, [authToken, sourceId, versionId]);

  useEffect(() => {
    if (!authToken) return;
    const controller = new AbortController();
    setLoading(true);
    reload(controller.signal)
      .then(async next => {
        const set = next.reviewSet;
        if (!set) return;
        // Artifacts are optional context; the review still works without them.
        const [report, draft] = await Promise.all([
          fetchArtifact<ValidationReport>(authToken, set.jobId, set.validationArtifactId, controller.signal).catch(() => null),
          fetchArtifact<ReconstructionArtifact>(authToken, set.jobId, set.reconstructionArtifactId, controller.signal).catch(() => null),
        ]);
        if (controller.signal.aborted) return;
        setValidation(report);
        setRelationships(draft?.relationships ?? []);
        setProfile(draft?.profile ?? null);
      })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load the review"); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [authToken, reload]);

  /** Signed PDF links last five minutes; renew before the viewer navigates on a stale one. */
  const ensureFreshPdfUrl = useCallback(async () => {
    if (Date.now() - pdfFetchedAt.current < 4 * 60_000) return;
    try {
      setPdfUrl(await fetchReadUrl(authToken, sourceId, versionId));
      pdfFetchedAt.current = Date.now();
    } catch { /* keep the old link; the viewer shows its own error */ }
  }, [authToken, sourceId, versionId]);

  const provisions = useMemo(() => bundle?.provisions ?? [], [bundle]);
  const locked = Boolean(bundle?.lock);

  const byId = useMemo(() => new Map(provisions.map(p => [p.id, p])), [provisions]);
  const byDraftId = useMemo(() => new Map(provisions.map(p => [p.draft_provision_id, p])), [provisions]);

  // Validation findings about one article are already among its review flags; only whole-document ones remain.
  const documentIssues = useMemo<ArticleIssue[]>(() => {
    const issues = validation?.issues ?? [];
    if (!issues.length) return [];
    const draftIds = [...byDraftId.keys()];
    return issues.filter(issue => {
      if (issue.provisionId || issue.relationshipId) return false;
      const hexMatches = issue.detail.match(/\b[a-f0-9]{32,64}\b/gi);
      if (hexMatches?.some(id => byDraftId.has(id) || byDraftId.has(id.toLowerCase()))) return false;
      return !draftIds.some(id => id.length < 32 && issue.detail.includes(id));
    });
  }, [validation, byDraftId]);

  const filterCounts = useMemo<Record<ArticleFilter, number>>(() => ({ all: provisions.length,
    flagged: provisions.filter(isFlagged).length, edited: provisions.filter(isEdited).length,
    approved: provisions.filter(isApproved).length }), [provisions]);

  /** The kinds of problem still open, most common first, for narrowing "Flagged". */
  const causes = useMemo(() => {
    const counts = new Map<string, { code: string; severity: "blocking" | "advisory"; count: number }>();
    for (const provision of provisions) {
      if (!isFlagged(provision)) continue;
      const flags = flagsOf(provision);
      const seen = new Set<string>();
      for (const flag of flags) {
        if (seen.has(flag.code)) continue;
        seen.add(flag.code);
        const entry = counts.get(flag.code) ?? { code: flag.code, severity: flag.severity, count: 0 };
        if (flag.severity === "blocking") entry.severity = "blocking";
        entry.count++;
        counts.set(flag.code, entry);
      }
    }
    return [...counts.values()].sort((a, b) => Number(b.severity === "blocking") - Number(a.severity === "blocking") || b.count - a.count);
  }, [provisions]);

  // Pre-index references by sourceProvisionId once so selecting an article is O(1) with a stable array reference.
  const referencesBySource = useMemo(() => {
    const map = new Map<string, Array<DraftRelationship & { targets: ReviewProvision[]; limitedRules: ReviewProvision[] }>>();
    for (const r of relationships) {
      if (!r.sourceProvisionId) continue;
      const entry = {
        ...r,
        targets: r.targetProvisionIds.map(id => byDraftId.get(id)).filter((p): p is ReviewProvision => Boolean(p)),
        limitedRules: (r.semanticEffect?.limitedRuleIds ?? [])
          .map(id => byDraftId.get(id))
          .filter((p): p is ReviewProvision => Boolean(p)),
      };
      const list = map.get(r.sourceProvisionId);
      if (list) list.push(entry);
      else map.set(r.sourceProvisionId, [entry]);
    }
    return map;
  }, [relationships, byDraftId]);

  const referencesFor = useCallback(
    (provision: ReviewProvision) => referencesBySource.get(provision.draft_provision_id) ?? EMPTY_REFS,
    [referencesBySource],
  );

  const depth = useMemo(() => {
    const result = new Map<string, number>();
    for (const provision of provisions) {
      let level = 0;
      let parent = provision.parent_id;
      const seen = new Set<string>();
      while (parent && byId.has(parent) && !seen.has(parent) && level < 8) {
        seen.add(parent); level++; parent = byId.get(parent)!.parent_id;
      }
      result.set(provision.id, level);
    }
    return result;
  }, [provisions, byId]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const shown = provisions.filter(p => {
      if (filter === "flagged" && (!isFlagged(p) || (cause && !flagsOf(p).some(f => f.code === cause)))) return false;
      if (filter === "edited" && !isEdited(p)) return false;
      if (filter === "approved" && !isApproved(p)) return false;
      return !needle || provisionTitle(p).toLowerCase().includes(needle) || p.text.toLowerCase().includes(needle);
    });
    // Serious problems first; otherwise the document's own order.
    return filter === "flagged" ? [...shown].sort((a, b) => Number(hasBlocking(b)) - Number(hasBlocking(a))) : shown;
  }, [provisions, filter, cause, query]);

  const selected = selectedId ? (byId.get(selectedId) ?? null) : null;

  const move = useCallback((step: 1 | -1) => {
    if (!visible.length) return;
    const index = visible.findIndex(p => p.id === selectedId);
    const next = visible[Math.min(Math.max(index + step, 0), visible.length - 1)] ?? visible[0];
    if (next) setSelectedId(next.id);
  }, [visible, selectedId]);

  const runWithReload = useCallback(async <T,>(action: () => Promise<T>): Promise<T | null> => {
    setBusy(true);
    setActionError(null);
    try { const result = await action(); await reload(); return result; }
    catch (cause) { setActionError(cause instanceof Error ? cause.message : "Action failed"); return null; }
    finally { setBusy(false); }
  }, [reload]);

  const runLocal = useCallback(async <T,>(
    action: () => Promise<T>,
    applyLocal: (result: T, prev: ReviewProvision[]) => ReviewProvision[],
  ): Promise<T | null> => {
    setBusy(true);
    setActionError(null);
    try {
      const result = await action();
      setBundle(prev => {
        if (!prev) return prev;
        const nextProvisions = applyLocal(result, prev.provisions);
        return { ...prev, provisions: nextProvisions, counts: countReviews(nextProvisions) };
      });
      return result;
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Action failed");
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  /** Review the current revision, patch local state directly (no full bundle refetch), then advance. */
  const decide = useCallback(async (provision: ReviewProvision, decision: ReviewDecision, reason: string) => {
    const done = await runLocal(
      () => submitProvisionReviews(authToken, { decision, reason,
        items: [{ targetId: provision.id, revision: provision.revision, revisionHash: provision.content_hash }] }),
      (result, prev) => prev.map(p => (p.id === provision.id ? {
        ...p,
        reopened: false,
        latest_review: {
          id: `local-${provision.id}-${result.reviewedAt}`,
          decision,
          reason,
          reviewedAt: result.reviewedAt,
          reviewerUserId: p.latest_review?.reviewerUserId ?? "",
        },
      } : p)),
    );
    if (done && decision === "approve") {
      const index = visible.findIndex(p => p.id === provision.id);
      const next = [...visible.slice(index + 1), ...visible.slice(0, index)].find(p => !isApproved(p) && p.id !== provision.id);
      if (next) setSelectedId(next.id);
    }
    return Boolean(done);
  }, [authToken, runLocal, visible]);

  const saveCorrection = useCallback(async (provision: ReviewProvision, changes: ProvisionChanges, reason: string) =>
    Boolean(await runLocal(
      () => reviseProvision(authToken, provision.id, {
        basedOnRevision: provision.revision, expectedHash: provision.content_hash, changes, reason }),
      (result, prev) => prev.map(p => (p.id === provision.id ? {
        ...p,
        revision: result.revision,
        content_hash: result.contentHash,
        text: changes.text !== undefined ? changes.text : p.text,
        kind: changes.kind !== undefined ? changes.kind : p.kind,
        original_label: changes.originalLabel !== undefined ? changes.originalLabel : p.original_label,
        latest_review: null,
        reopened: false,
      } : p)),
    )),
  [authToken, runLocal]);

  /** Unchanged, unreviewed articles the extractor marked complete and raised no flag on, not even an advisory one. */
  const cleanCandidates = useMemo(() => provisions.filter(p => !p.latest_review && !isEdited(p) &&
    p.reconstruction_status === "complete" && !flagsOf(p).length), [provisions]);

  const approveClean = useCallback(async (reason: string) => {
    if (!cleanCandidates.length) return false;
    const ids = new Set(cleanCandidates.map(p => p.id));
    return Boolean(await runLocal(
      () => submitProvisionReviews(authToken, { decision: "approve", reason,
        items: cleanCandidates.map(p => ({ targetId: p.id, revision: p.revision, revisionHash: p.content_hash })) }),
      (result, prev) => prev.map(p => (ids.has(p.id) ? {
        ...p,
        reopened: false,
        latest_review: {
          id: `local-${p.id}-${result.reviewedAt}`,
          decision: "approve",
          reason,
          reviewedAt: result.reviewedAt,
          reviewerUserId: "",
        },
      } : p)),
    ));
  }, [authToken, cleanCandidates, runLocal]);

  const lock = useCallback(async (note: string) => {
    const done = await runWithReload(() => lockVersion(authToken, sourceId, versionId, note));
    if (done) onPhaseChange?.();
    return Boolean(done);
  }, [authToken, onPhaseChange, runWithReload, sourceId, versionId]);

  const rerunExtraction = useCallback(async () => {
    const done = await runWithReload(() => replayStructure(authToken, sourceId, versionId));
    if (done) onPhaseChange?.();
    return Boolean(done);
  }, [authToken, onPhaseChange, runWithReload, sourceId, versionId]);

  /** Locked baseline as a self-contained JSON file: manifest plus the exact approved text. */
  const exportBaseline = useCallback(async () => {
    const lockInfo = await runWithReload(() => fetchLock(authToken, sourceId, versionId));
    if (!lockInfo || !bundle) return;
    const file = {
      sourceId, sourceVersionId: versionId, lockId: lockInfo.id, manifestHash: lockInfo.manifestHash,
      lockedAt: lockInfo.lockedAt, lockedBy: lockInfo.lockedBy, note: lockInfo.note,
      provisions: lockInfo.manifest.map(entry => {
        const provision = byId.get(entry.provisionId);
        return { ...entry, citation: provision?.citation ?? null, parentId: provision?.parent_id ?? null,
          pages: provision?.pages ?? [], text: provision?.text ?? null };
      }),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
    const link = Object.assign(window.document.createElement("a"), { href: url, download: `${sourceId}-baseline.json` });
    link.click();
    URL.revokeObjectURL(url);
  }, [authToken, bundle, byId, runWithReload, sourceId, versionId]);

  return {
    bundle, pdfUrl, ensureFreshPdfUrl, provisions, visible, selected, selectedId, setSelectedId, filter, setFilter, query, setQuery,
    filterCounts, causes, cause, setCause,
    loading, error, busy, actionError, clearActionError: () => setActionError(null), locked,
    documentIssues, profile, byDraftId, referencesFor, depth, move, decide, saveCorrection,
    cleanCandidates, approveClean, lock, rerunExtraction, exportBaseline,
  };
}

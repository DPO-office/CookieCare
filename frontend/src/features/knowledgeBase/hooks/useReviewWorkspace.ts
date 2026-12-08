import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createRelation, fetchArtifact, fetchLock, fetchReadUrl, fetchReviewBundle, lockVersion, publishVersion,
  replayStructure, reviseProvision, reviseRelation, submitProvisionReviews, submitRelationReviews,
} from "../api/kbApi";
import { flagsOf, hasBlocking } from "../flags";
import type {
  ArticleFilter, ArticleIssue, DocumentProfile, DraftRelationship, LinkDecisionReason, LinkState, ProvisionChanges,
  ReconstructionArtifact, RelationCreateInput, RelationFixChanges, ReviewBundle, ReviewCounts, ReviewDecision,
  ReviewFlag, ReviewProvision, ReviewRelation, ValidationReport,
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

/** A link as the reviewer sees it: the extracted or manually added mention, its stored edges and their state. */
export type ReviewReference = DraftRelationship & {
  targets: ReviewProvision[]; limitedRules: ReviewProvision[];
  edges: ReviewRelation[]; linkState: LinkState; decisionReason: LinkDecisionReason | null;
  /** The stored kind once a reviewer corrected it, otherwise the extracted one. */
  displayType: string;
  isManual: boolean;
  isCorrected: boolean;
};

const TARGET_PROBLEM_CODES = new Set([
  "unresolved_target", "ambiguous_target", "empty_reference",
  "unresolved_reference", "broken_reference", "missing_reference_target", "ambiguous_reference",
]);

function effectiveLinkFlags(flags: ReviewFlag[], corrected: boolean, resolvedOrExternal: boolean): ReviewFlag[] {
  if (!corrected || !resolvedOrExternal) return flags;
  return flags.filter(flag => !TARGET_PROBLEM_CODES.has(flag.code));
}

function dedupeProvisions(items: ReviewProvision[]): ReviewProvision[] {
  const seen = new Set<string>();
  return items.filter(item => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

const EMPTY_REFS: ReviewReference[] = [];
/** The bulk review endpoint's per-request ceiling. */
const BULK_REVIEW_LIMIT = 2000;

function linkStateOf(edges: ReviewRelation[]): LinkState {
  if (!edges.length) return "unstored";
  const decision = (edge: ReviewRelation) => edge.latest_review?.decision;
  if (edges.some(edge => decision(edge) === "request_changes" ||
    (edge.decision_reason !== null && decision(edge) !== "approve" && decision(edge) !== "reject"))) return "needs_decision";
  if (edges.every(edge => decision(edge) === "reject")) return "dismissed";
  if (edges.some(edge => decision(edge) === "approve")) return "approved";
  return "accepted";
}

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

  const filterCountsBase = useMemo(() => ({ all: provisions.length, edited: provisions.filter(isEdited).length,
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

  const edgesByDraft = useMemo(() => {
    const map = new Map<string, ReviewRelation[]>();
    for (const edge of bundle?.relations ?? []) map.set(edge.draft_relationship_id, [...(map.get(edge.draft_relationship_id) ?? []), edge]);
    return map;
  }, [bundle]);

  // Pre-index references by database provision.id once so extracted AND manually added links work uniformly.
  const referencesBySource = useMemo(() => {
    const map = new Map<string, ReviewReference[]>();
    const push = (sourceId: string, entry: ReviewReference) => {
      const list = map.get(sourceId);
      if (list) list.push(entry);
      else map.set(sourceId, [entry]);
    };
    const seenDraftIds = new Set<string>();

    for (const r of relationships) {
      const edges = edgesByDraft.get(r.id) ?? [];
      const sourceId = (r.sourceProvisionId ? byDraftId.get(r.sourceProvisionId)?.id : undefined)
        ?? edges[0]?.source_provision_id;
      if (!sourceId) continue;
      seenDraftIds.add(r.id);
      const activeEdges = edges.filter(edge => edge.latest_review?.decision !== "reject");
      const displayEdges = activeEdges.length ? activeEdges : edges;
      const isManual = edges.length > 0 && edges.every(edge => (edge.detected_by ?? []).includes("reviewer"));
      const hasAddedOrRemoved = activeEdges.length !== edges.length ||
        (!isManual && edges.some(edge => (edge.detected_by ?? []).includes("reviewer")));
      const corrected = edges.some(edge => Number(edge.revision) > Number(edge.original_revision)) || hasAddedOrRemoved;
      const firstEdge = displayEdges[0] ?? edges[0];
      const targets = corrected
        ? dedupeProvisions(displayEdges.flatMap(edge => edge.target_provision_id ? [byId.get(edge.target_provision_id)] : [])
          .filter((p): p is ReviewProvision => Boolean(p)))
        : dedupeProvisions(r.targetProvisionIds.map(id => byDraftId.get(id)).filter((p): p is ReviewProvision => Boolean(p)));
      const status = (corrected && firstEdge ? firstEdge.status : r.status) as DraftRelationship["status"];
      const resolvedOrExternal = targets.length > 0 || status === "external_unavailable";
      const rawFlags = firstEdge?.review_flags?.length ? firstEdge.review_flags : (r.reviewFlags ?? []);
      const entry: ReviewReference = {
        ...r,
        exactMention: corrected && firstEdge ? firstEdge.exact_mention : r.exactMention,
        status,
        externalTarget: corrected && firstEdge ? (firstEdge.external_target ?? null) : (r.externalTarget ?? null),
        semanticCondition: corrected && firstEdge ? (firstEdge.condition_text ?? null) : (r.semanticCondition ?? null),
        reviewFlags: effectiveLinkFlags(rawFlags, corrected, resolvedOrExternal),
        targets,
        limitedRules: (r.semanticEffect?.limitedRuleIds ?? [])
          .map(id => byDraftId.get(id))
          .filter((p): p is ReviewProvision => Boolean(p)),
        edges, linkState: linkStateOf(edges),
        decisionReason: displayEdges.find(edge => edge.decision_reason)?.decision_reason ?? null,
        displayType: corrected && firstEdge ? firstEdge.kind : r.relationType,
        isManual,
        isCorrected: corrected,
      };
      push(sourceId, entry);
    }

    // Include DB-only relations (manually added by reviewers, or when the static reconstruction artifact is absent).
    for (const [draftId, edges] of edgesByDraft) {
      if (seenDraftIds.has(draftId) || !edges.length) continue;
      const activeEdges = edges.filter(edge => edge.latest_review?.decision !== "reject");
      const displayEdges = activeEdges.length ? activeEdges : edges;
      const first = displayEdges[0] ?? edges[0]!;
      const isManual = edges.every(edge => (edge.detected_by ?? []).includes("reviewer"));
      const corrected = edges.some(edge => Number(edge.revision) > Number(edge.original_revision)) ||
        activeEdges.length !== edges.length;
      const targets = dedupeProvisions(displayEdges.flatMap(edge => edge.target_provision_id ? [byId.get(edge.target_provision_id)] : [])
        .filter((p): p is ReviewProvision => Boolean(p)));
      const status = first.status as DraftRelationship["status"];
      const resolvedOrExternal = targets.length > 0 || status === "external_unavailable";
      const entry: ReviewReference = {
        id: draftId,
        sourceProvisionId: byId.get(first.source_provision_id)?.draft_provision_id ?? first.source_provision_id,
        targetProvisionIds: targets.map(t => t.draft_provision_id),
        exactMention: first.exact_mention,
        status,
        relationType: first.reference_type ?? first.kind,
        targetHint: first.target_hint ?? null,
        externalTarget: first.external_target ?? null,
        semanticCondition: first.condition_text ?? null,
        reviewFlags: effectiveLinkFlags(first.review_flags ?? [], corrected, resolvedOrExternal),
        targets,
        limitedRules: [],
        edges,
        linkState: linkStateOf(edges),
        decisionReason: displayEdges.find(edge => edge.decision_reason)?.decision_reason ?? null,
        displayType: corrected ? first.kind : (first.reference_type ?? first.kind),
        isManual,
        isCorrected: corrected,
      };
      push(first.source_provision_id, entry);
    }

    return map;
  }, [relationships, byDraftId, byId, edgesByDraft]);

  /** Articles whose links still need a decision before the lock; they show among the flagged ones. */
  const linkPendingSources = useMemo(() => new Set([...referencesBySource].flatMap(([sourceId, refs]) =>
    refs.some(ref => ref.linkState === "needs_decision") ? [sourceId] : [])), [referencesBySource]);
  const pendingLinks = useMemo(() => [...referencesBySource.values()].flat()
    .filter(ref => ref.linkState === "needs_decision").length, [referencesBySource]);
  const needsLook = useCallback((p: ReviewProvision) => isFlagged(p) || linkPendingSources.has(p.id),
    [linkPendingSources]);

  const referencesFor = useCallback(
    (provision: ReviewProvision) => referencesBySource.get(provision.id) ?? EMPTY_REFS,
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

  const filterCounts = useMemo<Record<ArticleFilter, number>>(() => ({ ...filterCountsBase,
    flagged: provisions.filter(needsLook).length }), [filterCountsBase, provisions, needsLook]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const shown = provisions.filter(p => {
      if (filter === "flagged" && (!needsLook(p) || (cause && !flagsOf(p).some(f => f.code === cause)))) return false;
      if (filter === "edited" && !isEdited(p)) return false;
      if (filter === "approved" && !isApproved(p)) return false;
      return !needle || provisionTitle(p).toLowerCase().includes(needle) || p.text.toLowerCase().includes(needle);
    });
    // Serious problems first; otherwise the document's own order.
    return filter === "flagged" ? [...shown].sort((a, b) => Number(hasBlocking(b)) - Number(hasBlocking(a))) : shown;
  }, [provisions, filter, cause, query, needsLook]);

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
    catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Action failed");
      // Always re-sync with the server on error so a partial write or stale hash never leaves the UI stuck.
      await reload().catch(() => undefined);
      return null;
    }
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

  /**
   * Every article nobody has decided on yet: flagged, edited and reopened ones included. Articles a reviewer
   * rejected or sent back for changes are a human decision and are never overridden in bulk.
   */
  const undecided = useMemo(() => provisions.filter(p => !p.latest_review), [provisions]);
  const undecidedSummary = useMemo(() => ({
    total: undecided.length,
    serious: undecided.filter(hasBlocking).length,
    otherFlagged: undecided.filter(p => !hasBlocking(p) && isFlagged(p)).length,
    edited: undecided.filter(isEdited).length,
    reopened: undecided.filter(p => p.reopened).length,
    heldBack: provisions.filter(p => p.latest_review && p.latest_review.decision !== "approve").length,
  }), [provisions, undecided]);

  /** Approves exact revisions in batches the bulk endpoint accepts, then reloads so the view matches the server. */
  const approveMany = useCallback(async (targets: ReviewProvision[], reason: string) => {
    if (!targets.length) return false;
    return Boolean(await runWithReload(async () => {
      for (let start = 0; start < targets.length; start += BULK_REVIEW_LIMIT) {
        await submitProvisionReviews(authToken, { decision: "approve", reason,
          items: targets.slice(start, start + BULK_REVIEW_LIMIT)
            .map(p => ({ targetId: p.id, revision: p.revision, revisionHash: p.content_hash })) });
      }
      return true;
    }));
  }, [authToken, runWithReload]);

  const approveClean = useCallback((reason: string) => approveMany(cleanCandidates, reason),
    [approveMany, cleanCandidates]);

  /** The reviewer's note is required and goes on every review, so the audit trail says what was checked. */
  const approveAll = useCallback((note: string) => {
    const checked = note.trim();
    if (!checked) return Promise.resolve(false);
    return approveMany(undecided, `Bulk approved all undecided articles, flagged ones included. Checked: ${checked}`);
  }, [approveMany, undecided]);

  const lock = useCallback(async (note: string, confirmOfficialText: boolean) => {
    const done = await runWithReload(() => lockVersion(authToken, sourceId, versionId, note, confirmOfficialText));
    if (done) onPhaseChange?.();
    if (done?.publicationError) setActionError(`Locked, but indexing did not start: ${done.publicationError}`);
    return Boolean(done);
  }, [authToken, onPhaseChange, runWithReload, sourceId, versionId]);

  /** Merge hydrated server relation rows into local bundle state without refetching the entire 6MB bundle. */
  const mergeRelations = useCallback((upserts: ReviewRelation[], decisions: Array<{
    ids: Set<string>; decision: "approve" | "reject"; reason: string; reviewedAt: string;
    reviews?: Array<{ id: string; targetId: string; reviewedAt: string }>;
  }> = []) => {
    setBundle(prev => {
      if (!prev) return prev;
      const byRelationId = new Map(prev.relations.map(r => [r.id, r]));
      for (const row of upserts) byRelationId.set(row.id, row);
      for (const d of decisions) {
        const reviewByTarget = new Map((d.reviews ?? []).map(r => [r.targetId, r]));
        for (const id of d.ids) {
          const existing = byRelationId.get(id);
          if (!existing) continue;
          const recorded = reviewByTarget.get(id);
          byRelationId.set(id, {
            ...existing,
            latest_review: {
              id: recorded?.id ?? `local-${id}-${d.reviewedAt}`,
              decision: d.decision,
              reason: d.reason,
              reviewedAt: recorded?.reviewedAt ?? d.reviewedAt,
            },
          });
        }
      }
      return { ...prev, relations: [...byRelationId.values()] };
    });
  }, []);

  const runRelationAction = useCallback(async (work: () => Promise<{
    upserts: ReviewRelation[];
    decisions?: Array<{
      ids: Set<string>; decision: "approve" | "reject"; reason: string; reviewedAt: string;
      reviews?: Array<{ id: string; targetId: string; reviewedAt: string }>;
    }>;
    needsReload?: boolean;
  } | null>): Promise<boolean> => {
    setBusy(true);
    setActionError(null);
    try {
      const result = await work();
      if (!result) return false;
      if (result.needsReload) await reload();
      else mergeRelations(result.upserts, result.decisions ?? []);
      return true;
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Action failed");
      // Always re-sync with the server on error so a partial write or stale hash never leaves the UI stuck.
      await reload().catch(() => undefined);
      return false;
    } finally {
      setBusy(false);
    }
  }, [mergeRelations, reload]);

  /** Approve or dismiss stored edges of one link (patches local state directly — no full bundle reload). */
  const decideLink = useCallback(async (reference: ReviewReference, decision: "approve" | "reject", reason: string) =>
    runRelationAction(async () => {
      const active = reference.edges.filter(edge => edge.latest_review?.decision !== "reject");
      const targets = decision === "approve" && reference.linkState !== "dismissed" && active.length
        ? active : reference.edges;
      if (!targets.length) return null;
      const result = await submitRelationReviews(authToken, {
        decision, reason,
        items: targets.map(edge => ({ targetId: edge.id, revision: edge.revision, revisionHash: edge.content_hash })),
      });
      return {
        upserts: [],
        decisions: [{
          ids: new Set(targets.map(e => e.id)),
          decision, reason, reviewedAt: result.reviewedAt, reviews: result.reviews,
        }],
      };
    }),
  [authToken, runRelationAction]);

  /**
   * Reconcile a link's metadata and full target list (0, 1, or many targets): reuses existing edges where possible,
   * adds extra target edges into the same link group, and rejects removed target edges. Patches local bundle state
   * directly from the server responses so Save & approve finishes in ~300–500ms instead of reloading the full bundle.
   */
  const fixLink = useCallback(async (reference: ReviewReference, change: RelationFixChanges,
    reason: string) => runRelationAction(async () => {
    const allEdges = reference.edges;
    if (!allEdges.length) return null;
    const activeEdges = allEdges.filter(edge => edge.latest_review?.decision !== "reject");
    const baseEdge = activeEdges[0] ?? allEdges[0]!;
    const metaDiff = (edge: ReviewRelation): RelationFixChanges => {
      const payload: RelationFixChanges = {};
      if (change.kind !== undefined && change.kind !== edge.kind) payload.kind = change.kind;
      if (change.exactMention !== undefined && change.exactMention !== edge.exact_mention) {
        payload.exactMention = change.exactMention;
      }
      if (change.conditionText !== undefined && change.conditionText !== (edge.condition_text ?? null)) {
        payload.conditionText = change.conditionText;
      }
      return payload;
    };

    const upserts: ReviewRelation[] = [];
    const decisions: Array<{
      ids: Set<string>; decision: "approve" | "reject"; reason: string; reviewedAt: string;
      reviews?: Array<{ id: string; targetId: string; reviewedAt: string }>;
    }> = [];
    let needsReload = false;

    const doRevise = async (edge: ReviewRelation, payload: RelationFixChanges) => {
      const res = await reviseRelation(authToken, edge.id, {
        revision: edge.revision, revisionHash: edge.content_hash, reason, ...payload,
      });
      if (res.relation) upserts.push(res.relation);
      else needsReload = true;
    };

    const doBatchDecision = async (edges: ReviewRelation[], decision: "approve" | "reject", decisionReason: string) => {
      if (!edges.length) return;
      const res = await submitRelationReviews(authToken, {
        decision, reason: decisionReason,
        items: edges.map(edge => ({ targetId: edge.id, revision: edge.revision, revisionHash: edge.content_hash })),
      });
      decisions.push({
        ids: new Set(edges.map(e => e.id)),
        decision, reason: decisionReason, reviewedAt: res.reviewedAt, reviews: res.reviews,
      });
    };

    const desiredTargets = change.targetProvisionIds !== undefined
      ? [...new Set(change.targetProvisionIds)]
      : change.targetProvisionId !== undefined
        ? (change.targetProvisionId ? [change.targetProvisionId] : [])
        : undefined;

    if (desiredTargets === undefined) {
      const edgesToEdit = activeEdges.length ? activeEdges : allEdges;
      const toRevise: Array<{ edge: ReviewRelation; payload: RelationFixChanges }> = [];
      const toApprove: ReviewRelation[] = [];
      for (const edge of edgesToEdit) {
        const payload = metaDiff(edge);
        if (change.externalTarget !== undefined && edge.target_provision_id === null) {
          payload.externalTarget = change.externalTarget;
        }
        if (Object.keys(payload).length > 0) {
          if (change.approve) payload.approve = true;
          toRevise.push({ edge, payload });
        } else if (change.approve && edge.latest_review?.decision !== "approve") {
          toApprove.push(edge);
        }
      }
      await Promise.all([
        ...toRevise.map(({ edge, payload }) => doRevise(edge, payload)),
        doBatchDecision(toApprove, "approve", reason),
      ]);
      return { upserts, decisions, needsReload };
    }

    // External / outside-document mode (0 internal targets): keep one primary edge and reject any extras.
    if (desiredTargets.length === 0) {
      const primary = activeEdges[0] ?? allEdges[0]!;
      const payload = metaDiff(primary);
      if (primary.target_provision_id !== null) payload.targetProvisionId = null;
      if (change.externalTarget !== undefined) payload.externalTarget = change.externalTarget;
      const ops: Promise<unknown>[] = [];
      if (Object.keys(payload).length > 0) {
        if (change.approve) payload.approve = true;
        ops.push(doRevise(primary, payload));
      } else if (primary.latest_review?.decision === "reject" ||
        (change.approve && primary.latest_review?.decision !== "approve")) {
        ops.push(doBatchDecision([primary], "approve", reason));
      }
      const extras = activeEdges.filter(edge => edge.id !== primary.id);
      if (extras.length) ops.push(doBatchDecision(extras, "reject", "Target removed during link edit"));
      await Promise.all(ops);
      return { upserts, decisions, needsReload };
    }

    // Multi-target / single-target internal mode: match existing edges first, reuse spare edges, create new ones.
    const matchedIds = new Set<string>();
    const unmatchedTargets: string[] = [];
    const toRevise: Array<{ edge: ReviewRelation; payload: RelationFixChanges }> = [];
    const toApprove: ReviewRelation[] = [];

    for (const targetId of desiredTargets) {
      const existing = activeEdges.find(e => e.target_provision_id === targetId && !matchedIds.has(e.id))
        ?? allEdges.find(e => e.target_provision_id === targetId && !matchedIds.has(e.id));
      if (!existing) { unmatchedTargets.push(targetId); continue; }
      matchedIds.add(existing.id);
      const payload = metaDiff(existing);
      if (Object.keys(payload).length > 0) {
        if (change.approve) payload.approve = true;
        toRevise.push({ edge: existing, payload });
      } else if (existing.latest_review?.decision === "reject" ||
        (change.approve && existing.latest_review?.decision !== "approve")) {
        toApprove.push(existing);
      }
    }

    const reusable = activeEdges.filter(edge => !matchedIds.has(edge.id));
    const pairCount = Math.min(reusable.length, unmatchedTargets.length);
    for (let i = 0; i < pairCount; i++) {
      const edge = reusable[i]!;
      const targetId = unmatchedTargets[i]!;
      const payload: RelationFixChanges = { ...metaDiff(edge), targetProvisionId: targetId };
      if (change.approve) payload.approve = true;
      toRevise.push({ edge, payload });
    }

    const extraTargets = unmatchedTargets.slice(pairCount);
    const toRemove = reusable.slice(pairCount);

    await Promise.all([
      ...toRevise.map(({ edge, payload }) => doRevise(edge, payload)),
      doBatchDecision(toApprove, "approve", reason),
      extraTargets.length
        ? createRelation(authToken, sourceId, versionId, {
          sourceProvisionId: baseEdge.source_provision_id,
          draftRelationshipId: baseEdge.draft_relationship_id,
          kind: change.kind ?? baseEdge.kind,
          exactMention: change.exactMention ?? baseEdge.exact_mention,
          targetProvisionIds: extraTargets,
          conditionText: change.conditionText !== undefined ? change.conditionText : (baseEdge.condition_text ?? null),
          approve: Boolean(change.approve),
          reason,
        }).then(res => {
          if (res.relations?.length) upserts.push(...res.relations);
          else needsReload = true;
        })
        : Promise.resolve(),
      doBatchDecision(toRemove, "reject", "Target removed during link edit"),
    ]);

    return { upserts, decisions, needsReload };
  }), [authToken, runRelationAction, sourceId, versionId]);

  /** Manually add a missing relation to the current review set (patches local state directly). */
  const addLink = useCallback(async (input: RelationCreateInput) =>
    runRelationAction(async () => {
      const res = await createRelation(authToken, sourceId, versionId, input);
      return { upserts: res.relations ?? [], needsReload: !res.relations?.length };
    }),
  [authToken, runRelationAction, sourceId, versionId]);

  const publish = useCallback(async (confirmOfficialText: boolean) =>
    Boolean(await runWithReload(() => publishVersion(authToken, sourceId, versionId, confirmOfficialText))),
  [authToken, runWithReload, sourceId, versionId]);

  // While the locked baseline is being indexed, check back until it is live or fails.
  const publicationState = bundle?.publication?.state;
  const publicationJob = bundle?.publication?.jobStatus;
  useEffect(() => {
    if (publicationState !== "building" || publicationJob === "failed" || publicationJob === "cancelled") return;
    const timer = window.setInterval(() => { void reload().catch(() => undefined); }, 4000);
    return () => window.clearInterval(timer);
  }, [publicationState, publicationJob, reload]);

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
    cleanCandidates, approveClean, undecidedSummary, approveAll, lock, rerunExtraction, exportBaseline,
    pendingLinks, decideLink, fixLink, addLink, publish,
  };
}

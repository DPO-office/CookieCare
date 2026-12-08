export type IngestionPhase = "processing" | "review" | "locked" | "failed" | "unsupported";
export type StageStatus = "pending" | "running" | "done" | "failed";

export interface ReviewCounts {
  total: number;
  approved: number;
  rejected: number;
  changesRequested: number;
  unreviewed: number;
  needsReview: number;
  edited: number;
}

export interface KbSourceSummary {
  sourceId: string;
  title: string;
  instrumentId: string;
  issuer: string | null;
  jurisdiction: string | null;
  visibility: string;
  versionId: string;
  uploadRevision: number;
  fileName: string;
  pageCount: number | null;
  uploadedAt: string;
  uploadedBy: string | null;
  supportStatus: string;
  phase: IngestionPhase;
  updatedAt: string;
  errorMessage: string | null;
  reviewSetId: string | null;
  reviewCounts: ReviewCounts | null;
}

export interface IngestionStage {
  id: string;
  label: string;
  status: StageStatus;
  errorMessage: string | null;
}

export interface IngestionProgress {
  sourceVersionId: string;
  supportStatus: string;
  phase: IngestionPhase;
  percent: number;
  stages: IngestionStage[];
  sections: { done: number; total: number | null } | null;
  /** Every unit the outline planned to read, in order, with where it stands. */
  sectionMap?: Array<{ address: string[]; status: "queued" | "reading" | "done" }> | null;
  /** When the upload's processing began and when preparation finished. */
  startedAt?: string | null;
  finishedAt?: string | null;
  /** What was saved for review, once it is. */
  summary?: { articles: number; needsReview: number } | null;
  message: string | null;
  intakeJobId: string | null;
  prepareJobId: string | null;
  reviewSetId: string | null;
  document: {
    title: string;
    instrumentId: string;
    jurisdiction: string | null;
    fileName: string;
    uploadRevision: number;
    pageCount: number | null;
  };
}

export interface UploadDetails {
  title: string;
  instrumentId: string;
  jurisdiction: string;
  issuer: string;
  language: string;
  enactedOn: string;
  effectiveFrom: string;
  effectiveUntil: string;
}

export type UploadStep = "idle" | "hashing" | "preparing" | "uploading" | "finalizing" | "done";

export type SourceTab = "all" | "processing" | "review" | "locked" | "attention";

export type ReviewDecision = "approve" | "reject" | "request_changes";

export interface ReviewProvision {
  id: string;
  revision: number;
  kind: string;
  original_label: string | null;
  text: string;
  citation: { instrumentId?: string; path?: string[]; label?: string } | null;
  parent_id: string | null;
  reconstruction_status: string;
  content_hash: string;
  ordinal: number;
  draft_provision_id: string;
  original_revision: number;
  original_text: string;
  original_kind: string;
  original_label_at_extraction: string | null;
  pages: number[] | null;
  latest_review: { id: string; decision: ReviewDecision; reason: string; reviewedAt: string; reviewerUserId: string } | null;
  /** An earlier review no longer counts: a later extraction found a new blocking problem. */
  reopened?: boolean;
  /** Problems the extraction found, as it found them; edge problems are repeated on their source article. */
  review_flags?: ReviewFlag[];
}

/** A reason to look at an article or link. Blocking: text, placement or meaning may be wrong. */
export interface ReviewFlag {
  code: string;
  severity: "blocking" | "advisory";
  message: string;
  evidence?: { start: number; end: number; text: string };
  /** Set when the flag belongs to a link from this article. */
  relationshipId?: string;
}

export interface BaselineLock {
  id: string;
  manifestHash: string;
  provisionCount: number;
  /** Approved links frozen with the articles (0 for locks made before links were stored). */
  relationCount?: number;
  note: string | null;
  lockedAt: string;
  lockedBy: string;
  reviewSetId: string;
}

export interface ReviewBundle {
  sourceVersionId: string;
  pdfUrl: string;
  preparation: { id: string; status: string } | null;
  structureRuns: Array<{ id: string; provider: string; model: string; durationMs: number;
    replayedFromJobId: string | null; createdAt: string }>;
  reviewSet: { id: string; jobId: string; reconstructionArtifactId: string; validationArtifactId: string;
    provisionCount: number; skippedCount: number; createdAt: string } | null;
  lock: BaselineLock | null;
  counts: ReviewCounts;
  provisions: ReviewProvision[];
  /** Stored links (one row per target) with their review state; absent for runs saved before links were stored. */
  relations?: ReviewRelation[];
  publication?: PublicationStatus | null;
}

/** Why a link needs a person's decision before lock; null when its article's approval covers it. */
export type LinkDecisionReason = "flagged" | "legal_effect" | "corrected" | "source_edited";

export interface ExternalTargetHint {
  instrumentHint: string;
  provisionHint?: string | null;
}

export interface ReviewRelation {
  id: string;
  revision: number;
  original_revision: number;
  draft_relationship_id: string;
  kind: string;
  reference_type?: string | null;
  status: string;
  source_provision_id: string;
  target_provision_id: string | null;
  exact_mention: string;
  detected_by?: string[];
  target_hint?: string | null;
  external_target?: ExternalTargetHint | null;
  condition_text?: string | null;
  content_hash: string;
  review_flags: ReviewFlag[];
  has_blocking_flag: boolean;
  latest_review: { id: string; decision: ReviewDecision; reason: string; reviewedAt: string } | null;
  decision_reason: LinkDecisionReason | null;
}

export interface RelationFixChanges {
  kind?: string;
  targetProvisionId?: string | null;
  /** Full desired list of internal target provision IDs ([] means outside this document). */
  targetProvisionIds?: string[];
  exactMention?: string;
  conditionText?: string | null;
  externalTarget?: ExternalTargetHint | null;
  approve?: boolean;
}

export interface RelationCreateInput {
  sourceProvisionId: string;
  kind: string;
  exactMention: string;
  targetProvisionId?: string | null;
  targetProvisionIds?: string[];
  draftRelationshipId?: string;
  conditionText?: string | null;
  externalTarget?: ExternalTargetHint | null;
  approve?: boolean;
  reason: string;
}

/** needs_decision: blocks the lock. accepted: plain clean link, approved together with its article. */
export type LinkState = "needs_decision" | "approved" | "dismissed" | "accepted" | "unstored";

export interface PublicationStatus {
  publicationId: string;
  state: "building" | "active" | "withdrawn" | "superseded";
  entryCount: number;
  jobStatus: string | null;
  error: string | null;
  activatedAt: string | null;
}

export interface ValidationReport {
  status: string;
  issues: ArticleIssue[];
}

export interface DraftRelationship {
  id: string;
  sourceProvisionId: string | null;
  targetProvisionIds: string[];
  exactMention: string;
  status: "proposed" | "unresolved" | "ambiguous" | "external_unavailable";
  relationType: string;
  targetHint?: string | null;
  externalTarget?: ExternalTargetHint | null;
  semanticRole?: string;
  semanticCondition?: string | null;
  semanticStatus?: "proposed" | "needs_review" | "not_analyzed";
  /** For a carve-out: the rule it limits, for whom, and whether the direction holds. */
  semanticEffect?: { limitedRule: string | null; limitedRuleIds: string[]; limitedFor: string | null;
    direction: "agrees" | "reversed" | "unchecked" };
  reviewFlags?: ReviewFlag[];
}

/** What the outline read about the instrument, as reconstruction confirmed it. */
export interface DocumentProfile {
  instrumentName: string | null;
  selfNames: string[];
  /** Level word -> depth below a numbered unit, e.g. { subdivision: 1, paragraph: 2 }. */
  levels: Record<string, number>;
}

export interface ReconstructionArtifact {
  relationships: DraftRelationship[];
  profile?: DocumentProfile;
}

export interface ArticleIssue { code: string; detail: string; provisionId?: string; relationshipId?: string }

export type ArticleFilter = "all" | "flagged" | "edited" | "approved";

export interface ProvisionChanges { text?: string; kind?: string; originalLabel?: string | null }

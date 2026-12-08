import type { SourceTab, UploadDetails, UploadStep } from "./types";

/** Matches MAX_PDF_BYTES on the backend (25 MiB). */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export const PROGRESS_POLL_MS = 3000;
export const LIST_POLL_MS = 8000;

export const SOURCE_TABS: { id: SourceTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "processing", label: "Processing" },
  { id: "review", label: "Needs review" },
  { id: "locked", label: "Locked" },
  { id: "attention", label: "Needs attention" },
];

export const EMPTY_UPLOAD_DETAILS: UploadDetails = {
  title: "",
  instrumentId: "",
  jurisdiction: "",
  issuer: "",
  language: "en",
  enactedOn: "",
  effectiveFrom: "",
  effectiveUntil: "",
};

export const UPLOAD_STEP_LABELS: Record<UploadStep, string> = {
  idle: "",
  hashing: "Checking file",
  preparing: "Preparing upload",
  uploading: "Uploading document",
  finalizing: "Starting ingestion",
  done: "Uploaded",
};

export const VERSION_STEPS = [
  { id: "processing", label: "Processing" },
  { id: "review", label: "Review" },
  { id: "locked", label: "Locked" },
] as const;

/** Kinds a correction can set; mirrors the backend structure vocabulary (extraction/outline.ts). */
export const PROVISION_KINDS = [
  "preamble", "recital", "part", "title", "chapter", "division", "section", "article", "rule",
  "subsection", "paragraph", "point", "subparagraph", "definition", "proviso", "explanation",
  "illustration", "schedule", "annex", "table", "table_row", "footnote", "unknown",
] as const;

export const ARTICLE_FILTERS: { id: import("./types").ArticleFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "flagged", label: "Flagged" },
  { id: "edited", label: "Edited" },
  { id: "approved", label: "Approved" },
];

export const DEFAULT_APPROVE_NOTE = "Checked against the original document";

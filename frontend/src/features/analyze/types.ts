import { LegalDocument } from "../../shared/types";

export interface FolderFile {
  id: string;
  title: string;
  selected: boolean;
}

export interface CustomFolder {
  id: string;
  name: string;
  filesCount: number;
  selected: boolean;
  expanded: boolean;
  files: FolderFile[];
}

export interface SavedDraft {
  id: string;
  title: string;
  selected: boolean;
  /** Surfaced from the backend to guard against selecting in-progress drafts. */
  draft_status?: string;
}

export type AnalysisTraceStepStatus = "running" | "done" | "warn";
export type AnalysisTraceStepStage = "documents" | "lead" | "compliance" | "verifier" | "writer" | "skill";

export interface AnalysisTraceStep {
  id: string;
  label: string;
  detail?: string;
  status: AnalysisTraceStepStatus;
  stage?: AnalysisTraceStepStage;
  at: string;
}

/** Suggested changes delivered with an answer: per document, how many, and the working copy for the editor. */
export interface RedlineDelivery {
  docId: string;
  docName: string;
  count: number;
  workingCopy: { fileId: string; title: string } | null;
}

/** The last time LORA wrote a document's suggested changes into the original file in Google Drive. */
export interface DriveWriteBackView {
  id: string;
  status: "applying" | "applied" | "failed" | "undoing" | "undone";
  mode: "edit" | "comment";
  fileName: string;
  fileKind: "docx" | "google_doc";
  appliedCount: number;
  skipped: Array<{ clauseRef: string; reason: string }>;
  error: string | null;
  webUrl: string | null;
  undoable: boolean;
  updatedAt: string;
}

/** Whether a document's suggested changes can be written into its original Drive file. */
export interface DriveWriteBackStatus {
  available: boolean;
  fileKind: "docx" | "google_doc" | null;
  reason: "not_from_drive" | "unsupported_file" | "not_connected" | "agent_unavailable" | null;
  latest: DriveWriteBackView | null;
}

export interface MessageAttachment {
  kind: "document" | "folder" | "skill";
  label: string;
  isPlaybook?: boolean;
}

export interface PendingExternalAction {
  id: string;
  sessionId: string;
  kind: "mcp" | "google-drive";
  connectionId: string | null;
  appName: string;
  toolName: string;
  operation: "create" | "edit" | "delete" | "write";
  destructive: boolean;
  summary: string;
  args: Record<string, unknown>;
  status: "pending" | "executed" | "rejected" | "failed";
  createdAt: string;
  resolvedAt?: string;
  resultText?: string;
  webUrl?: string | null;
  error?: string;
}

export interface Message {
  sender: "user" | "gemini";
  text: string;
  attachments?: MessageAttachment[];
  sources?: Array<{ title: string; citation: string }>;
  loading?: boolean;
  streaming?: boolean;
  traceSteps?: AnalysisTraceStep[];
  durationMs?: number;
  traceSummary?: string;
  /** Suggested changes made by this answer, and the session they belong to (for downloads). */
  redlines?: RedlineDelivery[];
  sessionId?: string;
  /** A skill run's audit trail (built by the server from recorded results), offered as a JSON download. */
  auditTrail?: { entries: unknown[] } & Record<string, unknown>;
  coverage?: AnalysisCoverage;
  citations?: EvidenceCitation[];
  /** The agent could not find a named file in Google Drive: show a "Pick from Google Drive" card with this search. */
  drivePick?: { query: string };
  /** External write/create/edit/delete proposals awaiting explicit user approval. */
  pendingActions?: PendingExternalAction[];
}

export interface AnalysisCoverage {
  documents: { docId: string; name: string; pages: number | null; read: string[]; checkedInFull: boolean; usedForCheck?: boolean }[];
  searches: { docName: string; terms: string[]; hits: number }[];
  rules: { against: string; count: number; unverified: boolean }[];
  /** Review standards the answer graded against; next-step buttons show only then. */
  standards?: string[];
  quotesVerified: number;
  side: string | null;
  notChecked: string[];
}

export interface EvidenceCitation {
  id: string;
  docId: string;
  docName: string;
  page: number | null;
  start: number;
  end: number;
  text: string;
  where: string;
}

export interface ReviewSettings {
  ourSide?: string | null;
  ourRole?: string | null;
  country?: string | null;
  strictness?: "lenient" | "standard" | "strict" | null;
  playbookDocId?: string | null;
}

export interface IntakeDocument {
  docId: string;
  name: string;
  pages: number | null;
  documentType: string | null;
  isPlaybook: boolean;
  parties: { name: string; roles: string[] }[];
  governingLaw: string | null;
  governingLawQuote: string | null;
  jurisdiction: string | null;
  flows: { description: string; quote: string }[];
  termAndExit: { description: string; quote: string }[];
  laws: string[];
  references: string[];
  links: { url: string; label: string }[];
  missing: { name: string; page: number | null }[];
  warnings: string[];
}

export interface ReviewContext {
  settings: ReviewSettings;
  intake: IntakeDocument[];
}

export interface InteractAnalyzeProps {
  /** @deprecated Read from AppContext */
  documents?: LegalDocument[];
  /** @deprecated Read from AppContext */
  activeDocument?: LegalDocument | null;
  /** @deprecated Read from AppContext */
  authToken?: string;
  /** @deprecated Read from AppContext */
  onRefresh?: () => Promise<void>;
  /** @deprecated Read from AppContext */
  onSelectDocument?: (doc: LegalDocument | null) => void;
}

/** "auto": the answer's writer picks the format from the content; the other two are an explicit user choice. */
export type AnswerStyle = "auto" | "narrative" | "tabular";
export type AnalysisDepth = "deep" | "lite";

/** Wire name for the API — same values as AnalysisDepth. */
export type ThinkingMode = AnalysisDepth;
export type PromptTab = "write" | "library" | "questions";
export type SidePanelType = "folder" | "upload";

export interface PendingUpload {
  id: string;
  file: File;
  relativePath?: string;
  status: "pending" | "uploading" | "processing" | "done" | "needs_review" | "error";
  error?: string;
  jobId?: string;
  fileId?: string;
  progress?: number;
  statusMessage?: string;
}

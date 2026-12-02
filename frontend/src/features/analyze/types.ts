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

export interface Message {
  sender: "user" | "gemini";
  text: string;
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

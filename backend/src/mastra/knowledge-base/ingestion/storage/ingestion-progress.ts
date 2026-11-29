/** Reviewer-facing view of the fixed intake + preparation pipeline, derived from kb_job_steps. */

export type StageStatus = "pending" | "running" | "done" | "failed";
export type IngestionPhase = "processing" | "review" | "locked" | "failed" | "unsupported";

export interface IngestionStageDefinition {
  id: string; label: string; job: "intake" | "prepare";
  /** kb_job_steps.stage that marks this stage complete. */
  step: string;
}

export const INGESTION_STAGES: readonly IngestionStageDefinition[] = [
  { id: "verify", label: "Verify file", job: "intake", step: "verify_original" },
  { id: "classify", label: "Classify document", job: "intake", step: "classify_intake" },
  { id: "extract", label: "Extract text", job: "prepare", step: "extract_docling" },
  { id: "map", label: "Map pages", job: "prepare", step: "record_extraction" },
  { id: "structure", label: "Extract structure", job: "prepare", step: "structure_candidate" },
  { id: "references", label: "Detect references", job: "prepare", step: "reference_detection" },
  { id: "reconstruct", label: "Reconstruct articles", job: "prepare", step: "reconstruct_source" },
  { id: "model", label: "Build document model", job: "prepare", step: "document_model" },
  { id: "validate", label: "Validate", job: "prepare", step: "validate_reconstruction" },
  { id: "persist", label: "Save for review", job: "prepare", step: "persist_review_candidates" },
];

export interface ProgressJob {
  id: string; status: string; attempts: number; maxAttempts: number;
  errorMessage: string | null; waitingReason: string | null;
}
export interface ProgressStep { jobId: string; stage: string; status: string; errorMessage: string | null }

export interface IngestionStage {
  id: string; label: string; status: StageStatus; errorMessage: string | null;
}
export interface IngestionProgress {
  phase: IngestionPhase;
  percent: number;
  stages: IngestionStage[];
  sections: { done: number; total: number | null } | null;
  message: string | null;
}

const SECTION_STEP = /^structure_section_\d+$/u;

/** A unit the outline planned to read, as the structure plan artifact lists it. */
export interface PlannedSection { step: string; address: string[] }
export type SectionStatus = "queued" | "reading" | "done";

/**
 * Where each planned unit stands, from the steps the structure provider checkpoints: done when its step completed
 * (or every part of a long unit did, with no call still open), reading once any call for it started.
 */
export function sectionStatuses(planned: PlannedSection[], steps: Array<{ stage: string; status: string }>):
  Array<{ address: string[]; status: SectionStatus }> {
  const completed = new Set(steps.filter(step => step.status === "completed").map(step => step.stage));
  const names = steps.map(step => step.stage);
  return planned.map(section => {
    const own = `structure_${section.step}`;
    const mine = names.filter(name => name.startsWith(`${own}_attempt_`) || name.startsWith(`${own}_part_`));
    const parts = mine.filter(name => /_part_\d+$/u.test(name));
    const open = mine.some(name => name.endsWith("_started") && !names.includes(name.replace(/_started$/u, "_result")));
    const done = completed.has(own) || (parts.length > 0 && parts.every(name => completed.has(name)) && !open);
    return { address: section.address, status: done ? "done" : mine.length ? "reading" : "queued" };
  });
}

export function countCompletedSections(steps: ProgressStep[], prepareJobId: string): number {
  return new Set(steps.filter(step => step.jobId === prepareJobId && step.status === "completed" &&
    SECTION_STEP.test(step.stage)).map(step => step.stage)).size;
}

export function deriveIngestionProgress(input: {
  supportStatus: string; intake: ProgressJob | null; preparation: ProgressJob | null;
  steps: ProgressStep[]; sectionTotal: number | null; hasReviewSet: boolean;
}): IngestionProgress {
  const { intake, preparation, steps } = input;
  const jobFor = (stage: IngestionStageDefinition) => stage.job === "intake" ? intake : preparation;
  const stepRow = (stage: IngestionStageDefinition) => {
    const job = jobFor(stage);
    return job ? steps.find(step => step.jobId === job.id && step.stage === stage.step) : undefined;
  };
  // A stage is done when its step completed, its job completed, or any later stage of the same
  // job completed (replays reuse earlier artifacts without writing those step rows again).
  const done = INGESTION_STAGES.map(stage => {
    if (jobFor(stage)?.status === "completed") return true;
    return stepRow(stage)?.status === "completed";
  });
  for (let index = done.length - 1; index > 0; index--) {
    if (done[index] && INGESTION_STAGES[index - 1]!.job === INGESTION_STAGES[index]!.job) done[index - 1] = true;
  }
  if (preparation && INGESTION_STAGES.some((stage, index) => stage.job === "prepare" && done[index])) {
    INGESTION_STAGES.forEach((stage, index) => { if (stage.job === "intake") done[index] = true; });
  }

  let activeAssigned = false;
  const stages = INGESTION_STAGES.map((stage, index): IngestionStage => {
    if (done[index]) return { id: stage.id, label: stage.label, status: "done", errorMessage: null };
    const job = jobFor(stage);
    const row = stepRow(stage);
    if (!activeAssigned && job) {
      if (["failed", "cancelled"].includes(job.status)) {
        activeAssigned = true;
        return { id: stage.id, label: stage.label, status: "failed",
          errorMessage: row?.errorMessage ?? job.errorMessage ??
            (job.status === "cancelled" ? "Processing was cancelled" : "Processing failed") };
      }
      if (["running", "waiting"].includes(job.status) || (job.status === "queued" && job.attempts > 0)) {
        activeAssigned = true;
        return { id: stage.id, label: stage.label, status: "running", errorMessage: null };
      }
    }
    return { id: stage.id, label: stage.label, status: "pending", errorMessage: null };
  });

  const sections = preparation ? { done: countCompletedSections(steps, preparation.id), total: input.sectionTotal } : null;
  const structureIndex = INGESTION_STAGES.findIndex(stage => stage.id === "structure");
  let completed = stages.filter(stage => stage.status === "done").length;
  if (stages[structureIndex]?.status === "running" && sections?.total) {
    completed += Math.min(sections.done / sections.total, 0.95);
  }
  const percent = Math.round((completed / stages.length) * 100);

  // Intake only queues preparation for documents the pilot can read; otherwise nothing follows.
  const unsupported = intake?.status === "completed" && !preparation;
  const jobFailed = (job: ProgressJob | null) => !!job && ["failed", "cancelled"].includes(job.status);
  const failed = stages.some(stage => stage.status === "failed") || jobFailed(preparation) || jobFailed(intake);
  const phase: IngestionPhase = failed ? "failed"
    : preparation?.status === "completed" ? "review"
      : unsupported ? "unsupported"
        : "processing";
  const running = stages.find(stage => stage.status === "running");
  const activeJob = running ? jobFor(INGESTION_STAGES.find(stage => stage.id === running.id)!) : null;
  const failedJob = jobFailed(preparation) ? preparation : jobFailed(intake) ? intake : null;
  const message = phase === "failed" && failedJob && !stages.some(stage => stage.status === "failed")
    ? failedJob.errorMessage ?? "Processing failed after its last step"
    : phase === "unsupported"
    ? (input.supportStatus === "unreadable"
      ? "The document has no readable text layer. Upload a text-based PDF or DOCX."
      : "This document is not supported by the ingestion pilot yet (readable English text is required).")
    : activeJob?.waitingReason
      ?? (activeJob && activeJob.status === "queued" && activeJob.attempts > 0
        ? `Retrying (attempt ${activeJob.attempts + 1} of ${activeJob.maxAttempts})` : null)
      ?? (phase === "review" && !input.hasReviewSet
        ? "Prepared before review sets existed; replay structure extraction to review it here." : null);
  return { phase, percent: phase === "review" ? 100 : percent, stages, sections, message };
}

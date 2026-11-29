import assert from "node:assert/strict";
import { test } from "node:test";
import { INGESTION_STAGES, deriveIngestionProgress, sectionStatuses } from "../storage/ingestion-progress.js";

test("each planned section shows queued, reading or done from the steps the structure calls checkpoint", () => {
  const planned = ["section_001", "section_002", "section_003", "section_004", "section_005"]
    .map((step, i) => ({ step, address: [`Section ${i + 1}`] }));
  // Stage names as a real DPDPA job wrote them.
  const steps = [
    { stage: "structure_section_001_attempt_1_started", status: "completed" },
    { stage: "structure_section_001_attempt_1_result", status: "completed" },
    { stage: "structure_section_001", status: "completed" },
    { stage: "structure_section_002_attempt_1_started", status: "completed" },
    { stage: "structure_section_004_part_1_attempt_1_started", status: "completed" },
    { stage: "structure_section_004_part_1_attempt_1_result", status: "completed" },
    { stage: "structure_section_004_part_1", status: "completed" },
    { stage: "structure_section_004_part_2_attempt_1_started", status: "completed" },
    { stage: "structure_section_004_part_2_attempt_1_result", status: "completed" },
    { stage: "structure_section_004_part_2", status: "completed" },
    // A mention check of another unit is not this unit's call.
    { stage: "structure_section_005_mentions_attempt_1_started", status: "completed" },
  ];
  assert.deepEqual(sectionStatuses(planned, steps).map(s => s.status), ["done", "reading", "queued", "done", "queued"]);
  const open = [...steps, { stage: "structure_section_004_part_3_attempt_1_started", status: "completed" }];
  assert.equal(sectionStatuses(planned, open)[3]!.status, "reading", "a long unit is done only when no part is still being read");
});

test("a job that fails after its last listed stage shows as failed with its error, not as 100% done", () => {
  const job = (id: string, status: string, errorMessage: string | null = null) =>
    ({ id, status, attempts: 3, maxAttempts: 3, errorMessage, waitingReason: null });
  const steps = INGESTION_STAGES.map(stage => ({ jobId: stage.job === "intake" ? "i" : "p", stage: stage.step,
    status: "completed", errorMessage: null }));
  const progress = deriveIngestionProgress({ supportStatus: "review_required", intake: job("i", "completed"),
    preparation: job("p", "failed", "Ingestion step record-structure-provider-run-v1 failed: lease"), steps,
    sectionTotal: 46, hasReviewSet: true });
  assert.equal(progress.phase, "failed");
  assert.match(progress.message ?? "", /record-structure-provider-run-v1/u);
});

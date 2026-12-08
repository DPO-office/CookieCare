import { cancelJob } from "../services/jobs/cancellation.js";
import { Router } from "express";
import { authenticateToken } from "../middleware/auth.js";
import { getJobs, getJobById, streamJobs } from "../controllers/jobs.js";

const router = Router();

// Re-enforcing authentication.
// The issue was likely not 'redundancy' but how it was applied or handled.
// authenticateToken correctly handles query.token for SSE.
router.get("/", authenticateToken, getJobs);
router.get("/stream", authenticateToken, streamJobs);
router.get("/sse", authenticateToken, streamJobs); // Alias for frontend compatibility
router.get("/:id", authenticateToken, getJobById);
// Stop a running analysis: its work so far is kept and the answer says it was stopped.
router.post("/:id/cancel", authenticateToken, (req, res) => {
  const stopped = cancelJob(String(req.params.id), req.user!.id);
  res.status(stopped ? 200 : 404).json(stopped ? { success: true } : { error: "No running job to stop" });
});

export default router;

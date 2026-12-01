import { Request, Response } from "express";
import { addJobToQueue } from "../../../services/jobQueue.js";
import { AnalysisRequestSchema, ResumeAskRequestSchema } from "./schema.js";
import { withTransaction } from "../../../utils/dbUtils.js";
import type { AnalysisState } from "../models/analysis-state.js";
import { analysisSessionSnapshot } from "../../../mastra/analysis/app/analysis-turn.js";
import { analysisServices } from "../../../mastra/analysis/app/services.js";

export const analyzePacController = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = AnalysisRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid request payload",
        details: parsed.error.flatten(),
      });
      return;
    }

    const job = await addJobToQueue(req.user!.id, "analysis_pac", {
      ...parsed.data,
      intent: "CREATE",
    });
    res.status(202).json({ success: true, job_id: job.id });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const resumeAskController = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = ResumeAskRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid resume payload",
        details: parsed.error.flatten(),
      });
      return;
    }

    const job = await addJobToQueue(req.user!.id, "analysis_pac", {
      intent: "RESUME_ASK",
      sessionId: parsed.data.sessionId,
      answers: parsed.data.answers,
    });
    res.status(202).json({ success: true, job_id: job.id });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

export const getSessionController = async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = String(req.params.sessionId || "");
    if (!sessionId) {
      res.status(400).json({ error: "sessionId required" });
      return;
    }

    const userId = req.user!.id;
    const userRole = req.user!.role ?? "USER";

    // Sessions of the Mastra lead agent (ANALYSIS_ENGINE=mastra) live in its own store.
    if (sessionId.startsWith("sess-")) {
      const snapshot = await analysisSessionSnapshot((await analysisServices()).store, userId, sessionId);
      if (!snapshot) {
        res.status(404).json({ error: "No analysis session found" });
        return;
      }
      res.json(snapshot);
      return;
    }

    // Enforce ownership: the session must belong to a job owned by this user.
    const rows = await withTransaction(userId, userRole, async (client) => {
      const { rows } = await client.query(
        `SELECT asl.state_snapshot_json
         FROM analysis_state_ledger asl
         JOIN jobs j ON j.result->>'sessionId' = asl.session_id
         WHERE asl.session_id = $1
           AND j.user_id = current_setting('app.current_user_id', true)
         ORDER BY asl.version DESC
         LIMIT 1`,
        [sessionId]
      );
      return rows;
    });

    if (!rows.length) {
      res.status(404).json({ error: "No analysis session found" });
      return;
    }

    const snapshot = rows[0].state_snapshot_json as AnalysisState;
    res.json({
      success: true,
      sessionId,
      findings: snapshot.findings ?? [],
      renderedOutput: snapshot.renderedOutput,
      declineMessage: snapshot.declineMessage,
      conversation: snapshot.conversation,
      agent: snapshot.agent,
      critique: snapshot.critique,
    });
  } catch (err: any) {
    // Table may not exist yet — return clear error
    res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/analysis/history
 * Returns the user's past analysis sessions (CREATE runs only), newest first.
 */
export const getHistoryController = async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.id;
    const userRole = req.user!.role ?? "USER";
    const limit = Math.min(Number(req.query.limit) || 50, 100);

    const rows = await withTransaction(userId, userRole, async (client) => {
      const { rows } = await client.query(
        `SELECT
           j.id                                AS job_id,
           j.status,
           j.created_at,
           j.payload->>'instruction'           AS instruction,
           j.result->>'sessionId'              AS session_id,
           j.result->>'renderedOutput'         AS rendered_output
         FROM jobs j
         WHERE j.user_id = current_setting('app.current_user_id', true)
           AND j.type    = 'analysis_pac'
           AND (j.payload->>'intent' = 'CREATE' OR j.payload->>'intent' IS NULL)
           AND j.status IN ('completed', 'failed')
         ORDER BY j.created_at DESC
         LIMIT $1`,
        [Math.min(limit * 4, 200)]
      );
      return rows;
    });

    // Collapse multi-turn follow-up jobs of the same session into one conversation entry
    // (keeping the latest timestamp/output, and the opening prompt as the title).
    const grouped = new Map<string, {
      jobId: string;
      sessionId: string | null;
      title: string;
      status: string;
      createdAt: any;
      renderedOutput: string | null;
    }>();
    for (const row of rows as any[]) {
      const key = row.session_id ? String(row.session_id) : String(row.job_id);
      const title = row.instruction
        ? String(row.instruction).replace(/\n[\s\S]*/g, "").slice(0, 120).trim()
        : "Untitled analysis";
      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, {
          jobId: row.job_id,
          sessionId: row.session_id ?? null,
          title,
          status: row.status,
          createdAt: row.created_at,
          renderedOutput: row.rendered_output ?? null,
        });
      } else if (title && title !== "Untitled analysis") {
        // Older rows arrive later (ORDER BY created_at DESC), so updating title preserves the opening prompt.
        existing.title = title;
      }
    }
    const history = [...grouped.values()].slice(0, limit);

    res.json({ success: true, history });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

/**
 * DELETE /api/analysis/history/:jobId
 * Hard-deletes a history entry. Only the owning user can delete their own job.
 */
export const deleteHistoryController = async (req: Request, res: Response): Promise<void> => {
  try {
    const jobId = String(req.params.jobId || "");
    if (!jobId) {
      res.status(400).json({ error: "jobId required" });
      return;
    }

    const userId = req.user!.id;
    const userRole = req.user!.role ?? "USER";

    await withTransaction(userId, userRole, async (client) => {
      await client.query(
        `DELETE FROM jobs
         WHERE id = $1
           AND type = 'analysis_pac'`,
        [jobId]
      );
    });

    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

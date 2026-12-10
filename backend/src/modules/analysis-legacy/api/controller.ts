import { Request, Response } from "express";
import { addJobToQueue } from "../../../services/jobQueue.js";
import { AnalysisRequestSchema, AnalysisSettingsSchema, ResumeAskRequestSchema } from "./schema.js";
import { withTransaction } from "../../../utils/dbUtils.js";
import type { AnalysisState } from "../models/analysis-state.js";
import { analysisSectionLookup, analysisSessionSnapshot, analysisSourcePassage } from "../../../mastra/analysis/app/analysis-turn.js";
import { analysisServices } from "../../../mastra/analysis/app/services.js";
import { applyRedlines, renderDocx, renderHtml, renderMarkdown } from "../../../mastra/analysis/utils/redline.js";
import { connectors, isConnectorError } from "../../../platform/connectors/index.js";
import { analysisWriteBack } from "../../../services/connectors/analysis-write-back.js";
import { DocxEditError } from "../../../services/documents/write-back/docx-tracked.js";
import { WriteBackBusyError } from "../../../services/documents/write-back/store.js";
import { WriteBackError } from "../../../services/documents/write-back/write-back.js";
import {
  finishLockedAction,
  getResolvedAction,
  releaseActionLock,
  tryLockAction,
  type PendingExternalAction,
} from "../../../mastra/analysis/tools/pending-actions.js";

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

export const updateSessionSettingsController = async (req: Request, res: Response): Promise<void> => {
  const patch = AnalysisSettingsSchema.safeParse(req.body);
  if (!patch.success || !Object.keys(patch.data).length) {
    res.status(400).json({ error: "Provide at least one valid review setting." });
    return;
  }
  try {
    const sessionId = String(req.params.sessionId);
    const { store } = await analysisServices();
    if (await store.sessionOwner(sessionId) !== req.user!.id) {
      res.status(404).json({ error: "No analysis session found" });
      return;
    }
    const playbookId = patch.data.playbookDocId;
    if (playbookId && !(await store.getDocument(sessionId, playbookId))) {
      res.status(400).json({ error: "The playbook must be a document in this analysis session." });
      return;
    }
    const settings = await store.saveSessionSettings(sessionId, { ...patch.data, setBy: "user", updatedAt: new Date().toISOString() });
    res.json({ settings });
  } catch {
    res.status(500).json({ error: "Could not save review settings." });
  }
};

export const getSourceTextController = async (req: Request, res: Response): Promise<void> => {
  const start = Number(req.query.start);
  const end = Number(req.query.end);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end - start > 25_000) {
    res.status(400).json({ error: "Invalid source range." });
    return;
  }
  try {
    const sessionId = String(req.params.sessionId);
    const { store } = await analysisServices();
    const passage = await analysisSourcePassage(store, req.user!.id, sessionId, String(req.params.docId), start, end);
    if (!passage) {
      res.status(404).json({ error: "Source passage is unavailable." });
      return;
    }
    res.set("Cache-Control", "private, no-store");
    res.json(passage);
  } catch {
    res.status(500).json({ error: "Could not load the source passage." });
  }
};

export const getSectionLookupController = async (req: Request, res: Response): Promise<void> => {
  const ref = typeof req.query.ref === "string" ? req.query.ref.trim() : "";
  if (!ref || ref.length > 100) {
    res.status(400).json({ error: "Invalid section reference." });
    return;
  }
  try {
    const sessionId = String(req.params.sessionId);
    const { store } = await analysisServices();
    const citation = await analysisSectionLookup(store, req.user!.id, sessionId, ref);
    if (!citation) {
      res.status(404).json({ error: "Section not found." });
      return;
    }
    res.set("Cache-Control", "private, no-store");
    res.json(citation);
  } catch {
    res.status(500).json({ error: "Could not look up section." });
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
           left(split_part(j.payload->>'instruction', chr(10), 1), 120) AS instruction,
           j.result->>'title'                  AS title,
           j.result->>'sessionId'              AS session_id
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
    // (keeping the latest timestamp/status, and preferring the AI-generated title from the opening turn).
    const grouped = new Map<string, {
      jobId: string;
      sessionId: string | null;
      title: string;
      hasGeneratedTitle: boolean;
      status: string;
      createdAt: any;
    }>();
    for (const row of rows as any[]) {
      const key = row.session_id ? String(row.session_id) : String(row.job_id);
      const generatedTitle = typeof row.title === "string" ? row.title.trim().slice(0, 120) : "";
      const fallbackTitle = row.instruction
        ? String(row.instruction).replace(/\n[\s\S]*/g, "").slice(0, 120).trim()
        : "Untitled analysis";
      const title = generatedTitle || fallbackTitle;
      const existing = grouped.get(key);
      if (!existing) {
        grouped.set(key, {
          jobId: row.job_id,
          sessionId: row.session_id ?? null,
          title,
          hasGeneratedTitle: Boolean(generatedTitle),
          status: row.status,
          createdAt: row.created_at,
        });
      } else if (generatedTitle) {
        existing.title = generatedTitle;
        existing.hasGeneratedTitle = true;
      } else if (!existing.hasGeneratedTitle && fallbackTitle && fallbackTitle !== "Untitled analysis") {
        // Older rows arrive later (ORDER BY created_at DESC), so updating title preserves the opening prompt.
        existing.title = fallbackTitle;
      }
    }
    const history = [...grouped.values()]
      .slice(0, limit)
      .map(({ hasGeneratedTitle: _ignored, ...item }) => item);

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

/**
 * GET /api/analysis/session/:sessionId/redlines/:docId?format=docx|html|md
 * The marked-up document, built from the original text and the suggested changes still proposed. Only the session's
 * owner can download it. DOCX carries real tracked changes; HTML shows deletions red and insertions green.
 */
export const downloadRedlineController = async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = String(req.params.sessionId || "");
    const docId = String(req.params.docId || "");
    const format = String(req.query.format || "docx");
    if (!["docx", "html", "md"].includes(format)) { res.status(400).json({ error: "format must be docx, html or md" }); return; }
    const { store } = await analysisServices();
    if (await store.sessionOwner(sessionId) !== req.user!.id) { res.status(404).json({ error: "Not found" }); return; }
    const doc = await store.getDocument(sessionId, docId);
    const changes = (await store.listRedlines(sessionId, docId)).filter(r => r.status === "proposed");
    if (!doc || !changes.length) { res.status(404).json({ error: "No suggested changes for this document" }); return; }
    const segments = applyRedlines(doc.text, changes);
    const base = `${doc.name.replace(/\.[a-z0-9]{2,5}$/i, "")} - suggested changes`;
    const safe = base.replace(/[^\w .()-]+/g, "_").slice(0, 120);
    if (format === "docx") {
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      res.setHeader("Content-Disposition", `attachment; filename="${safe}.docx"`);
      res.send(await renderDocx(base, segments));
    } else if (format === "html") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${safe}.html"`);
      res.send(renderHtml(base, segments));
    } else {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${safe}.md"`);
      res.send(renderMarkdown(segments));
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * POST /api/analysis/session/:sessionId/redlines/:docId/save-to-drive
 * Uploads the tracked-changes DOCX to the user's connected Google Drive (default: converted to an editable Google Doc).
 */
export const saveRedlineToDriveController = async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = String(req.params.sessionId || "");
    const docId = String(req.params.docId || "");
    const convertToGoogleDoc = req.body?.convertToGoogleDoc !== false;
    const { store } = await analysisServices();
    if (await store.sessionOwner(sessionId) !== req.user!.id) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const doc = await store.getDocument(sessionId, docId);
    const changes = (await store.listRedlines(sessionId, docId)).filter(r => r.status === "proposed");
    if (!doc || !changes.length) {
      res.status(404).json({ error: "No suggested changes for this document" });
      return;
    }

    const gateway = await connectors();
    if (!gateway.enabled) {
      res.status(503).json({ error: "Google Drive connections are not enabled on this server.", code: "connectors_disabled" });
      return;
    }
    const actor = gateway.forActor({ userId: req.user!.id, module: "analysis", correlationId: sessionId });
    const connections = await actor.list();
    const driveConn = connections
      .filter(c => c.connectorId === "google-drive" && c.status === "active")
      .sort((a, b) => (b.lastUsedAt ?? b.createdAt).getTime() - (a.lastUsedAt ?? a.createdAt).getTime())[0];
    if (!driveConn) {
      res.status(409).json({ error: "Connect Google Drive in Settings first.", code: "not_connected" });
      return;
    }

    const segments = applyRedlines(doc.text, changes);
    const base = `${doc.name.replace(/\.[a-z0-9]{2,5}$/i, "")} - suggested changes`;
    const bytes = await renderDocx(base, segments);
    const sink = await actor.documentSink(driveConn.id);
    const uploaded = await sink.upload({
      name: convertToGoogleDoc ? base : `${base}.docx`,
      mimeType: DOCX_MIME,
      bytes,
      convertToNative: convertToGoogleDoc,
    });

    res.status(201).json({
      success: true,
      file: {
        ref: uploaded.ref,
        name: uploaded.name,
        mimeType: uploaded.mimeType,
        webUrl: uploaded.webUrl,
      },
    });
  } catch (err: any) {
    if (isConnectorError(err)) {
      res.status(err.httpStatus).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err?.message || "Could not save to Google Drive." });
  }
};

async function findSessionPendingAction(
  sessionId: string,
  userId: string,
  actionId: string,
): Promise<PendingExternalAction | null> {
  const { store } = await analysisServices();
  if (await store.sessionOwner(sessionId) !== userId) return null;
  const messages = await store.listMessages(sessionId, 200);
  for (let i = messages.length - 1; i >= 0; i--) {
    const found = messages[i]?.meta?.pendingActions?.find(a => a.id === actionId);
    if (found) return getResolvedAction(found.id) ?? found;
  }
  return null;
}

/**
 * POST /api/analysis/session/:sessionId/actions/:actionId/approve
 * Executes a single queued external write/create/edit/delete action after explicit user approval.
 */
export const approveExternalActionController = async (req: Request, res: Response): Promise<void> => {
  const sessionId = String(req.params.sessionId || "");
  const actionId = String(req.params.actionId || "");
  try {
    const action = await findSessionPendingAction(sessionId, req.user!.id, actionId);
    if (!action) { res.status(404).json({ error: "Pending action not found." }); return; }
    if (action.status !== "pending") {
      res.status(409).json({ error: `This action was already ${action.status}.`, action });
      return;
    }
    if (!tryLockAction(actionId)) {
      res.status(409).json({ error: "This action is already being processed." });
      return;
    }

    try {
      const gateway = await connectors();
      if (!gateway.enabled) {
        releaseActionLock(actionId);
        res.status(503).json({ error: "Connections are not enabled on this server." });
        return;
      }
      const actor = gateway.forActor({ userId: req.user!.id, module: "analysis", correlationId: sessionId });
      let resultText = "";
      let webUrl: string | null = null;

      if (action.kind === "mcp") {
        if (!action.connectionId) {
          throw new Error("Missing connection id for this app action.");
        }
        const tools = await actor.tools(action.connectionId);
        const result = await tools.call(action.toolName, action.args);
        if (result.isError) {
          const failed: PendingExternalAction = {
            ...action,
            status: "failed",
            resolvedAt: new Date().toISOString(),
            error: result.text || `${action.appName} reported an error.`,
          };
          finishLockedAction(failed);
          res.status(502).json({ error: failed.error, action: failed });
          return;
        }
        resultText = result.text || "Completed successfully.";
      } else if (action.kind === "google-drive" && action.toolName === "save_to_google_docs") {
        const connections = await actor.list();
        const driveConn = connections
          .filter(c => c.connectorId === "google-drive" && c.status === "active")
          .sort((a, b) => (b.lastUsedAt ?? b.createdAt).getTime() - (a.lastUsedAt ?? a.createdAt).getTime())[0];
        if (!driveConn) {
          releaseActionLock(actionId);
          res.status(409).json({ error: "Connect Google Drive in Settings first.", code: "not_connected" });
          return;
        }
        const title = String(action.args.title ?? "Untitled Document").trim() || "Untitled Document";
        const content = String(action.args.content ?? "");
        const convertToGoogleDoc = action.args.convertToGoogleDoc !== false;
        const sink = await actor.documentSink(driveConn.id);
        const uploaded = await sink.upload({
          name: convertToGoogleDoc ? title : `${title}.txt`,
          mimeType: "text/plain; charset=utf-8",
          bytes: Buffer.from(content, "utf8"),
          convertToNative: convertToGoogleDoc,
        });
        resultText = `Saved "${uploaded.name}" to Google Drive.`;
        webUrl = uploaded.webUrl;
      } else {
        throw new Error(`Unsupported external action: ${action.kind}/${action.toolName}`);
      }

      const completed: PendingExternalAction = {
        ...action,
        status: "executed",
        resolvedAt: new Date().toISOString(),
        resultText: resultText.slice(0, 2000),
        ...(webUrl ? { webUrl } : {}),
      };
      finishLockedAction(completed);
      res.json({ success: true, action: completed });
    } catch (execErr: any) {
      const msg = isConnectorError(execErr) ? execErr.message : (execErr?.message || "External action failed.");
      const failed: PendingExternalAction = {
        ...action,
        status: "failed",
        resolvedAt: new Date().toISOString(),
        error: msg,
      };
      finishLockedAction(failed);
      res.status(isConnectorError(execErr) ? execErr.httpStatus : 500).json({ error: msg, action: failed });
    }
  } catch (err: any) {
    releaseActionLock(actionId);
    res.status(500).json({ error: err?.message || "Could not approve action." });
  }
};

/**
 * POST /api/analysis/session/:sessionId/actions/:actionId/reject
 * Cancels a queued external write/create/edit/delete action without executing it.
 */
export const rejectExternalActionController = async (req: Request, res: Response): Promise<void> => {
  const sessionId = String(req.params.sessionId || "");
  const actionId = String(req.params.actionId || "");
  try {
    const action = await findSessionPendingAction(sessionId, req.user!.id, actionId);
    if (!action) { res.status(404).json({ error: "Pending action not found." }); return; }
    if (action.status !== "pending") {
      res.status(409).json({ error: `This action was already ${action.status}.`, action });
      return;
    }
    if (!tryLockAction(actionId)) {
      res.status(409).json({ error: "This action is already being processed." });
      return;
    }
    const rejected: PendingExternalAction = {
      ...action,
      status: "rejected",
      resolvedAt: new Date().toISOString(),
    };
    finishLockedAction(rejected);
    res.json({ success: true, action: rejected });
  } catch (err: any) {
    releaseActionLock(actionId);
    res.status(500).json({ error: err?.message || "Could not cancel action." });
  }
};

/** Maps write-back failures to user-safe HTTP answers. */
function sendWriteBackError(res: Response, err: any): void {
  if (isConnectorError(err)) { res.status(err.httpStatus).json({ error: err.message, code: err.code }); return; }
  if (err instanceof WriteBackError) { res.status(err.status).json({ error: err.message, code: err.code }); return; }
  if (err instanceof WriteBackBusyError) { res.status(409).json({ error: err.message, code: "busy" }); return; }
  if (err instanceof DocxEditError) { res.status(422).json({ error: err.message, code: "docx_unreadable" }); return; }
  if (err?.status === 404) { res.status(404).json({ error: "Not found" }); return; }
  res.status(500).json({ error: "Could not change the file in Google Drive." });
}

const writeBackActor = (req: Request) => ({ userId: req.user!.id, role: req.user!.role ?? "USER" });

/**
 * GET /api/analysis/session/:sessionId/redlines/:docId/drive
 * Whether this document's suggested changes can be written into the original Drive file, and the last attempt.
 */
export const driveWriteBackStatusController = async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = String(req.params.sessionId || "");
    const { store } = await analysisServices();
    if (await store.sessionOwner(sessionId) !== req.user!.id) { res.status(404).json({ error: "Not found" }); return; }
    res.json(await analysisWriteBack.status(writeBackActor(req), sessionId, String(req.params.docId || "")));
  } catch (err: any) {
    sendWriteBackError(res, err);
  }
};

/**
 * POST /api/analysis/session/:sessionId/redlines/:docId/drive  { mode: "edit" | "comment" }
 * The user's explicit approval to write the suggested changes into the original file: Word → LORA tracked changes;
 * Google Docs → edits and comments by LORA's account; "comment" → comments only.
 */
export const applyDriveWriteBackController = async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = String(req.params.sessionId || "");
    const mode = req.body?.mode === "comment" ? "comment" : req.body?.mode === "edit" ? "edit" : null;
    if (!mode) { res.status(400).json({ error: "mode must be edit or comment" }); return; }
    const { store } = await analysisServices();
    if (await store.sessionOwner(sessionId) !== req.user!.id) { res.status(404).json({ error: "Not found" }); return; }
    res.json(await analysisWriteBack.apply(writeBackActor(req), sessionId, String(req.params.docId || ""), mode));
  } catch (err: any) {
    sendWriteBackError(res, err);
  }
};

/** POST /api/analysis/session/:sessionId/write-backs/:id/undo */
export const undoDriveWriteBackController = async (req: Request, res: Response): Promise<void> => {
  try {
    const sessionId = String(req.params.sessionId || "");
    const { store } = await analysisServices();
    if (await store.sessionOwner(sessionId) !== req.user!.id) { res.status(404).json({ error: "Not found" }); return; }
    res.json(await analysisWriteBack.undo(writeBackActor(req), sessionId, String(req.params.id || "")));
  } catch (err: any) {
    sendWriteBackError(res, err);
  }
};

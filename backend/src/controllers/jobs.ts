import { Request, Response } from "express";
import { jobRegistry } from "../services/jobQueue.js";
import { pool } from "../config/database.js";

import { withTransaction } from "../utils/dbUtils.js";

const JOB_PUBLIC_COLUMNS =
  "id, user_id, type, status, progress, message, result, error, created_at, completed_at";

export const getJobs = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const userRole = req.user!.role;
  try {
    const rows = await withTransaction(userId, userRole, async (client) => {
      const { rows } = await client.query(
        `SELECT ${JOB_PUBLIC_COLUMNS} FROM jobs WHERE user_id = current_setting('app.current_user_id', true) ORDER BY created_at DESC LIMIT 100`
      );
      return rows;
    });
    res.json(rows);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch jobs" });
  }
};

export const getJobById = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const userRole = req.user!.role;
  try {
    const rows = await withTransaction(userId, userRole, async (client) => {
      const { rows } = await client.query(`SELECT ${JOB_PUBLIC_COLUMNS} FROM jobs WHERE id = $1`, [req.params.id]);
      return rows;
    });
    if (rows.length === 0) {
      return res.status(404).json({ error: "Background task not found." });
    }
    res.json(rows[0]);
  } catch (err: any) {
    res.status(500).json({ error: "Failed to fetch job details" });
  }
};

export const streamJobs = (req: Request, res: Response) => {
  const userId = req.user!.id;

  req.setTimeout(0);
  res.setTimeout(0);
  req.socket?.setKeepAlive?.(true, 15_000);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const clientId = jobRegistry.addClient(userId, res);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    jobRegistry.removeClient(clientId);
  };

  req.on("close", cleanup);
  res.on("close", cleanup);

  if (!res.writableEnded && !res.destroyed) {
    try {
      res.write(`data: ${JSON.stringify({ event: "handshake", status: "online" })}\n\n`);
    } catch {
      cleanup();
    }
  }
};

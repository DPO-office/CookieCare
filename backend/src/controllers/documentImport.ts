import type { Request, Response } from "express";
import { z } from "zod";
import { handle } from "../platform/connectors/http/routes.js";
import { importConnectorFiles } from "../services/documents/connector-import.js";

const ImportBody = z.object({
  connectionId: z.string().regex(/^conn_[A-Za-z0-9-]{1,60}$/),
  items: z.array(z.object({ ref: z.string().min(1).max(256) })).min(1).max(10),
});

/**
 * POST /api/documents/import  { connectionId, items: [{ ref }] }
 * Imports files from a connected account as analysis documents (services/documents/connector-import.ts).
 *
 * → 200 { files: [{ ref, fileId, title, reused }], errors: [{ ref, code, message }] }   per-file outcomes
 * → 409/404 { code }                                                                    connection-level problem
 */
export const importFromConnector = handle(async (req: Request, res: Response) => {
  const body = ImportBody.parse(req.body ?? {});
  const user = req.user!;
  res.json(await importConnectorFiles({
    user: { id: user.id, role: user.role, email: user.email },
    connectionId: body.connectionId,
    refs: body.items.map(item => item.ref),
    module: "analysis",
    correlationId: req.get("x-request-id") ?? null,
  }));
});

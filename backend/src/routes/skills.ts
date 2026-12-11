import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import { authenticateToken } from "../middleware/auth.js";
import { expandUploadedSkillFiles, SkillAccessError, SkillPackageError, SkillStateError, skillService } from "../mastra/analysis/skills/user/index.js";
import type { SkillActor, SkillVersion } from "../mastra/analysis/skills/user/index.js";
import { doAssessorCall } from "../mastra/analysis/agents/model/index.js";

/**
 * Skills API (personal skills for any user; default skills for admins).
 *   GET    /skills                               my skills + default skills
 *   POST   /skills                               upload a package (multipart "files", optional "paths" JSON, "scope")
 *   GET    /skills/:id[?version=n]               one version with files, flags and version list
 *   POST   /skills/:id/versions/:v/approve       { acceptedFlagIds: string[] }
 *   POST   /skills/:id/versions/:v/extract-rules read the skill's decision rules into a rulebook (one model call; drafts only)
 *   POST   /skills/:id/copy[?version=n]          copy into my own space as a draft
 *   DELETE /skills/:id
 */
const router = Router();
router.use(authenticateToken);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024, files: 100 } });
const actor = (req: Request): SkillActor => ({ userId: req.user!.id, isAdmin: req.user!.role === "ADMIN" });
/** The review screen shows files, but the original upload's raw bytes are never sent back for unsupported files. */
const view = (v: SkillVersion) => ({ ...v, files: v.files.map(f => ({ ...f, content: f.role === "unsupported" ? "" : f.content })) });

type Handler = (req: Request, res: Response) => Promise<void>;
const handle = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(error => {
  if (error instanceof SkillPackageError) { res.status(400).json({ error: "The skill package is not valid", problems: error.problems }); return; }
  if (error instanceof SkillStateError) { res.status(409).json({ error: error.message, problems: error.problems }); return; }
  if (error instanceof SkillAccessError) { res.status(404).json({ error: error.message }); return; }
  if (error instanceof z.ZodError) { res.status(400).json({ error: "Invalid request", details: error.flatten() }); return; }
  next(error);
});

router.get("/", handle(async (req, res) => {
  res.json({ skills: await (await skillService()).list(actor(req)) });
}));

router.post("/", upload.array("files", 100), handle(async (req, res) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (!files.length) { res.status(400).json({ error: "No files uploaded" }); return; }
  // Browsers drop folder paths from file names; the client sends them alongside, in the same order.
  const paths = req.body.paths ? z.array(z.string().max(300)).length(files.length).parse(JSON.parse(String(req.body.paths))) : null;
  const scope = z.enum(["personal", "default"]).default("personal").parse(req.body.scope ?? undefined);
  const uploaded = await expandUploadedSkillFiles(files.map((f, i) => ({ path: paths?.[i] ?? f.originalname, content: f.buffer })));
  const result = await (await skillService()).upload(actor(req), uploaded, scope);
  res.status(201).json({ version: view(result.version), warnings: result.warnings });
}));

router.get("/:id", handle(async (req, res) => {
  const version = req.query.version ? z.coerce.number().int().positive().parse(req.query.version) : undefined;
  const found = await (await skillService()).get(actor(req), String(req.params.id), version);
  res.json({ ...found, version: view(found.version) });
}));

router.post("/:id/versions/:version/approve", handle(async (req, res) => {
  const body = z.object({ acceptedFlagIds: z.array(z.string()).default([]) }).parse(req.body ?? {});
  const approved = await (await skillService()).approve(actor(req), String(req.params.id), z.coerce.number().int().positive().parse(req.params.version), body.acceptedFlagIds);
  res.json({ version: view(approved) });
}));

router.post("/:id/versions/:version/extract-rules", handle(async (req, res) => {
  const result = await (await skillService()).extractRules(actor(req), String(req.params.id),
    z.coerce.number().int().positive().parse(req.params.version), doAssessorCall());
  res.json({ version: view(result.version), usage: result.usage });
}));

router.post("/:id/copy", handle(async (req, res) => {
  const version = req.query.version ? z.coerce.number().int().positive().parse(req.query.version) : undefined;
  res.status(201).json({ version: view(await (await skillService()).copy(actor(req), String(req.params.id), version)) });
}));

router.delete("/:id", handle(async (req, res) => {
  await (await skillService()).remove(actor(req), String(req.params.id));
  res.json({ success: true });
}));

export default router;

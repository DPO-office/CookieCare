import { pool } from "../../../config/database.js";
import { randomUUID } from "node:crypto";
import { decryptData, encryptData } from "../../../utils/crypto.js";
import { withTransaction } from "../../../utils/dbUtils.js";
import { ANALYSIS_MODELS, doAgentModel, doAssessorCall } from "../agents/model/index.js";
import { KbRuleCatalog } from "../catalog.js";
import { skillService } from "../skills/user/index.js";
import { PostgresAnalysisStore } from "../storage.js";
import { registerPdfExtractor } from "../utils/fetch-reference.js";
import type { AnalysisTurnServices, StoredFile, WorkingCopyInput } from "./analysis-turn.js";

/** Feature flag: ANALYSIS_ENGINE=mastra sends the Analyze screen to the lead agent; anything else keeps the old engine. */
export function mastraAnalysisEnabled(): boolean {
  return (process.env.ANALYSIS_ENGINE ?? "").trim().toLowerCase() === "mastra";
}

let ready: Promise<AnalysisTurnServices> | null = null;
let customExtract: AnalysisTurnServices["extract"] | null = null;

/** Built once per process: the store's tables are created on first use. */
export function analysisServices(options: { extract?: AnalysisTurnServices["extract"] } = {}): Promise<AnalysisTurnServices> {
  if (options.extract) {
    customExtract = options.extract;
    registerPdfExtractor(options.extract);
  }
  ready ??= (async () => {
    const store = new PostgresAnalysisStore(pool);
    await store.migrate();
    const extractor: AnalysisTurnServices["extract"] = (buffer, mimeType) =>
      (customExtract ?? fallbackExtract)(buffer, mimeType);
    return { store, catalog: new KbRuleCatalog(pool), leadModel: doAgentModel(), specialistModel: doAgentModel(),
      writerModel: doAgentModel(ANALYSIS_MODELS.writer),
      assessor: doAssessorCall(), loadFile, extract: extractor,
      // A skill the user picked runs at its newest approved version with its pinned chain (skills/user/service.ts).
      loadSkill: async (userId, skillId) => (await skillService()).forRun({ userId, isAdmin: false }, skillId), saveWorkingCopy };
  })();
  ready.catch(() => { ready = null; });
  return ready;
}

/** Fallback text extractor for unbundled tsx runs; bundled server passes extractText statically from analysis-handler. */
const EXTRACTOR = "../../../utils/extractText.js";
const fallbackExtract: AnalysisTurnServices["extract"] = async (buffer, mimeType) =>
  (await import(EXTRACTOR) as { extractText: AnalysisTurnServices["extract"] }).extractText(buffer, mimeType);

/** Reads an upload under the user's row-level security, so only files they may see are returned. */
async function loadFile(userId: string, fileId: string): Promise<StoredFile | null> {
  const row = await withTransaction(userId, "USER", async client => {
    const { rows } = await client.query(
      "SELECT title, mime_type, original_file, content, is_encrypted FROM files WHERE id = $1 LIMIT 1", [fileId]);
    return rows[0] ?? null;
  });
  if (!row) return null;
  const text = row.content ? (row.is_encrypted ? decryptData(row.content) : String(row.content)) : null;
  return { title: row.title ?? fileId, mimeType: row.mime_type ?? null,
    buffer: row.original_file ? Buffer.from(String(row.original_file), "base64") : null, text };
}

/**
 * The marked-up copy of a document as an ordinary document of the user's, holding the exact text that was analysed and
 * every suggested change as a pending suggestion for the app's editor (accept / reject per change, as for any redline).
 * The original upload is never changed.
 */
async function saveWorkingCopy(userId: string, copy: WorkingCopyInput): Promise<{ fileId: string; title: string }> {
  const fileId = `doc_${randomUUID()}`;
  const title = copy.title.slice(0, 200);
  await withTransaction(userId, "USER", async client => {
    const { rows } = await client.query("SELECT email FROM users WHERE id = $1", [userId]);
    const email = String(rows[0]?.email ?? "");
    const content = encryptData(copy.text);
    const now = new Date().toISOString();
    const redlines = copy.suggestions.map(s => ({ id: randomUUID(), originalText: s.originalText, proposedText: s.proposedText,
      comment: s.comment, proposedByEmail: "LORA", proposedAt: now, status: "pending" }));
    await client.query(`INSERT INTO files (id, title, type, content, creator_id, creator_email, is_encrypted, shared_with, audit_logs, redlines)
      VALUES ($1, $2, $3, $4, $5, $6, true, $7, $8, $9)`,
    [fileId, title, "Agreement", content, userId, email, JSON.stringify([]), JSON.stringify([]), JSON.stringify(redlines)]);
    await client.query("INSERT INTO document_versions (id, file_id, content) VALUES ($1, $2, $3)", [`ver_${randomUUID()}`, fileId, content]);
  });
  return { fileId, title };
}

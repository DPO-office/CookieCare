import { pool } from "../../../config/database.js";
import { decryptData } from "../../../utils/crypto.js";
import { withTransaction } from "../../../utils/dbUtils.js";
import { ANALYSIS_MODELS, doAgentModel, doAssessorCall } from "../agents/model/index.js";
import { KbRuleCatalog } from "../catalog.js";
import { PostgresAnalysisStore } from "../storage.js";
import { registerPdfExtractor } from "../utils/fetch-reference.js";
import type { AnalysisTurnServices, StoredFile } from "./analysis-turn.js";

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
      assessor: doAssessorCall(), loadFile, extract: extractor };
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

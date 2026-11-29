import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { config } from "dotenv";
import { outlineView } from "../src/mastra/knowledge-base/ingestion/extraction/outline.js";
import { createStructureProvider } from "../src/mastra/knowledge-base/ingestion/extraction/structure-provider-factory.js";
import { resolveStructureProviderConfig } from "../src/mastra/knowledge-base/ingestion/extraction/structure-provider.js";
import { detectReferences } from "../src/mastra/knowledge-base/ingestion/extraction/reference-detection.js";
import { reconstructSource } from "../src/mastra/knowledge-base/ingestion/extraction/reconstruct.js";
import { buildDocumentModel } from "../src/mastra/knowledge-base/ingestion/extraction/document-model.js";
import { validateReconstruction } from "../src/mastra/knowledge-base/ingestion/extraction/validate-reconstruction.js";
import type { SourceMap } from "../src/mastra/knowledge-base/ingestion/extraction/source-map.js";

/** Re-runs structure extraction on a frozen run's source map; no Docling. Without --live it only sizes the outline request. */
config({ path: "../.env", quiet: true });
const { values } = parseArgs({ options: { source: { type: "string" }, output: { type: "string" },
  model: { type: "string" }, live: { type: "boolean" } }, strict: true });
if (!values.source || !values.output) throw new Error("--source <frozen-run-directory> --output <new-directory> required");
if (path.resolve(values.source) === path.resolve(values.output)) throw new Error("Use a separate output directory");
const map = JSON.parse(await readFile(path.join(values.source, "source-map.json"), "utf8")) as SourceMap;
const checkpointDir = path.join(values.output, "checkpoints");
await mkdir(checkpointDir, { recursive: true });
const save = (name: string, data: unknown) => writeFile(path.join(values.output!, name), JSON.stringify(data, null, 2));
const view = outlineView(map);
console.log(JSON.stringify({ sourceTextHash: map.textHash, blocks: map.spans.length,
  outlineRequestCharacters: view.length, liveModelRun: !!values.live }));
if (values.live) {
  const configuration = resolveStructureProviderConfig(process.env, values.model);
  const started = Date.now();
  try {
    const result = await createStructureProvider(configuration).extract({ canonicalText: map.text,
      textHash: map.textHash, sourceMap: map, configuration, checkpoints: {
        load: async (step, inputHash) => {
          const saved = await readFile(path.join(checkpointDir, `${step}.json`), "utf8")
            .then(text => JSON.parse(text) as { inputHash: string; value: unknown }).catch(() => null);
          return saved?.inputHash === inputHash ? saved.value : null;
        },
        save: (step, inputHash, value) => writeFile(path.join(checkpointDir, `${step}.json`),
          JSON.stringify({ inputHash, value }, null, 2)),
      } });
    const references = detectReferences(map, `source-${map.textHash}`);
    const reconstruction = reconstructSource(map, result.candidate, references);
    const model = buildDocumentModel(map, reconstruction);
    const validation = validateReconstruction(reconstruction.sourceVersionId, map, reconstruction, model);
    await save("structure-response.json", result.rawResponse);
    await save("structure-candidate.json", result.candidate);
    await save("reconstruction.json", reconstruction); await save("document-model.json", model);
    await save("validation.json", validation);
    await save("experiment.json", { status: "completed", configuration, durationMs: Date.now() - started,
      provisionCount: reconstruction.provisions.length, relationshipCount: reconstruction.relationships.length,
      validationStatus: validation.status, issues: validation.issues.length, warnings: result.candidate.warnings.length,
      usage: result.usage, legalAccuracy: "not_established" });
    console.log(`Completed: ${reconstruction.provisions.length} provisions, ${validation.issues.length} validation issues, ` +
      `${result.candidate.warnings.length} warnings`);
  } catch (error) {
    await save("experiment.json", { status: "failed", configuration, durationMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error), legalAccuracy: "not_established" });
    throw error;
  }
}

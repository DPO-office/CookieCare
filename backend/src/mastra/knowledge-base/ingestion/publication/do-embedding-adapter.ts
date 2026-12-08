import { DigitalOceanInferenceClient } from "../../../../llm/provider/digitalocean-client.js";
import type { EmbeddingBatchProvider } from "./search-entries.js";

/** The KB passage index's embedding contract. Changing any of these means a new index version and re-indexing. */
export const KB_EMBEDDING = {
  model: "qwen3-embedding-0.6b",
  dimensions: 1024,
  configurationVersion: "do-qwen3-0.6b-v1",
  /** Stored passages are embedded as they are. */
  documentTask: "document",
  /** Questions get the task instruction Qwen3-Embedding is trained with; the id is stored on every row. */
  queryTask: "qwen3-instruct:legal-provision-v1",
} as const;

/** One sentence telling the model what a query is for. The searcher must use exactly this wording. */
export const KB_QUERY_INSTRUCTION =
  "Given a legal or compliance question, retrieve the statutory provisions that answer it";

/** Qwen3-Embedding's query format; documents are never wrapped. */
export function formatKbQuery(question: string): string {
  return `Instruct: ${KB_QUERY_INSTRUCTION}\nQuery: ${question.trim()}`;
}

type Embed = (model: string, texts: string[], dimensions: number) => Promise<number[][]>;

/**
 * DigitalOcean serverless embeddings for the KB index. Every vector is checked and L2-normalised (DigitalOcean
 * returns raw vectors), and any missing or malformed one fails the publication step so the job retries it, rather
 * than storing a gap in the index.
 */
export class DigitalOceanEmbeddingProvider implements EmbeddingBatchProvider {
  readonly model = KB_EMBEDDING.model;
  readonly dimensions = KB_EMBEDDING.dimensions;
  readonly configurationVersion = KB_EMBEDDING.configurationVersion;
  readonly documentTask = KB_EMBEDDING.documentTask;
  readonly queryTask = KB_EMBEDDING.queryTask;
  private readonly embedTexts: Embed;

  constructor(embedTexts?: Embed) {
    this.embedTexts = embedTexts ?? (async (model, texts, dimensions) =>
      (await new DigitalOceanInferenceClient().embed({ model, texts, dimensions })).vectors);
  }

  async embed(texts: string[], task: string): Promise<number[][]> {
    if (task !== this.documentTask && task !== this.queryTask) throw new Error(`Unsupported embedding task: ${task}`);
    const inputs = task === this.queryTask ? texts.map(formatKbQuery) : texts;
    const vectors = await this.embedTexts(this.model, inputs, this.dimensions);
    if (vectors.length !== texts.length) throw new Error("Embedding provider returned an incomplete batch");
    return vectors.map((vector, index) => {
      if (!Array.isArray(vector)) throw new Error(`Embedding failed for item ${index + 1} of ${texts.length}`);
      if (vector.length !== this.dimensions || vector.some(value => !Number.isFinite(value))) {
        throw new Error(`Embedding for item ${index + 1} has the wrong shape`);
      }
      const norm = Math.hypot(...vector);
      if (!(norm > 0)) throw new Error(`Embedding for item ${index + 1} is empty`);
      return vector.map(value => value / norm);
    });
  }
}

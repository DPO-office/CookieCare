import { DigitalOceanStructureClient } from "./do-structure.js";
import { OutlineStructureProvider, type LlmStructureClient } from "./outline-structure.js";
import { StructureProviderConfigSchema, type StructureProvider } from "./structure-provider.js";

export function createStructureProvider(raw: unknown, client: LlmStructureClient = new DigitalOceanStructureClient()): StructureProvider {
  return new OutlineStructureProvider(StructureProviderConfigSchema.parse(raw), client);
}

export function createAuthorizedProductionStructureProvider(raw: unknown,
  env: NodeJS.ProcessEnv = process.env): StructureProvider {
  if (!env.DO_MODEL_ACCESS_KEY?.trim()) throw new Error("DO_MODEL_ACCESS_KEY is required for structure extraction");
  return createStructureProvider(raw);
}

import type { DocumentProfile } from "./outline.js";
import { z } from "zod";
import { hashRevision } from "../schemas/common.js";
import type { SourceMap, SourceSpan } from "./source-map.js";

export const STRUCTURE_PROMPT_VERSION = "legal-outline-v6";
export const LLM_PROCESSING_STRATEGY = "outline_sections-v1";

export const StructureProviderNameSchema = z.enum(["llm"]);
export type StructureProviderName = z.infer<typeof StructureProviderNameSchema>;

export const StructureProviderConfigSchema = z.strictObject({
  provider: StructureProviderNameSchema,
  model: z.string().trim().min(1),
  promptVersion: z.string().trim().min(1),
  processingStrategy: z.string().trim().min(1),
  configurationVersion: z.string().trim().min(1),
  configurationHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type StructureProviderConfig = z.infer<typeof StructureProviderConfigSchema>;

export interface TextRange { start: number; end: number }
export interface SourceLocation {
  itemRef: string;
  physicalPage: number | null;
  start: number;
  end: number;
  provenance: unknown[];
  kind: SourceSpan["kind"];
  blockType: string;
  row?: number;
  column?: number;
  rowSpan?: number;
  columnSpan?: number;
  isHeader?: boolean;
  extractionWarnings: string[];
}
export interface OwnedSourcePart extends TextRange { sourceId: string }
export interface SourceAttachment { kind: string; ranges: OwnedSourcePart[] }
export interface CandidateSegment {
  id: string;
  needsReview?: boolean;
  /** Full printed address; the parent is the segment whose address is this one minus its last part. */
  address: string[];
  type: string;
  /** Text this segment owns directly, excluding its children's text. */
  bodyRanges: OwnedSourcePart[];
  /** The block that opens the unit, when the PDF placed it after text the unit owns (a heading below its table). */
  opening?: TextRange;
  attachments: SourceAttachment[];
  span: TextRange;
  sourceSpans: SourceLocation[];
  /** For a definition: the term it defines, as printed. */
  definedTerm?: string;
}
export interface CandidateReference {
  start: number;
  end: number;
  exactMention: string;
  targetSegmentIds: string[];
  sourceSpans: SourceLocation[];
  targetHint?: string | null;
  /** Targets the model named that match no segment, e.g. the third item of "Sections 1, 2 and 9". */
  unresolvedTargets?: string[];
  resolutionStatus?: "pending" | "resolved" | "ambiguous" | "external";
}
/** A sentence saying where definitions apply ("For purposes of this title:"), as the structure model read it. */
export interface CandidateDefinitionScope {
  start: number;
  end: number;
  quote: string;
  /** The segment whose definitions the sentence introduces: a definitions section, an item, or one definition. */
  introducesSegmentId: string | null;
  /** The units the model says the definitions apply in. */
  governsSegmentIds: string[];
  /** The model said the definitions apply throughout the instrument. */
  governsDocument: boolean;
  /** Units the model named that match no segment. */
  unresolvedGoverns: string[];
}
export interface CandidateStructure {
  schemaVersion: 1;
  textHash: string;
  provider: StructureProviderName;
  model: string;
  promptVersion: string;
  processingStrategy: string;
  segments: CandidateSegment[];
  references: CandidateReference[];
  /** Detector mentions the model ruled out as not referring to a provision, with its reason. */
  dismissedMentions?: Array<{ start: number; end: number; text: string; reason: string }>;
  /** What the outline read about the instrument itself; hypotheses that reconstruction tests. */
  profile?: DocumentProfile;
  definitionScopes?: CandidateDefinitionScope[];
  /** Blocks the outline called page furniture (mastheads, running heads, publisher notes). */
  furniture?: TextRange[];
  unresolvedItems: string[];
  warnings: string[];
}
export interface StructureProviderUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}
export interface StructureProviderResult {
  candidate: CandidateStructure;
  rawResponse: unknown;
  usage: StructureProviderUsage | null;
  durationMs: number;
}
/** Durable per-step results, so a resumed job never repeats a completed model call. */
export interface StructureProviderCheckpoints {
  load(step: string, inputHash: string): Promise<unknown | null>;
  save(step: string, inputHash: string, value: unknown): Promise<void>;
}
export interface StructureProviderInput {
  canonicalText: string;
  textHash: string;
  sourceMap: SourceMap;
  configuration: StructureProviderConfig;
  checkpoints?: StructureProviderCheckpoints;
  signal?: AbortSignal;
}
export interface StructureProvider {
  readonly configuration: StructureProviderConfig;
  extract(input: StructureProviderInput): Promise<StructureProviderResult>;
}

export function sourceLocations(map: SourceMap, range: TextRange): SourceLocation[] {
  return map.spans.filter(span => span.start < range.end && span.end > range.start).map(span => ({
    itemRef: span.itemRef, physicalPage: span.page,
    start: Math.max(range.start, span.start), end: Math.min(range.end, span.end),
    provenance: span.provenance, kind: span.kind, blockType: span.blockType ?? span.kind,
    extractionWarnings: span.extractionWarnings ?? [],
    ...(span.row === undefined ? {} : { row: span.row }),
    ...(span.column === undefined ? {} : { column: span.column }),
    ...(span.rowSpan === undefined ? {} : { rowSpan: span.rowSpan }),
    ...(span.columnSpan === undefined ? {} : { columnSpan: span.columnSpan }),
    ...(span.isHeader === undefined ? {} : { isHeader: span.isHeader }),
  }));
}

export function structureConfigurationHash(value: Omit<StructureProviderConfig, "configurationHash">): string {
  return hashRevision(value);
}

export function resolveStructureProviderConfig(env: NodeJS.ProcessEnv = process.env,
  model = env.KB_STRUCTURE_LLM_MODEL?.trim() || env.DO_LLM_REASONING_MODEL?.trim() || "glm-5.3"): StructureProviderConfig {
  const base = { provider: "llm" as const, model, promptVersion: STRUCTURE_PROMPT_VERSION,
    processingStrategy: LLM_PROCESSING_STRATEGY, configurationVersion: "llm-digitalocean-v4" };
  return StructureProviderConfigSchema.parse({ ...base, configurationHash: structureConfigurationHash(base) });
}

export function assertProviderInput(input: StructureProviderInput): void {
  const { configurationHash, ...configuration } = input.configuration;
  if (input.canonicalText !== input.sourceMap.text || input.textHash !== input.sourceMap.textHash ||
      configurationHash !== structureConfigurationHash(configuration)) {
    throw new Error("Structure provider input does not match its source map or configuration");
  }
}

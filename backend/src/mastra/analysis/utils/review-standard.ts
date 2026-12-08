import type { AnalysisDocument } from "../schemas/document.js";
import { z } from "zod";
import { STANDARD_GENERATOR_PROMPT } from "../prompts/standard-generator.js";
import { callForJson } from "./assess.js";
import type { ModelCall } from "./assess.js";
import { builtInStandards, GeneratedStandardSchema, selectStandard, standardDocument, standardFitsSide } from "../skills/review-standards/standards.js";
import type { StandardDefinition } from "../skills/review-standards/standards.js";

/**
 * Step 3 of the plan: a review grades a document against a standard. The standard is a built-in one when it fits the
 * document's type AND the user's side, otherwise a checklist written for this document and side (cached on the
 * session). Both become a playbook document, so the existing check grades every position green / yellow / red / missing.
 */

export interface ChosenStandard {
  document: AnalysisDocument;
  source: "built-in" | "generated";
  title: string;
  /** Whose side the standard is written from, and whether that was assumed (no side known) rather than given. */
  side: string;
  sideAssumed: boolean;
  /** Why a generated checklist was used instead of a built-in standard, when that happened. */
  note: string | null;
  usage: { inputTokens: number; outputTokens: number };
}

const NO_USAGE = { inputTokens: 0, outputTokens: 0 };

/** A built-in standard as a session document (created once per session; a standard has one side, so one document). */
export function builtInStandard(sessionId: string, order: number, s: StandardDefinition, existing: AnalysisDocument[], sideAssumed: boolean): ChosenStandard {
  const id = `standard-${s.id}`;
  const document = existing.find(d => d.id === id) ??
    standardDocument(sessionId, order, id, s.title, s.appliesTo, s.positions, s.writtenFor);
  return { document, source: "built-in", title: s.title, side: s.writtenFor.side, sideAssumed, note: null, usage: NO_USAGE };
}

const generatedSchema = z.toJSONSchema(GeneratedStandardSchema) as Record<string, unknown>;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "any";

/**
 * A checklist written for this document's type and the user's side (one model call). Cached per document AND side:
 * the same document reviewed for the other party needs the other party's standard.
 */
export async function generatedStandard(call: ModelCall, sessionId: string, doc: AnalysisDocument, order: number,
  existing: AnalysisDocument[], side: string | null, note: string | null = null): Promise<ChosenStandard> {
  const id = `standardgen-${doc.id}-${slug(side ?? "any")}`;
  const sideText = side ?? "the more cautious side (no side was given)";
  const found = existing.find(d => d.id === id);
  if (found) return { document: found, source: "generated", title: found.playbook?.title ?? found.name, side: sideText,
    sideAssumed: !side, note, usage: NO_USAGE };
  const outline = doc.sections.filter(s => s.ref).slice(0, 60).map(s => `${s.ref} ${s.heading}`.slice(0, 100)).join("\n");
  const prompt = [`Document type: ${doc.profile?.documentType ?? "unknown"}`, `Summary: ${doc.profile?.summary ?? "(none)"}`,
    `Side the user represents: ${side ?? "not stated; write for a reviewer on the more cautious side"}`,
    `Outline:\n${outline || "(no numbered outline)"}`].join("\n");
  const { output, usage } = await callForJson<z.infer<typeof GeneratedStandardSchema>>(call,
    { system: STANDARD_GENERATOR_PROMPT, schema: generatedSchema, prompt }, GeneratedStandardSchema);
  const title = `Generated checklist for ${doc.name}, ${side ? `from the side of ${side}` : "side not stated"} (not reviewed by a lawyer)`;
  const document = standardDocument(sessionId, order, id, title, output.appliesTo,
    output.positions.map(p => ({ ...p, checklist: p.checklist ?? [] })), { side: sideText });
  return { document, source: "generated", title, side: sideText, sideAssumed: !side, note, usage };
}

/**
 * Which standard a review uses:
 *  - a built-in standard the user named, or the one that fits the document's type, when the user is on the side it is
 *    written for (or no side is known: the review then says it assumed that side);
 *  - otherwise a checklist written for this document and the user's side.
 * `who` is everything known about the user's side (saved side and role, the party's roles in the document).
 */
export async function chooseStandard(input: { call: ModelCall; sessionId: string; doc: AnalysisDocument; order: number;
  existing: AnalysisDocument[]; standardId?: string | null; side: string | null; who?: string }): Promise<ChosenStandard | { error: string }> {
  const standards = builtInStandards();
  let chosen: StandardDefinition | null = null;
  if (input.standardId && input.standardId !== "generated") {
    chosen = standards.find(s => s.id === input.standardId) ?? null;
    if (!chosen) return { error: `No standard "${input.standardId}". Standards: ${standards.map(s => s.id).join(", ")}, or "generated".` };
  } else if (!input.standardId) chosen = selectStandard(input.doc.profile?.documentType, standards);
  if (!chosen) return generatedStandard(input.call, input.sessionId, input.doc, input.order, input.existing, input.side);
  const fits = standardFitsSide(chosen, input.who ?? input.side ?? "");
  if (fits === false) return generatedStandard(input.call, input.sessionId, input.doc, input.order, input.existing, input.side,
    `The built-in "${chosen.title}" standard is written for ${chosen.writtenFor.side}, not for ${input.side ?? "this side"}, so a checklist was written for this side instead.`);
  return builtInStandard(input.sessionId, input.order, chosen, input.existing, fits === "unknown");
}

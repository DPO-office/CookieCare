import { hashRevision } from "../schemas/common.js";
import type { DraftRelationship, RelationshipType } from "../extraction/reconstruct.js";
import { validationFlag, type ReviewFlag } from "../extraction/review-flags.js";
import type { SourceValidationReport } from "../extraction/validate-reconstruction.js";

/** Edge kinds kb_legal_relation_revisions accepts (migration 014). */
export const PERSISTED_RELATION_KINDS = ["refers_to", "defines", "defined_term", "exempts_from", "exception_to",
  "exception_to_exemption", "conditional_exemption", "notification_dependent_exemption", "depends_on",
  "alternative_to", "interprets", "penalty_for", "external_reference"] as const;
export type PersistedRelationKind = typeof PERSISTED_RELATION_KINDS[number];

/**
 * Links that change what a rule means: a wrong one silently narrows or widens the law, so a person always
 * approves it, flagged or not. Plain references and term uses inherit their source article's approval.
 */
export const LEGAL_EFFECT_KINDS: ReadonlySet<string> = new Set(["exempts_from", "exception_to",
  "exception_to_exemption", "conditional_exemption", "notification_dependent_exemption", "penalty_for"]);

const SYNTACTIC: Partial<Record<RelationshipType, PersistedRelationKind>> = {
  explicit_reference: "refers_to", explicit_procedural_reference: "refers_to",
  explicit_relative_reference: "refers_to", range_reference: "refers_to",
  external_defined_term_reference: "external_reference",
};

/** The stored kind, and the syntactic reading it came from when that reading is not itself a stored kind. */
export function persistedRelationKind(relationType: RelationshipType): { kind: PersistedRelationKind;
  referenceType: string | null } {
  const mapped = SYNTACTIC[relationType];
  if (mapped) return { kind: mapped, referenceType: relationType };
  if ((PERSISTED_RELATION_KINDS as readonly string[]).includes(relationType)) {
    return { kind: relationType as PersistedRelationKind, referenceType: null };
  }
  return { kind: "refers_to", referenceType: relationType };
}

export interface CandidateOccurrence {
  id: string; sourceProvisionId: string; exactMention: string; startOffset: number; endOffset: number;
  proposedTargets: string[]; resolutionStatus: "unresolved" | "ambiguous" | "resolved";
}
export interface CandidateRelation {
  id: string; draftRelationshipId: string; occurrenceId: string | null;
  sourceProvisionId: string; targetProvisionId: string | null;
  kind: PersistedRelationKind; referenceType: string | null;
  status: DraftRelationship["status"]; exactMention: string; detectedBy: string[];
  targetHint: string | null; externalTarget: DraftRelationship["externalTarget"];
  semanticEffect: DraftRelationship["semanticEffect"] | null;
  role: string | null; conditionText: string | null;
  supportingPassages: Array<{ exactQuote: string; start?: number; end?: number }>;
  contentHash: string; reviewFlags: ReviewFlag[];
}

/** Fields a relation revision's hash covers; a correction hashes the same set with its own revision. */
export function relationRevisionHash(input: { id: string; revision: number; sourceVersionId: string;
  sourceProvisionId: string; sourceProvisionRevision: number; targetProvisionId: string | null;
  targetProvisionRevision: number | null; occurrenceId: string | null; kind: string; referenceType: string | null;
  status: string; exactMention: string; targetHint: string | null; externalTarget: unknown; semanticEffect: unknown;
  role: string | null; conditionText: string | null; supportingPassages: unknown }): string {
  return hashRevision(input);
}

/** Where the mention sits in the article's own wording, searched near its source offset first. */
function mentionOffset(text: string, mention: string, near: number): number {
  if (!mention) return -1;
  const close = text.indexOf(mention, Math.max(0, near - 40));
  return close >= 0 ? close : text.indexOf(mention);
}

/**
 * One edge row per (source, target) pair. A link with no resolved target keeps one row with no target, so an
 * unresolved or external citation is stored and can be shown as a caveat instead of disappearing.
 */
export function buildCandidateRelations(input: { sourceVersionId: string;
  relationships: DraftRelationship[]; validation: SourceValidationReport | null;
  /** Kept draft provision id -> database id, and the wording and source start the edge offsets refer to. */
  provisionFor: (draftId: string) => { id: string; text: string; start: number } | null;
}): { occurrences: CandidateOccurrence[]; relations: CandidateRelation[] } {
  const validationFlags = new Map<string, ReviewFlag[]>();
  for (const issue of input.validation?.issues ?? []) {
    if (!issue.relationshipId) continue;
    const flag = validationFlag(issue);
    if (flag) validationFlags.set(issue.relationshipId, [...(validationFlags.get(issue.relationshipId) ?? []), flag]);
  }
  const occurrences = new Map<string, CandidateOccurrence>();
  const relations = new Map<string, CandidateRelation>();
  for (const relationship of input.relationships) {
    const source = relationship.sourceProvisionId ? input.provisionFor(relationship.sourceProvisionId) : null;
    if (!source) continue;
    const targetIds = [...new Set([...relationship.targetProvisionIds,
      ...(relationship.targetProvisionId ? [relationship.targetProvisionId] : [])])]
      .map(id => input.provisionFor(id)?.id ?? null).filter((id): id is string => Boolean(id));
    const targets = [...new Set(targetIds)];
    const offset = mentionOffset(source.text, relationship.exactMention, relationship.start - source.start);
    let occurrenceId: string | null = null;
    if (offset >= 0) {
      occurrenceId = `kbo_${hashRevision({ sourceVersionId: input.sourceVersionId, source: source.id,
        occurrence: relationship.occurrenceId, mention: relationship.exactMention, offset }).slice(0, 40)}`;
      if (!occurrences.has(occurrenceId)) occurrences.set(occurrenceId, { id: occurrenceId, sourceProvisionId: source.id,
        exactMention: relationship.exactMention, startOffset: offset, endOffset: offset + relationship.exactMention.length,
        proposedTargets: targets, resolutionStatus: targets.length === 1 ? "resolved"
          : relationship.status === "ambiguous" ? "ambiguous" : targets.length ? "resolved" : "unresolved" });
    }
    const { kind, referenceType } = persistedRelationKind(relationship.relationType);
    const reviewFlags = [...(relationship.reviewFlags ?? []), ...(validationFlags.get(relationship.id) ?? [])];
    const evidence = relationship.semanticEvidence;
    const supportingPassages = evidence ? [{ exactQuote: evidence.exactQuote, start: evidence.start, end: evidence.end }]
      : [{ exactQuote: relationship.exactMention }];
    const status = targets.length ? relationship.status
      : relationship.status === "proposed" ? "unresolved" as const : relationship.status;
    for (const target of targets.length ? targets : [null]) {
      const id = `kbr_${hashRevision({ sourceVersionId: input.sourceVersionId, draft: relationship.id,
        source: source.id, target, kind }).slice(0, 40)}`;
      if (relations.has(id)) continue;
      const row = { id, draftRelationshipId: relationship.id, occurrenceId, sourceProvisionId: source.id,
        targetProvisionId: target, kind, referenceType, status, exactMention: relationship.exactMention,
        detectedBy: [...relationship.detectedBy], targetHint: relationship.targetHint,
        externalTarget: relationship.externalTarget, semanticEffect: relationship.semanticEffect ?? null,
        role: relationship.semanticRole ?? null, conditionText: relationship.semanticCondition ?? null,
        supportingPassages, reviewFlags };
      relations.set(id, { ...row, contentHash: relationRevisionHash({ id, revision: 1,
        sourceVersionId: input.sourceVersionId, sourceProvisionId: source.id, sourceProvisionRevision: 1,
        targetProvisionId: target, targetProvisionRevision: target ? 1 : null, occurrenceId, kind, referenceType,
        status, exactMention: row.exactMention, targetHint: row.targetHint, externalTarget: row.externalTarget,
        semanticEffect: row.semanticEffect, role: row.role, conditionText: row.conditionText, supportingPassages }) });
    }
  }
  return { occurrences: [...occurrences.values()], relations: [...relations.values()] };
}

export function hasBlockingFlag(flags: ReviewFlag[]): boolean {
  return flags.some(flag => flag.severity === "blocking");
}

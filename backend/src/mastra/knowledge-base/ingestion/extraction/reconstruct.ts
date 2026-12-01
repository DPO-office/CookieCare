import { buildOwnedProvisions } from "./owned-structure.js";
import { singleSourceRange, type TextPiece } from "./owned-text.js";
import type { OwnedSourcePart, SourceAttachment } from "./structure-provider.js";
import { hashRevision } from "../schemas/common.js";
import type { SourceMap } from "./source-map.js";
import { isRangePurelyNonSubstantive, isSubstantiveZone } from "./layout-zones.js";
import { type CandidateStructure, type SourceLocation } from "./structure-provider.js";
import type { ReferenceDetection } from "./reference-detection.js";
import { collectDefinitions, definitionApplies, termInflections, type DefinitionScopeClaim } from "./definitions.js";
import { citationKey, externalInstrumentForMention, namesOwnInstrument } from "./citation-expression.js";
import { citationsIn } from "./reference-detection.js";
import { documentLevels, parseCitation, printedIdentity, resolveCitation, sameComponent, type ResolvedTarget } from "./citation-grammar.js";
import { flagReview, type ReviewFlag } from "./review-flags.js";

export type RelationshipType =
  | "refers_to"
  | "defines"
  | "explicit_reference"
  | "explicit_procedural_reference"
  | "explicit_relative_reference"
  | "range_reference"
  | "exception_to_exemption"
  | "exception_to"
  | "conditional_exemption"
  | "notification_dependent_exemption"
  | "external_defined_term_reference"
  | "penalty_for"
  | "depends_on"
  | "exempts_from"
  | "alternative_to"
  | "defined_term"
  | "external_reference"
  | "interprets";


export interface DraftProvision {
  address?: string[];
  ownRanges?: OwnedSourcePart[];
  textPieces?: TextPiece[];
  attachments?: SourceAttachment[];
  id: string;
  candidateSegmentId: string;
  parentId: string | null;
  kind: string;
  label: string | null;
  canonicalCitation?: string;
  originalType?: string | null;
  text: string;
  start: number;
  end: number;
  sourceSpans: SourceLocation[];
  childIds: string[];
  structuralPath: string[];
  inheritedParentIds: string[];
  tableItemRef?: string;
  /** The structure model's answer for this unit was incomplete; its text is kept whole. */
  incompleteStructure?: boolean;
  /** For a definition: the term it defines, as the structure model read it. */
  definedTerm?: string;
  reviewFlags?: ReviewFlag[];
  /** Derived from reviewFlags: any blocking flag means needs_review. */
  status: "candidate" | "needs_review";
}
export interface DraftRelationship {
  id: string;
  occurrenceId: string;
  sourceProvisionId: string | null;
  targetProvisionId: string | null;
  targetProvisionIds: string[];
  exactMention: string;
  start: number;
  end: number;
  status: "proposed" | "unresolved" | "ambiguous" | "external_unavailable";
  relationType: RelationshipType;
  referenceType?: RelationshipType;
  detectedBy: Array<"model" | "source_detector">;
  targetHint: string | null;
  externalTarget: { instrumentHint: string; provisionHint: string | null;
    versionStatus: "unresolved"; availability: "unavailable" } | null;
  /** A range citation: its printed ends and whether every member it names was found. */
  rangeTarget: { kind: string; from: string; to: string;
    complete: boolean } | null;
  semanticRole?: string;
  semanticCondition?: string | null;
  semanticIssues?: string[];
  semanticStatus?: "proposed" | "needs_review" | "not_analyzed";
  semanticEvidence?: { start: number; end: number; exactQuote: string; sourceRanges?: Array<{ start: number; end: number }> };
  /** For a carve-out (exempts_from, exception_to): the rule it limits, for whom, and whether its direction holds. */
  semanticEffect?: SemanticEffect;
  reviewFlags?: ReviewFlag[];
}
export interface SemanticEffect {
  /** Words naming the rule whose reach is limited, e.g. "This subdivision". */
  limitedRule: string | null;
  /** Provisions those words name. */
  limitedRuleIds: string[];
  /** Words saying for whom or in which case. */
  limitedFor: string | null;
  /** reversed: the kind says the opposite of what the limited rule shows. */
  direction: "agrees" | "reversed" | "unchecked";
}
export interface ReconstructionDraft {
  schemaVersion: 1;
  sourceVersionId: string;
  textHash: string;
  provisions: DraftProvision[];
  relationships: DraftRelationship[];
  unresolvedText: Array<{ start: number; end: number; text: string }>;
  warnings: string[];
  status: "candidate_ready" | "needs_review";
  /** The instrument's own terms as reconstruction confirmed them: level words by depth below a numbered unit. */
  profile?: { instrumentName: string | null; selfNames: string[]; levels: Record<string, number> };
  /** Sentences saying where definitions apply, as the structure model located them. */
  definitionScopes?: DefinitionScopeClaim[];
}


function uncoveredText(text: string, intervals: Array<{ start: number; end: number }>) {
  const sorted = intervals.slice().sort((a, b) => a.start - b.start || b.end - a.end);
  const gaps: Array<{ start: number; end: number; text: string }> = [];
  let cursor = 0;
  for (const span of sorted) {
    if (span.start > cursor && text.slice(cursor, span.start).trim()) {
      gaps.push({ start: cursor, end: span.start, text: text.slice(cursor, span.start) });
    }
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < text.length && text.slice(cursor).trim()) gaps.push({ start: cursor,
    end: text.length, text: text.slice(cursor) });
  return gaps;
}

const heldRanges = (provision: DraftProvision) => [...(provision.ownRanges ?? []),
  ...(provision.attachments ?? []).flatMap(attachment => attachment.ranges)];

/** The one provision whose own text or attachments contain the range. */
export function containingProvision(start: number, end: number, provisions: DraftProvision[]): DraftProvision | null {
  const owners = provisions.filter(p => heldRanges(p).some(r => r.start <= start && r.end >= end));
  return owners.length === 1 ? owners[0]! : null;
}

/** Whether the range sits in a margin note, footnote or other attachment rather than the provision's wording. */
export function inAttachment(provision: DraftProvision, start: number, end: number): boolean {
  return (provision.attachments ?? []).some(a => a.ranges.some(r => r.start <= start && r.end >= end));
}

/** Shared by reconstruction and model discovery: every provision a citation names, by the citation grammar. */
export function resolveReferenceTargets(mention: string, owner: DraftProvision | null,
  provisions: DraftProvision[]): DraftProvision[] {
  const parsed = parseCitation(mention);
  const byId = new Map(provisions.map(provision => [provision.id, provision]));
  if (parsed) return [...new Set(resolveCitation(parsed, owner, provisions).flatMap(target => target.ids))].map(id => byId.get(id)!);
  const key = citationKey(mention);
  return provisions.filter(provision => citationKey(provision.canonicalCitation ?? "") === key);
}

/** Drafts only. A legal reviewer must accept coverage and relationships before publication. */
export function reconstructSource(map: SourceMap, candidate: CandidateStructure,
  detection: ReferenceDetection): ReconstructionDraft {
  if (candidate.textHash !== map.textHash || detection.textHash !== map.textHash ||
      detection.sourceVersionId.length === 0) throw new Error("Reconstruction inputs refer to different text");
  const { provisions, warnings, bySegment } = buildOwnedProvisions(map, candidate, detection.sourceVersionId);
  return finalizeReferences(map, candidate, detection, provisions, warnings, bySegment);
}

function finalizeReferences(map: SourceMap, candidate: CandidateStructure, detection: ReferenceDetection,
  provisions: DraftProvision[], warnings: string[], bySegment: Map<string, string>): ReconstructionDraft {
  const sourceVersionId = detection.sourceVersionId;
  const byId = new Map(provisions.map(p => [p.id, p]));
  // The instrument's level names, from its own resolving citations and the outline's profile, decide "this subdivision".
  const levels = documentLevels([...candidate.references, ...detection.references].map(r => r.exactMention), provisions,
    (candidate.profile?.levels ?? []).map(level => level.name));
  for (const conflict of levels.conflicts) warnings.push(`profile_conflict: []: level names disagree: ${conflict}`);
  const ownNames = [candidate.profile?.instrumentName, ...(candidate.profile?.selfNames ?? [])];
  // Blocks the outline called page furniture are left out like Docling's own furniture. That claim could hide law
  // text, so each one is reported for a look.
  const modelFurniture = (candidate.furniture ?? []).filter(range => !isRangePurelyNonSubstantive(map, range.start, range.end));
  for (const range of modelFurniture) {
    const index = map.spans.findIndex(span => span.start <= range.start && range.start < span.end);
    warnings.push(`page_furniture: The outline left out src:${index} as page furniture: ` +
      `${JSON.stringify(map.text.slice(range.start, range.end).replace(/\s+/gu, " ").trim().slice(0, 160))}`);
  }
  const inFurniture = (start: number, end: number) => modelFurniture.some(range => range.start <= start && end <= range.end);
  const nonSubstantiveIntervals = [...map.spans
    .filter(span => !isSubstantiveZone(span.layoutZone))
    .map(span => ({ start: span.start, end: span.end })), ...modelFurniture];
  const unresolvedText = uncoveredText(map.text, [
    ...provisions.flatMap(provision => provision.textPieces ?? [{ start: provision.start, end: provision.end }]),
    ...provisions.flatMap(p => (p.attachments ?? []).flatMap(a => a.ranges)),
    ...nonSubstantiveIntervals,
  ]);
  for (const gap of unresolvedText) warnings.push(`Unclassified source text at ${gap.start}-${gap.end}`);
  const presentKinds = new Set<string>();
  for (const provision of provisions) {
    if (provision.kind) presentKinds.add(provision.kind.toLowerCase());
    const identityKind = printedIdentity(provision).kind;
    if (identityKind) presentKinds.add(identityKind.toLowerCase());
  }
  /** True when a phrase names this whole instrument (e.g. "this Regulation" in an Article-based law, never a clause). */
  const isWholeInstrumentSelfCitation = (text: string): boolean => {
    if (!namesOwnInstrument(text, ownNames)) return false;
    const parsed = parseCitation(text);
    if (!parsed || parsed.ranges.length || !parsed.targets.length) return true;
    return parsed.targets.every(t =>
      !!t.anchor && "self" in t.anchor && !t.path.length && !presentKinds.has(t.anchor.self.toLowerCase()));
  };
  const ownerHeadingName = (provision: DraftProvision): string => {
    const id = printedIdentity(provision);
    return id.kind ? `${id.kind} ${id.label}`.trim() : id.label;
  };
  const relationships: DraftRelationship[] = [];
  const addRelationship = (occurrence: { id: string; start: number; end: number; exactMention: string;
    targetHint?: string | null; externalInstrumentHint?: string | null }, detectedBy: "model" | "source_detector",
    directTargetIds: string[] = [], resolutionStatus?: string, unresolvedTargets: string[] = []) => {
    if (isRangePurelyNonSubstantive(map, occurrence.start, occurrence.end) || inFurniture(occurrence.start, occurrence.end)) return;
    const externalHintIsOwn = Boolean(occurrence.externalInstrumentHint && namesOwnInstrument(occurrence.externalInstrumentHint, ownNames));
    const instrument = (!externalHintIsOwn ? occurrence.externalInstrumentHint : null) ??
      externalInstrumentForMention(map.text, occurrence.start, occurrence.end, ownNames);
    const ownInstrument = !occurrence.id.startsWith("def:") && (namesOwnInstrument(occurrence.exactMention, ownNames) || externalHintIsOwn);
    const external = (resolutionStatus === "external" && (!ownInstrument || !!instrument)) || !!instrument;
    // The instrument named as a whole ("This Act may be called...", "this Regulation" in an Article-based law)
    // is not a link to any provision, unless it also names an external law or an internal clause.
    if (!external && ownInstrument) {
      const internalCitations = citationsIn(occurrence.exactMention).filter(c => !isWholeInstrumentSelfCitation(c.text));
      if (!internalCitations.length) return;
    }
    const owner = containingProvision(occurrence.start, occurrence.end, provisions);
    // Words that open a provision and name it ("Section 3", "CHAPTER I", "THE SCHEDULE") are its heading, not a link —
    // even when other chapters contain a section with the same number.
    const ownerStart = owner ? (owner.textPieces?.[0]?.start ?? owner.start) : -1;
    const opensOwner = Boolean(owner && occurrence.start >= ownerStart && !map.text.slice(ownerStart, occurrence.start).trim());
    if (opensOwner && owner && (
      citationKey(occurrence.exactMention) === citationKey(owner.canonicalCitation ?? "") ||
      sameComponent(occurrence.exactMention, ownerHeadingName(owner)) ||
      sameComponent(occurrence.exactMention, owner.address?.at(-1) ?? "")
    )) return;
    // The structure model resolved this mention against the whole instrument, ranges expanded.
    // Its address targets are identity lookups and win over citation parsing; if any target in a range or list
    // failed address lookup (e.g. a cross-section range with the wrong section prefix), resolve the missing
    // items with the citation grammar before falling back to an unresolved edge.
    if (detectedBy === "model" && !external && directTargetIds.length) {
      if (!owner) warnings.push(`Reference needs review: ${occurrence.exactMention} at ${occurrence.start}`);
      const mapped = directTargetIds.map(id => bySegment.get(id));
      // A self-target stays: its edge is flagged, so a reviewer sees it rather than losing the mention.
      const targetIdSet = new Set(mapped.filter((id): id is string => !!id));
      const remainingUnresolved: string[] = [];
      for (const unresolved of unresolvedTargets) {
        // An unresolved address path like "Chapter III / Section 4 / Article 12" names its leaf citation ("Article 12").
        const leaf = unresolved.split("/").at(-1)?.trim() ?? unresolved;
        const parsedLeaf = parseCitation(leaf) ?? parseCitation(unresolved);
        const leafTargets = parsedLeaf ? resolveCitation(parsedLeaf, owner, provisions, levels.depths) : [];
        const resolvedIds = leafTargets.flatMap(t => t.ids);
        if (resolvedIds.length === 1 && (!leafTargets[0]?.range || leafTargets[0].range.complete)) {
          targetIdSet.add(resolvedIds[0]!);
        } else {
          remainingUnresolved.push(unresolved);
        }
      }
      // If any unresolved items remain (e.g. partial range expansion), also check the mention's full grammar reading:
      // when every grammar reading is complete and resolves cleanly, merge those targets and drop resolved misses.
      if (remainingUnresolved.length) {
        const directParsed = isWholeInstrumentSelfCitation(occurrence.exactMention) ? null : parseCitation(occurrence.exactMention);
        const parsedList = directParsed
          ? [directParsed]
          : citationsIn(occurrence.exactMention)
            .filter(found => !isWholeInstrumentSelfCitation(found.text))
            .map(found => parseCitation(found.text))
            .filter((item): item is NonNullable<typeof item> => Boolean(item));
        const grammarReadings = parsedList.flatMap(item => resolveCitation(item, owner, provisions, levels.depths));
        if (grammarReadings.length && grammarReadings.every(rd => rd.ids.length > 0 && (!rd.range || rd.range.complete))) {
          for (const rd of grammarReadings) for (const id of rd.ids) targetIdSet.add(id);
          remainingUnresolved.length = 0;
        }
      }
      const targetIds = [...targetIdSet];
      // List members that still match no provision become one edge without a target, so the gap is reviewed.
      const missing = [...remainingUnresolved, ...(mapped.some(id => !id) ? ["a target segment that was not kept"] : [])];
      if (missing.length || !targetIds.length) relationships.push({
        id: hashRevision({ sourceVersionId, start: occurrence.start, end: occurrence.end,
          sourceProvisionId: owner?.id ?? null, unresolvedTargets: missing }),
        occurrenceId: occurrence.id, sourceProvisionId: owner?.id ?? null, targetProvisionId: null,
        targetProvisionIds: [], exactMention: occurrence.exactMention, start: occurrence.start, end: occurrence.end,
        status: "unresolved", relationType: "explicit_reference", detectedBy: ["model"],
        targetHint: missing.join("; ") || (occurrence.targetHint ?? occurrence.exactMention), externalTarget: null, rangeTarget: null });
      for (const targetId of targetIds) relationships.push({
        id: hashRevision({ sourceVersionId, start: occurrence.start, end: occurrence.end,
          sourceProvisionId: owner?.id ?? null, targetProvisionId: targetId }),
        occurrenceId: occurrence.id, sourceProvisionId: owner?.id ?? null, targetProvisionId: targetId,
        targetProvisionIds: [targetId], exactMention: occurrence.exactMention, start: occurrence.start,
        end: occurrence.end, status: owner ? "proposed" : "unresolved",
        relationType: targetIds.length > 1 ? "range_reference" : "explicit_reference", detectedBy: ["model"],
        targetHint: occurrence.targetHint ?? occurrence.exactMention, externalTarget: null, rangeTarget: null });
      return;
    }
    const edge = (target: Pick<ResolvedTarget, "hint" | "ids" | "range">, relationType: RelationshipType,
      status: DraftRelationship["status"]) => {
      const id = hashRevision({ sourceVersionId, start: occurrence.start, end: occurrence.end,
        sourceProvisionId: owner?.id ?? null, target: target.hint });
      const existing = relationships.find(relation => relation.id === id);
      if (existing) { if (!existing.detectedBy.includes(detectedBy)) existing.detectedBy.push(detectedBy); return; }
      if (!owner || status !== "proposed") warnings.push(`Reference needs review: ${occurrence.exactMention} at ${occurrence.start}`);
      relationships.push({ id, occurrenceId: occurrence.id, sourceProvisionId: owner?.id ?? null,
        targetProvisionId: status === "proposed" && !target.range && target.ids.length === 1 ? target.ids[0]! : null,
        targetProvisionIds: target.ids, exactMention: occurrence.exactMention, start: occurrence.start,
        end: occurrence.end, status, relationType, detectedBy: [detectedBy], targetHint: target.hint,
        externalTarget: status === "external_unavailable" ? { instrumentHint: instrument ?? occurrence.targetHint ??
          occurrence.exactMention, provisionHint: occurrence.exactMention, versionStatus: "unresolved", availability: "unavailable" } : null,
        rangeTarget: target.range ?? null });
    };
    const statusOf = (ids: string[]): DraftRelationship["status"] =>
      !owner ? "unresolved" : ids.length === 1 ? "proposed" : ids.length ? "ambiguous" : "unresolved";
    if (external) { edge({ hint: occurrence.exactMention, ids: [] }, "external_reference", "external_unavailable"); return; }
    // Defined-term uses arrive with the definitions they may point to.
    if (directTargetIds.length) {
      const ids = [...new Set(directTargetIds.map(id => bySegment.get(id)).filter((id): id is string => !!id))];
      edge({ hint: occurrence.targetHint ?? occurrence.exactMention, ids },
        occurrence.id.startsWith("def:") ? "defined_term" : "explicit_reference", statusOf(ids));
      return;
    }
    // Every other mention is read by the citation grammar and resolved by walking the provision tree. When the
    // structure model wrapped a citation inside a longer descriptive phrase ("the information referred to in
    // Articles 13 and 14", "section 3 of the Act"), extract every embedded citation inside the phrase.
    const directParsed = isWholeInstrumentSelfCitation(occurrence.exactMention) ? null : parseCitation(occurrence.exactMention);
    const parsedList = directParsed
      ? [directParsed]
      : citationsIn(occurrence.exactMention)
        .filter(found => !isWholeInstrumentSelfCitation(found.text))
        .map(found => parseCitation(found.text))
        .filter((item): item is NonNullable<typeof item> => Boolean(item));
    const readings: ResolvedTarget[] = parsedList.length
      ? parsedList.flatMap(item => resolveCitation(item, owner, provisions, levels.depths))
      : [{ hint: occurrence.exactMention, relative: false, ids: provisions.filter(provision =>
        citationKey(provision.canonicalCitation ?? "") === citationKey(occurrence.exactMention)).map(provision => provision.id) }];
    // A provision's own name printed inside it ("THE SCHEDULE" above its table) is its heading, not a citation.
    const ownName = (reading: ResolvedTarget) => owner && reading.ids.length === 1 && reading.ids[0] === owner.id &&
      (sameComponent(occurrence.exactMention, ownerHeadingName(owner)) ||
        sameComponent(occurrence.exactMention, owner.address?.at(-1) ?? owner.canonicalCitation ?? ""));
    for (const reading of readings) if (!ownName(reading)) edge(reading,
      reading.range ? "range_reference" : reading.relative ? "explicit_relative_reference" : "explicit_reference",
      reading.range ? (owner && reading.range.complete && reading.ids.length ? "proposed" : "unresolved") : statusOf(reading.ids));
  };
  candidate.references.forEach((reference, index) => addRelationship({ id: `model:${index}`,
    start: reference.start, end: reference.end, exactMention: reference.exactMention,
    targetHint: reference.targetHint }, "model", reference.targetSegmentIds, reference.resolutionStatus,
    reference.unresolvedTargets));
  // The pattern detector is a recall check: it adds mentions the model neither reported nor ruled out, and a
  // citation the model read only part of ("Sections 1798.100" of "Sections 1798.100, 1798.105, 1798.106").
  const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end;
  const modelEdges = relationships.slice();
  for (const occurrence of detection.references) {
    if ((candidate.dismissedMentions ?? []).some(mention => overlaps(mention, occurrence))) continue;
    const read = candidate.references.filter(reference => overlaps(reference, occurrence));
    const longer = read.length > 0 && (occurrence.start < Math.min(...read.map(r => r.start)) ||
      occurrence.end > Math.max(...read.map(r => r.end)));
    if (read.length && !longer) continue;
    const before = relationships.length;
    addRelationship(occurrence, "source_detector");
    if (!longer) continue;
    // Targets the model already linked from the same words are not repeated; the rest are new edges.
    const added = relationships.splice(before).filter(edge => !modelEdges.some(model => overlaps(model, edge) &&
      model.targetProvisionId && model.targetProvisionId === edge.targetProvisionId));
    relationships.push(...added);
    const owner = containingProvision(occurrence.start, occurrence.end, provisions);
    warnings.push(`citation_extent: ${JSON.stringify(owner?.address ?? [])}: the pattern detector read ` +
      `"${occurrence.exactMention}" where the structure model read only ${read.map(r => `"${r.exactMention}"`).join(", ")}`);
  }

  const profile = { instrumentName: candidate.profile?.instrumentName ?? null, selfNames: candidate.profile?.selfNames ?? [],
    levels: Object.fromEntries(levels.depths) };
  const provisionOf = (segmentId: string | null) => segmentId ? bySegment.get(segmentId) ?? null : null;
  const definitionScopes: DefinitionScopeClaim[] = (candidate.definitionScopes ?? []).map(scope => ({
    start: scope.start, end: scope.end, quote: scope.quote, introducesProvisionId: provisionOf(scope.introducesSegmentId),
    governsProvisionIds: scope.governsSegmentIds.map(provisionOf).filter((id): id is string => !!id),
    governsDocument: scope.governsDocument, unresolvedGoverns: scope.unresolvedGoverns }));
  // Scope problems are review flags on each definition; flagReview derives them from the same reading.
  const definitions = collectDefinitions({ provisions, definitionScopes, profile });
  if (definitions.length > 0) {
    const linkedTerms = new Set<string>();
    const occupiedByOwner = new Map<string, Array<{ start: number; end: number }>>();
    const terms = [...new Set(definitions.map(definition => definition.term))]
      .sort((a, b) => b.length - a.length);
    for (const term of terms) {
      const allVariants = termInflections(term);
      const escapedVariants = allVariants.map(v =>
        v.split(/\s+/).map(w => w.replace(/[.*+?^$\{}()|[\]\\]/g, "\\$&")).join("\\s+")
      );
      const regex = new RegExp(`\\b(?:${escapedVariants.join("|")})\\b`, "giu");
      for (const provision of provisions) {
        for (const match of provision.text.matchAll(regex)) {
          const located = singleSourceRange(provision, match.index!, match.index! + match[0].length);
          if (!located) continue;
          const { start, end } = located;
          const owner = containingProvision(start, end, provisions);
          if (!owner || owner.id !== provision.id || definitions.some(d => start >= d.start && start < d.end)) continue;
          const occupied = occupiedByOwner.get(owner.id) ?? [];
          if (occupied.some(span => span.start < end && start < span.end)) continue;
          let matches = definitions.filter(d =>
            d.provisionId !== owner.id &&
            allVariants.some(v => v.toLowerCase() === d.term.toLowerCase()) &&
            definitionApplies(d, owner, byId)
          );
          // Prefer the narrowest applicable scope, retaining ties as ambiguity.
          const scopeSize = (d: typeof definitions[number]) => d.scope === "document" ? Infinity :
            d.scopeProvisionIds.reduce((total, id) => total + byId.get(id)!.end - byId.get(id)!.start, 0);
          const minimum = Math.min(...matches.map(scopeSize));
          matches = matches.filter(d => scopeSize(d) === minimum);
          if (!matches.length) continue;
          occupied.push({ start, end });
          occupiedByOwner.set(owner.id, occupied);
          const edgeKey = JSON.stringify([owner.id, term.toLowerCase(),
            matches.map(d => d.provisionId).sort()]);
          if (linkedTerms.has(edgeKey)) continue;
          linkedTerms.add(edgeKey);
          addRelationship({
            id: `def:${term}:${start}`,
            start,
            end,
            exactMention: match[0],
            targetHint: term,
          }, "source_detector", matches.map(d => byId.get(d.provisionId)!.candidateSegmentId),
          matches.length === 1 ? "resolved" : "ambiguous");
        }
      }
    }
  }

  return flagReview(map, { schemaVersion: 1, sourceVersionId, textHash: map.textHash, provisions,
    relationships, unresolvedText, warnings, status: "candidate_ready", profile, definitionScopes });
}

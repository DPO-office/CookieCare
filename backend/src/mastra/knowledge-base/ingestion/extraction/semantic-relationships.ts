import { validateReconstruction } from "./validate-reconstruction.js";
import { sourceRangesForText, singleSourceRange } from "./owned-text.js";
import { z } from "zod";
import { hashRevision } from "../schemas/common.js";
import type { SourceMap } from "./source-map.js";
import type { DraftRelationship, ReconstructionDraft } from "./reconstruct.js";
import { flagReview } from "./review-flags.js";
import { containingProvision, inAttachment, resolveReferenceTargets } from "./reconstruct.js";
import { externalInstrumentForMention, namesOwnInstrument } from "./citation-expression.js";
import { groundedQuote, ownSourceRanges } from "./graph-evidence.js";
import { citationsIn } from "./reference-detection.js";
import { isSelfCitation, parseCitation, resolveCitation } from "./citation-grammar.js";
import type { SemanticEffect } from "./reconstruct.js";

export const SEMANTIC_ONTOLOGY_VERSION = "legal-relations-v3";
export const SEMANTIC_PROMPT_VERSION = "explicit-relations-v8-effect-direction";
/**
 * Characters of one discovery request. A larger window first narrows its citation list to the numbers it prints,
 * then is read in halves; only a window too small to halve that is still too large fails, and blocks.
 */
const DISCOVERY_LIMIT = 85_000;
const MIN_DISCOVERY_WINDOW = 500;

const Kind = z.enum(["refers_to", "defines", "exempts_from", "exception_to",
  "depends_on", "alternative_to", "interprets", "penalty_for", "defined_term"]);
const DecisionSchema = z.object({ links: z.array(z.object({
  relationId: z.string(), kind: Kind, role: z.string().min(1).max(500),
  evidenceQuote: z.string().min(1).max(500), effectQuote: z.string().max(500).nullish(),
  condition: z.string().max(2000).nullable().optional(),
  limitedRule: z.string().max(500).nullish(), limitedFor: z.string().max(500).nullish(),
})), issues: z.array(z.string()) });

export type SemanticKind = z.infer<typeof Kind>;
export const DiscoverySchema = z.object({ links: z.array(z.object({
  exactMention: z.string().min(1).max(300), targetCitation: z.string().min(1).max(180),
  kind: Kind, role: z.string().min(1).max(160), condition: z.string().max(400).nullable(),
  typeProposal: z.object({ name: z.string().min(1).max(80),
    definition: z.string().min(1).max(300) }).nullable(),
  evidenceQuote: z.string().min(1).max(500), effectQuote: z.string().max(500).nullish(),
  limitedRule: z.string().max(500).nullish(), limitedFor: z.string().max(500).nullish(),
})), issues: z.array(z.string()) });
export interface SemanticDiscoveryInput {
  sourceText: string;
  sourceCitation: string;
  parentContext: string;
  /** Citations the model may target. Ids stay out: they are long and the answer is matched by citation. */
  directory: string[];
  existingReferences: Array<{ exactMention: string; targetCitation: string | null }>;
}
export interface SemanticLink {
  id: string;
  relationId: string;
  sourceProvisionId: string;
  targetProvisionId: string;
  kind: SemanticKind;
  role: string;
  evidenceQuote: string;
  /** Operative words in the source provision that create the legal effect, e.g. "shall not apply". */
  effectQuote?: string | null;
  /** For exempts_from and exception_to: the words naming the rule whose reach is limited, and for whom. */
  limitedRule?: string | null;
  limitedFor?: string | null;
  evidenceStart: number;
  evidenceEnd: number;
  evidenceRanges?: Array<{ start: number; end: number }>;
  basis: "explicit";
  condition?: string | null;
  typeProposal?: { name: string; definition: string } | null;
  status: "proposed";
  ontologyVersion: typeof SEMANTIC_ONTOLOGY_VERSION;
}
export interface SemanticReport {
  ontologyVersion: typeof SEMANTIC_ONTOLOGY_VERSION;
  promptVersion: typeof SEMANTIC_PROMPT_VERSION;
  model: string | null;
  links: SemanticLink[];
  analyzedRelationIds: string[];
  notAnalyzedRelationIds: string[];
  issues: string[];
  modelCalls: number;
  discoveryUnits?: Array<{ sourceProvisionId: string; start: number;
    status: "analyzed" | "partial" | "failed"; accepted: number; rejected: number; unresolved: number }>;
}

export interface SemanticDecisionClient {
  model: string;
  discover?(input: SemanticDiscoveryInput, options?: { attempt: number }): Promise<unknown>;
  decide(input: { sourceText: string; sourceCitation: string;
    parentContext?: string;
    references: Array<{ relationId: string; exactMention: string;
      targetProvisionId: string; targetCitation: string; targetText: string }> },
    options?: { attempt: number }): Promise<unknown>;
}

export interface SemanticProgress {
  load?(inputHash: string): Promise<unknown | null>;
  save?(inputHash: string, decision: unknown): Promise<void>;
}

function makeLink(map: SourceMap, draft: ReconstructionDraft, relation: DraftRelationship,
  kind: SemanticKind, role: string, evidenceQuote: string): SemanticLink | null {
  const source = draft.provisions.find(provision => provision.id === relation.sourceProvisionId);
  const target = relation.targetProvisionId;
  if (!source || !target || relation.status !== "proposed" ||
    !draft.provisions.some(provision => provision.id === target)) return null;
  let offset = source.text.indexOf(evidenceQuote);
  const coversMention = (at: number, length: number) => sourceRangesForText(source, at, at + length)
    .some(r => r.start <= relation.start && r.end >= relation.end);
  while (offset >= 0 && !coversMention(offset, evidenceQuote.length))
    offset = source.text.indexOf(evidenceQuote, offset + 1);
  if (offset < 0) {
    const quote = groundedQuote(source.text, evidenceQuote);
    if (quote && coversMention(quote.start, quote.end - quote.start)) { offset = quote.start; evidenceQuote = quote.text; }
  }
  if (offset < 0 || !evidenceQuote.includes(relation.exactMention)) return null;
  const evidenceRanges = sourceRangesForText(source, offset, offset + evidenceQuote.length);
  if (!evidenceRanges.length) return null;
  const evidenceStart = evidenceRanges[0]!.start;
  return { id: hashRevision({ sourceVersionId: draft.sourceVersionId, relationId: relation.id,
      kind, role, evidenceStart, target }), relationId: relation.id,
    sourceProvisionId: source.id, targetProvisionId: target, kind, role,
    evidenceQuote, evidenceStart, evidenceEnd: evidenceRanges.at(-1)!.end, evidenceRanges,
    basis: "explicit", status: "proposed", ontologyVersion: SEMANTIC_ONTOLOGY_VERSION };
}

export async function enrichSemanticRelationships(map: SourceMap, draft: ReconstructionDraft,
  client?: SemanticDecisionClient, maxCalls = Number.MAX_SAFE_INTEGER, progress: SemanticProgress = {},
  limits: { discoveryCharacters?: number } = {}): Promise<{ draft: ReconstructionDraft; report: SemanticReport }> {
  const discoveryLimit = limits.discoveryCharacters ?? DISCOVERY_LIMIT;
  if (map.textHash !== draft.textHash) throw new Error("Semantic input does not match the source map");
  const links: SemanticLink[] = [];
  const issues: string[] = [];
  const analyzed = new Set<string>();
  const relationIssues = new Map<string, string[]>();
  const discoveryUnits: NonNullable<SemanticReport["discoveryUnits"]> = [];
  const byId = new Map(draft.provisions.map(provision => [provision.id, provision]));
  const structureProblems = draft.provisions.some(p => p.ownRanges)
    ? validateReconstruction(draft.sourceVersionId, map, draft).issues.filter(issue =>
      ["duplicate_ownership", "invalid_address", "hierarchy_cycle", "invalid_provision_span", "body_attachment_conflict"].includes(issue.code))
    : [];
  const unsafeOwners = new Set(draft.provisions.filter(p => structureProblems.some(i => i.detail.includes(p.id))).map(p => p.id));
  const blockedRelations = draft.relationships.filter(r => unsafeOwners.has(r.sourceProvisionId ?? "") || unsafeOwners.has(r.targetProvisionId ?? ""));
  for (const relation of blockedRelations) relationIssues.set(relation.id, ["Repair source ownership before interpreting this relationship"]);
  const eligible = draft.relationships.filter(relation => relation.status === "proposed" &&
    relation.sourceProvisionId && relation.targetProvisionId && relation.targetProvisionIds.length === 1 &&
    relation.relationType !== "defined_term" && !blockedRelations.includes(relation));
  let modelCalls = 0;
  if (client) {
    const pending = eligible.filter(relation => !analyzed.has(relation.id));
    process.stdout.write(`      → Semantic relationship analysis: ${pending.length} model-backed relation(s), ${analyzed.size} resolved deterministically\n`);
    let relationIndex = 0;
    for (const relation of pending) {
      relationIndex++;
      const source = byId.get(relation.sourceProvisionId!)!;
      const target = byId.get(relation.targetProvisionId!)!;
      const request = { sourceText: source.text, sourceCitation: source.canonicalCitation ?? source.label ?? source.kind,
        parentContext: source.inheritedParentIds.flatMap(id => {
          const parent = byId.get(id);
          return parent ? ownSourceRanges(parent, draft.provisions).map(range => map.text.slice(range.start, range.end)) : [];
        }).join("\n"),
        references: [{ relationId: relation.id, exactMention: relation.exactMention,
          targetProvisionId: target.id, targetCitation: target.canonicalCitation ?? target.label ?? target.kind,
          targetText: target.text }] };
      if (JSON.stringify(request).length > 100_000) {
        issues.push(`Semantic context exceeds limit for ${relation.id}; full source and target required`);
        relationIssues.set(relation.id, ["The semantic request exceeds the size limit, so it was not sent"]);
        process.stdout.write(`      ⚠ Semantic relation ${relationIndex}/${pending.length} skipped: context exceeds limit (${relation.id})\n`);
        continue;
      }
      const inputHash = hashRevision({ sourceVersionId: draft.sourceVersionId, textHash: map.textHash,
        prompt: SEMANTIC_PROMPT_VERSION, ontology: SEMANTIC_ONTOLOGY_VERSION, model: client.model, request });
      const cached = await progress.load?.(inputHash);
      for (let attempt = 0; attempt < 2; attempt++) {
        const usingCheckpoint = Boolean(cached && !attempt);
        const started = Date.now();
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        try {
          if (!usingCheckpoint) {
            if (modelCalls >= maxCalls) {
              issues.push(`Semantic budget pending: ${relation.id}`);
              relationIssues.set(relation.id, ["Semantic analysis did not run within the call budget"]);
              break;
            }
            modelCalls++;
            process.stdout.write(`      → Semantic relation ${relationIndex}/${pending.length}, attempt ${attempt + 1}/2: calling model (${relation.id})\n`);
            heartbeat = setInterval(() => process.stdout.write(
              `      … Semantic relation ${relationIndex}/${pending.length} still waiting after ${Math.round((Date.now() - started) / 1000)}s (${relation.id})\n`,
            ), 15_000);
          } else {
            process.stdout.write(`      ✓ Semantic relation ${relationIndex}/${pending.length} loaded from checkpoint (${relation.id})\n`);
          }
          const decision = DecisionSchema.parse(usingCheckpoint ? cached : await client.decide(request, { attempt: attempt + 1 }));
          const accepted: SemanticLink[] = [];
          for (const item of decision.links) {
            if (item.relationId !== relation.id) throw new Error(`Unknown semantic relation ${item.relationId}`);
            const link = makeLink(map, draft, relation, item.kind, item.role, item.evidenceQuote);
            if (!link) throw new Error(`Unsupported semantic evidence for ${item.relationId}`);
            link.effectQuote = item.effectQuote;
            if (item.condition) {
              const grounded = [source.text, ...source.inheritedParentIds.map(id => byId.get(id)?.text ?? "")]
                .map(text => groundedQuote(text, item.condition!)).find(Boolean);
              if (!grounded) throw new Error(`Unsupported semantic condition for ${item.relationId}`);
              link.condition = grounded.text;
            }
            const scopeTexts = [source.text, ...source.inheritedParentIds.map(id => byId.get(id)?.text ?? "")];
            for (const field of ["limitedRule", "limitedFor"] as const) {
              const value = item[field];
              if (!value) continue;
              const grounded = scopeTexts.map(text => groundedQuote(text, value)).find(Boolean);
              if (!grounded) throw new Error(`Unsupported semantic ${field} for ${item.relationId}`);
              link[field] = grounded.text;
            }
            accepted.push(link);
          }
          issues.push(...decision.issues.map(issue => `${relation.id}: ${issue}`));
          if (decision.issues.length) relationIssues.set(relation.id, decision.issues);
          links.push(...accepted);
          // A decision with issues is still a decision: save it so a resume never repeats the call.
          analyzed.add(relation.id);
          if (!usingCheckpoint) await progress.save?.(inputHash, decision);
          process.stdout.write(`      ✓ Semantic relation ${relationIndex}/${pending.length} completed in ${((Date.now() - started) / 1000).toFixed(1)}s (${accepted.length} link(s))\n`);
          break;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          process.stdout.write(`      ⚠ Semantic relation ${relationIndex}/${pending.length}, attempt ${attempt + 1}/2 failed after ${((Date.now() - started) / 1000).toFixed(1)}s: ${message}\n`);
          if (attempt === 1) {
            issues.push(`Semantic call for ${relation.id}: ${error instanceof Error ? error.message : String(error)}`);
            relationIssues.set(relation.id, [message]);
          }
        } finally { if (heartbeat) clearInterval(heartbeat); }
      }
    }
    process.stdout.write(`      ✓ Semantic relationship analysis finished: ${analyzed.size}/${eligible.length} analyzed, ${modelCalls} model call(s), ${issues.length} issue(s)\n`);
  }

  const discovered: DraftRelationship[] = [];
  const ownNames = [draft.profile?.instrumentName, ...(draft.profile?.selfNames ?? [])];
  const discoveryPending: string[] = [];
  if (client?.discover) {
    const directory = draft.provisions.filter(provision => provision.canonicalCitation)
      .map(provision => ({ id: provision.id, citation: provision.canonicalCitation!, kind: provision.kind }));
    const seen = new Set<string>();
    const candidates = draft.provisions.filter(provision =>
      (["section", "article", "rule", "table_row", "schedule"].includes(provision.kind) ||
        !provision.parentId && ["subsection", "paragraph", "point", "subparagraph", "definition", "illustration", "list_item"].includes(provision.kind) ||
        !provision.parentId && provision.kind === "unknown") &&
      provision.text.trim().length > 0 && !unsafeOwners.has(provision.id))
      .filter(provision => {
        const key = `${provision.start}:${provision.end}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    const sources = candidates.flatMap(provision => {
      const windows: Array<{ provision: typeof provision; start: number; textOffset: number; text: string }> = [];
      let offset = 0;
      while (offset < provision.text.length) {
        let end = Math.min(offset + 10_000, provision.text.length);
        if (end < provision.text.length) {
          const boundary = provision.text.lastIndexOf("\n", end);
          if (boundary > offset + 7_000) end = boundary + 1;
        }
        windows.push({ provision, start: sourceRangesForText(provision, offset, end)[0]?.start ?? provision.start, textOffset: offset,
          text: provision.text.slice(offset, end) });
        offset = end;
      }
      return windows;
    });
    const citations = [...new Set(directory.map(item => item.citation))];
    const byCitation = new Map<string, typeof directory>();
    for (const item of directory) {
      const key = item.citation.toLocaleLowerCase("en");
      byCitation.set(key, [...(byCitation.get(key) ?? []), item]);
    }
    /** Two halves of a window, cut at a line or word break near the middle. */
    const halves = (window: typeof sources[number]) => {
      const middle = Math.floor(window.text.length / 2);
      const line = window.text.lastIndexOf("\n", middle), word = window.text.lastIndexOf(" ", middle);
      const cutAt = line > window.text.length / 4 ? line + 1 : word > window.text.length / 4 ? word + 1 : middle;
      return [[0, cutAt], [cutAt, window.text.length]].map(([from, to]) => ({ provision: window.provision,
        textOffset: window.textOffset + from!, text: window.text.slice(from, to),
        start: sourceRangesForText(window.provision, window.textOffset + from!, window.textOffset + to!)[0]?.start ?? window.start }));
    };
    const queue = [...sources];
    while (queue.length) {
      const source = queue.shift()!;
      const sourceKey = `discovery:${source.provision.id}:${source.start}`;
      const ancestors = source.provision.inheritedParentIds.map(id => byId.get(id)).filter(p => !!p);
      const request: SemanticDiscoveryInput = {
        sourceText: source.text, sourceCitation: source.provision.canonicalCitation ??
          source.provision.label ?? source.provision.kind,
        parentContext: ancestors.flatMap(parent => ownSourceRanges(parent, draft.provisions)
          .map(range => map.text.slice(range.start, range.end))).join("\n"),
        directory: citations, existingReferences: draft.relationships.filter(relation =>
          relation.start >= source.start && relation.end <= source.start + source.text.length)
          .map(relation => ({ exactMention: relation.exactMention,
            targetCitation: relation.targetProvisionId ?
              byId.get(relation.targetProvisionId)?.canonicalCitation ?? null : null })),
      };
      // Too large with every citation: keep the ones this text can name, i.e. whose number it prints.
      if (JSON.stringify(request).length > discoveryLimit) {
        const printed = new Set(source.text.match(/\d+(?:\.\d+)*[A-Za-z]?/gu) ?? []);
        request.directory = citations.filter(citation => [...citation.matchAll(/\d+(?:\.\d+)*[A-Za-z]?/gu)]
          .some(number => printed.has(number[0])));
      }
      if (JSON.stringify(request).length > discoveryLimit && source.text.length >= 2 * MIN_DISCOVERY_WINDOW) {
        queue.unshift(...halves(source));
        continue;
      }
      if (JSON.stringify(request).length > discoveryLimit) {
        issues.push(`Discovery context exceeds limit for ${sourceKey}`);
        discoveryPending.push(sourceKey);
        discoveryUnits.push({ sourceProvisionId: source.provision.id, start: source.start,
          status: "failed", accepted: 0, rejected: 0, unresolved: 0 });
        continue;
      }
      const inputHash = hashRevision({ sourceVersionId: draft.sourceVersionId, textHash: map.textHash,
        prompt: SEMANTIC_PROMPT_VERSION, ontology: SEMANTIC_ONTOLOGY_VERSION, model: client.model,
        discovery: request });
      const cached = await progress.load?.(inputHash);
      let complete = false;
      const unit: NonNullable<SemanticReport["discoveryUnits"]>[number] = {
        sourceProvisionId: source.provision.id, start: source.start, status: "failed", accepted: 0, rejected: 0, unresolved: 0 };
      process.stdout.write(`      → Discovery ${discoveryUnits.length + 1}: ${request.sourceCitation}\n`);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          if (!cached || attempt) {
            if (modelCalls >= maxCalls) break;
            modelCalls++;
          }
          const decision = DiscoverySchema.parse(cached && !attempt ? cached :
            await client.discover(request, { attempt: attempt + 1 }));
          const accepted: Array<{ relation: DraftRelationship; link: SemanticLink }> = [];
          for (const item of decision.links) {
            const quote = groundedQuote(source.text, item.evidenceQuote);
            const mention = quote ? groundedQuote(quote.text, item.exactMention) : null;
            const condition = item.condition ? [source.text, ...ancestors.map(p => p.text)]
              .map(text => groundedQuote(text, item.condition!)).find(Boolean) : null;
            const limits = (["limitedRule", "limitedFor"] as const).map(field => item[field] ? [source.text,
              ...ancestors.map(p => p.text)].map(text => groundedQuote(text, item[field]!)).find(Boolean) ?? null : null);
            if (!quote || !mention || item.condition && !condition || limits.some((found, i) =>
              !found && item[(["limitedRule", "limitedFor"] as const)[i]!])) {
              issues.push(`${sourceKey}: unsupported exact quote or condition`);
              unit.rejected++;
              continue;
            }
            const quoteOffset = quote.start, mentionOffset = mention.start;
            item.evidenceQuote = quote.text; item.exactMention = mention.text;
            if (condition) item.condition = condition.text;
            item.limitedRule = limits[0]?.text ?? null; item.limitedFor = limits[1]?.text ?? null;
            const located = singleSourceRange(source.provision, source.textOffset + quoteOffset + mentionOffset,
              source.textOffset + quoteOffset + mentionOffset + item.exactMention.length);
            if (!located) { issues.push(`${sourceKey}: mention crosses disjoint source pieces`); unit.rejected++; continue; }
            const { start, end } = located;
            const evidenceRanges = sourceRangesForText(source.provision, source.textOffset + quoteOffset,
              source.textOffset + quoteOffset + item.evidenceQuote.length);
            if (map.text.slice(start, end) !== item.exactMention) {
              issues.push(`${sourceKey}: quote has no matching source offset`);
              continue;
            }
            const owner = containingProvision(start, end, draft.provisions);
            if (!owner) {
              issues.push(`${sourceKey}: citation has no owning provision`);
              unit.rejected++;
              continue;
            }
            if (namesOwnInstrument(item.targetCitation, ownNames) && !citationsIn(item.targetCitation).length) {
              issues.push(`${sourceKey}: "${item.exactMention}" names the instrument itself, not a provision; not linked`);
              continue;
            }
            const instrument = externalInstrumentForMention(map.text, start, end, ownNames) ??
              externalInstrumentForMention(item.targetCitation, 0, item.targetCitation.length, ownNames);
            const targets = instrument ? [] : resolveReferenceTargets(item.targetCitation, owner, draft.provisions);
            if (targets.length !== 1) {
              const external = !!instrument || /\b(?:Act|Code|Regulation|Directive|Convention)\b.*\b\d{4}\b/iu
                .test(item.targetCitation);
              const id = hashRevision({ sourceVersionId: draft.sourceVersionId, source: owner.id,
                targetHint: item.targetCitation, start, end, discovery: SEMANTIC_PROMPT_VERSION });
              if (!draft.relationships.some(relation => relation.id === id) &&
                  !discovered.some(relation => relation.id === id)) discovered.push({
                id, occurrenceId: sourceKey, sourceProvisionId: owner.id,
                targetProvisionId: null, targetProvisionIds: targets.map(target => target.id),
                exactMention: item.exactMention, start, end,
                status: external ? "external_unavailable" : targets.length ? "ambiguous" : "unresolved",
                relationType: external ? "external_reference" : item.kind,
                detectedBy: ["model"], targetHint: item.targetCitation,
                externalTarget: external ? { instrumentHint: instrument ?? item.targetCitation,
                  provisionHint: item.targetCitation, versionStatus: "unresolved", availability: "unavailable" } : null,
                rangeTarget: null, semanticRole: item.role, semanticCondition: item.condition,
                semanticStatus: "needs_review", semanticEvidence: { start: evidenceRanges[0]!.start,
                  end: evidenceRanges.at(-1)!.end, sourceRanges: evidenceRanges,
                  exactQuote: item.evidenceQuote },
              });
              issues.push(`${sourceKey}: target ${item.targetCitation} is missing or ambiguous`);
              unit.unresolved++;
              continue;
            }
            const target = targets[0]!;
            if (target.id === owner.id && !isSelfCitation(item.exactMention)) {
              issues.push(`${sourceKey}: self-link rejected: "${item.exactMention}" is ${owner.canonicalCitation ?? owner.id}'s ` +
                `own wording, not a citation of it`);
              continue;
            }
            const existing = [...draft.relationships, ...discovered].find(relation =>
              relation.status === "proposed" && relation.targetProvisionIds.length === 1 &&
              relation.sourceProvisionId === owner.id && relation.targetProvisionId === target.id &&
              relation.start === start && relation.end === end);
            const relation: DraftRelationship = existing ?? {
              id: hashRevision({ sourceVersionId: draft.sourceVersionId, source: owner.id,
                target: target.id, start, end, discovery: SEMANTIC_PROMPT_VERSION }),
              occurrenceId: sourceKey, sourceProvisionId: owner.id, targetProvisionId: target.id,
              targetProvisionIds: [target.id], exactMention: item.exactMention, start, end,
              status: "proposed", relationType: item.kind, detectedBy: ["model"],
              referenceType: item.kind === "defined_term" ? "defined_term" : "explicit_reference",
              targetHint: item.targetCitation, externalTarget: null, rangeTarget: null,
            };
            const evidenceStart = evidenceRanges[0]!.start;
            const link: SemanticLink = { id: hashRevision({ relationId: relation.id,
              kind: item.kind, role: item.role, evidenceStart }), relationId: relation.id,
              sourceProvisionId: owner.id, targetProvisionId: target.id, kind: item.kind,
              role: item.role, condition: item.condition, evidenceQuote: item.evidenceQuote,
              effectQuote: item.effectQuote, limitedRule: item.limitedRule, limitedFor: item.limitedFor,
              typeProposal: item.typeProposal,
              evidenceStart, evidenceEnd: evidenceRanges.at(-1)!.end, evidenceRanges,
              basis: "explicit", status: "proposed", ontologyVersion: SEMANTIC_ONTOLOGY_VERSION };
            if (item.typeProposal) issues.push(`${sourceKey}: proposed ontology type ${item.typeProposal.name} requires review`);
            accepted.push({ relation, link });
          }
          for (const item of accepted) {
            if (!draft.relationships.some(relation => relation.id === item.relation.id) &&
                !discovered.some(relation => relation.id === item.relation.id)) discovered.push(item.relation);
            if (!links.some(link => link.relationId === item.link.relationId &&
                link.kind === item.link.kind && link.role === item.link.role)) links.push(item.link);
          }
          unit.accepted = accepted.length;
          issues.push(...decision.issues.map(issue => `${sourceKey}: ${issue}`));
          if (!cached || attempt) await progress.save?.(inputHash, decision);
          unit.status = unit.rejected || unit.unresolved || decision.issues.length ? "partial" : "analyzed";
          complete = true;
          break;
        } catch (error) {
          if (attempt === 1) issues.push(`${sourceKey}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!complete) discoveryPending.push(sourceKey);
      discoveryUnits.push(unit);
      process.stdout.write(`      ✓ Discovery: ${unit.accepted} accepted, ${unit.rejected} rejected, ${unit.unresolved} unresolved\n`);
    }
  }

  /**
   * A legal effect (exemption, exception, dependency...) must rest on operative words the source provision
   * itself contains, beyond the citation. A mention in a heading, margin note or footnote never qualifies.
   */
  const operative = (link: SemanticLink, relation: DraftRelationship): boolean => {
    if (link.kind === "refers_to" || link.kind === "defined_term") return true;
    const source = byId.get(link.sourceProvisionId);
    if (!source || !link.effectQuote || inAttachment(source, relation.start, relation.end)) return false;
    if (!link.effectQuote.replace(relation.exactMention, "").trim()) return false;
    const ownText = ownSourceRanges(source, draft.provisions).map(range => map.text.slice(range.start, range.end)).join("\n");
    return Boolean(groundedQuote(ownText, link.effectQuote));
  };
  const depths = new Map(Object.entries(draft.profile?.levels ?? {}));
  const cite = (id: string) => byId.get(id)?.canonicalCitation ?? byId.get(id)?.label ?? id;
  const lineage = (id: string) => {
    const chain: string[] = [];
    for (let at = byId.get(id); at && !chain.includes(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) chain.push(at.id);
    return chain;
  };
  /**
   * Which way a carve-out points, read from the rule the model says is limited. exempts_from stops the target
   * applying, so the limited rule must be the target or contain it. exception_to keeps the target out of a
   * limitation, so the limited rule cannot be the target alone. "This subdivision shall not apply to Section
   * 1798.150" limits subdivision (m), so calling its link to 1798.150 exempts_from reverses the law.
   */
  const effectOf = (link: SemanticLink, relation: DraftRelationship): { effect: SemanticEffect; problem: string | null } | null => {
    if (link.kind !== "exempts_from" && link.kind !== "exception_to") return null;
    const source = byId.get(link.sourceProvisionId) ?? null, target = link.targetProvisionId;
    const rule = link.limitedRule ?? null;
    const named = rule ? [...new Set([...citationsIn(rule).flatMap(citation => {
      const parsed = parseCitation(citation.text);
      return parsed ? resolveCitation(parsed, source, draft.provisions, depths).flatMap(found => found.ids) : [];
    }), ...(rule.includes(relation.exactMention) ? [target] : [])])] : [];
    const reversed = named.length > 0 && (link.kind === "exempts_from"
      ? !named.some(id => lineage(target).includes(id)) : named.every(id => id === target));
    const effect: SemanticEffect = { limitedRule: rule, limitedRuleIds: named, limitedFor: link.limitedFor ?? null,
      direction: reversed ? "reversed" : named.length ? "agrees" : "unchecked" };
    const problem = !rule ? `${link.kind} names no limited rule, so its direction is unchecked` : !reversed ? null :
      link.kind === "exempts_from"
        ? `exempts_from says ${cite(target)} stops applying, but the rule limited is "${rule}" (${named.map(cite).join(", ")}); it may be exception_to`
        : `exception_to says ${cite(target)} is carved out of the limited rule, but "${rule}" is ${cite(target)} itself; it may be exempts_from`;
    return { effect, problem };
  };
  const eligibleIds = new Set(eligible.map(relation => relation.id));
  const enriched = { ...draft, relationships: [...draft.relationships, ...discovered].map(relation => {
    // Skipped for size, out of budget or failed twice: nobody checked what this edge means.
    if (client && eligibleIds.has(relation.id) && !analyzed.has(relation.id)) return { ...relation,
      semanticStatus: "not_analyzed" as const, semanticIssues: relationIssues.get(relation.id) ?? ["Semantic analysis did not run"] };
    const interpretations = links.filter(item => item.relationId === relation.id);
    const unsupported = interpretations.filter(item => !operative(item, relation));
    const supported = interpretations.filter(item => !unsupported.includes(item));
    const specific = supported.filter(item => item.kind !== "refers_to");
    const kinds = new Set(specific.map(item => item.kind));
    const conflict = kinds.size > 1 || (specific.length > 0 && supported.some(item => item.kind === "refers_to"));
    const problems = [...(relationIssues.get(relation.id) ?? []),
      ...(unsupported.length ? ["The proposed legal meaning needs operative wording in the provision's own text"] : []),
      ...(conflict ? ["Conflicting semantic kinds require adjudication"] : [])];
    // Retain specific source-grounded meaning. Generic discovery cannot erase it.
    const link = [...(conflict ? [] : supported)].sort((a, b) =>
      Number(Boolean(b.condition)) - Number(Boolean(a.condition)))[0];
    const direction = link ? effectOf(link, relation) : null;
    if (direction?.problem) problems.push(direction.problem);
    if (problems.length) issues.push(`${relation.id}: ${problems.join("; ")}`);
    return link ? { ...relation, referenceType: relation.referenceType ?? relation.relationType,
      relationType: link.kind, semanticRole: link.role,
      semanticCondition: link.condition ?? null,
      semanticIssues: problems,
      ...(direction ? { semanticEffect: direction.effect } : {}),
      semanticStatus: problems.length || link.typeProposal ? "needs_review" as const : "proposed" as const,
      semanticEvidence: { start: link.evidenceStart,
        end: link.evidenceEnd, sourceRanges: link.evidenceRanges, exactQuote: link.evidenceQuote } } : problems.length
        ? { ...relation, relationType: relation.referenceType ?? "explicit_reference", semanticStatus: "needs_review" as const, semanticIssues: problems } : relation;
  }), warnings: [...draft.warnings, ...discoveryUnits.flatMap(unit => {
    const address = JSON.stringify(byId.get(unit.sourceProvisionId)?.address ?? []);
    if (unit.status === "failed") return [`relations_not_checked: ${address}: ` +
      `relationship discovery failed for the text starting at ${unit.start}`];
    return unit.rejected ? [`relations_partly_checked: ${address}: ${unit.rejected} proposed link(s) in the text ` +
      `starting at ${unit.start} were rejected because their quotes are not in the source`] : [];
  })] };
  // Semantic decisions change edges, so review flags are derived again from the enriched draft.
  return { draft: flagReview(map, enriched), report: { ontologyVersion: SEMANTIC_ONTOLOGY_VERSION,
    promptVersion: SEMANTIC_PROMPT_VERSION, model: client?.model ?? null,
    links, analyzedRelationIds: [...analyzed],
    notAnalyzedRelationIds: [...eligible.filter(relation => !analyzed.has(relation.id)).map(relation => relation.id),
      ...discoveryPending, ...blockedRelations.map(r => r.id)],
    issues, modelCalls, discoveryUnits } };
}

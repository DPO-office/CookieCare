import type { SourceMap } from "./source-map.js";
import type { DraftProvision, DraftRelationship, ReconstructionDraft } from "./reconstruct.js";
import { collectDefinitions } from "./definitions.js";
import { isSelfCitation, parseCitation, resolveCitation } from "./citation-grammar.js";
import { addressKey } from "./outline.js";
import type { SourceValidationIssue } from "./validate-reconstruction.js";

/**
 * A reason a reviewer must look at one provision or edge. Blocking: text may be lost or wrong, or the graph is
 * missing a link. Advisory: worth a look; nothing is known to be wrong.
 */
export interface ReviewFlag {
  code: string;
  severity: "blocking" | "advisory";
  message: string;
  evidence?: { start: number; end: number; text: string };
  /** Set when the flag belongs to an edge, also when it is shown on the edge's source provision. */
  relationshipId?: string;
}

/**
 * Structure check findings that are only worth a look. Every other finding blocks, including codes added later:
 * a check nobody has classified must not let its item through unseen.
 */
const ADVISORY_STRUCTURE = new Set(["inferred_number", "unknown_mention", "unanswered_mention",
  // Discovery did run here; only claims whose quotes are not in the source were dropped. A discovery unit that
  // failed outright ("relations_not_checked") blocks: nobody looked for the links its text holds.
  "relations_partly_checked",
  // Level words the outline and the citations disagree on are not used to resolve anything, so nothing rests on them.
  "profile_conflict",
  // Blocks the outline left out as page furniture: the claim could hide law text, so it is shown for a look.
  "page_furniture"]);
/** Warnings reported through another flag: edges carry reference problems, gaps carry unowned text. */
const REPORTED_ELSEWHERE = /^(unresolved_target|Reference needs review|Unclassified source text|missing_parent:)\b/u;
/** Headings that group the provisions printed after them. */
const CONTAINERS = new Set(["chapter", "part", "title", "division"]);
/** Kinds that legitimately stand at the top level even after a heading. */
const TOP_LEVEL = new Set([...CONTAINERS, "schedule", "annex", "preamble", "recital", "footnote"]);
/** Kinds that change what the law requires; an unconfirmed one must not reach the graph unseen. */
const LEGAL_EFFECTS = new Set(["exempts_from", "exception_to", "exception_to_exemption", "conditional_exemption",
  "notification_dependent_exemption", "depends_on", "penalty_for", "alternative_to", "interprets"]);

/** Definition scopes that are not confirmed by two independent readings of the same sentence. */
const DEFINITION_SCOPE_FLAGS: Record<string, { code: string; severity: ReviewFlag["severity"] } | undefined> = {
  conflict: { code: "definition_scope_conflict", severity: "blocking" },
  unclaimed: { code: "definition_scope_unclaimed", severity: "blocking" },
  unresolved: { code: "definition_scope", severity: "blocking" },
  // One reading stands on a quoted sentence that names the scope; worth a look, nothing known to be wrong.
  claim_only: { code: "definition_scope_unchecked", severity: "advisory" },
  quote_only: { code: "definition_scope_unchecked", severity: "advisory" },
};

/** Validation findings that mean the saved text or hierarchy is wrong; the rest are evidence to check. */
const BLOCKING_VALIDATION = new Set<SourceValidationIssue["code"]>(["invalid_provision_span", "invalid_address",
  "body_attachment_conflict", "duplicate_ownership", "invalid_parent_containment", "hierarchy_cycle",
  "invalid_source_location", "duplicate_citation"]);
/** Covered by the flags flagReview derives from the same evidence. */
const DERIVED_VALIDATION = new Set<SourceValidationIssue["code"]>(["unknown_structure", "unresolved_reference",
  "unclassified_text"]);

/** A validation finding about one provision, as a flag on it; null when flagReview already reports it. */
export function validationFlag(issue: SourceValidationIssue): ReviewFlag | null {
  if (DERIVED_VALIDATION.has(issue.code)) return null;
  return { code: issue.code, severity: BLOCKING_VALIDATION.has(issue.code) ? "blocking" : "advisory",
    message: issue.detail, ...(issue.relationshipId ? { relationshipId: issue.relationshipId } : {}) };
}

const isBlocking = (flags: ReviewFlag[]) => flags.some(flag => flag.severity === "blocking");
const unique = (flags: ReviewFlag[]) => [...new Map(flags.map(flag =>
  [`${flag.code}|${flag.relationshipId ?? ""}|${flag.evidence?.start ?? ""}|${flag.message}`, flag])).values()];

/**
 * Wording right after a mention that continues the same citation: a chain ("paragraph (2)" + " of subdivision (m)
 * of Section 1798.145") or a list (" and 1798.115", ", (4)", " to 22"). The mention alone then names the wrong item.
 */
const CHAIN = /^\s+of\s+(?:this\s+)?(?:sub)?(?:section|subdivision|paragraph|subparagraph|clause|subclause|article|rule|part|chapter|title|division|schedule|annex)s?\b/iu;
const LIST = /^(?:\s*,\s*(?:and\s+|or\s+)?|\s+(?:and|or|to|through)\s+)(?:\d+(?:\.\d+)+|\(\s*[0-9A-Za-z]{1,4}\s*\))/u;

/** The rest of a citation chain after a mention: " of subdivision (a) of Section 1798.185". */
const CHAIN_REST = /^(?:\s+of\s+(?:th(?:is|e)\s+)?[A-Za-z-]+(?:\s+(?:\(\s*[A-Za-z0-9]{1,6}\s*\)|\d+(?:\.\d+)*[A-Za-z]{0,3}(?:\s*\(\s*[A-Za-z0-9]{1,6}\s*\))*))?)+/u;

/** Whether the edge already points where the whole chain points, so the short mention is only how it was quoted. */
function chainAgrees(relation: DraftRelationship, text: string, provisions: DraftProvision[]): boolean {
  const rest = CHAIN_REST.exec(text.slice(relation.end, relation.end + 200))?.[0];
  const parsed = rest ? parseCitation(relation.exactMention + rest) : null;
  if (!parsed || !relation.targetProvisionIds.length) return false;
  const owner = provisions.find(provision => provision.id === relation.sourceProvisionId) ?? null;
  const named = resolveCitation(parsed, owner, provisions).flatMap(target => target.ids);
  return named.length === relation.targetProvisionIds.length && named.every(id => relation.targetProvisionIds.includes(id));
}

/** What a legal effect does, in the source's words, so a reviewer can see its direction at a glance. */
function effectSummary(relation: DraftRelationship, provisions: DraftProvision[]): string {
  const parts: string[] = [];
  const effect = relation.semanticEffect;
  if (effect?.limitedRule) {
    const named = effect.limitedRuleIds.map(id => provisions.find(p => p.id === id)?.canonicalCitation ?? id);
    parts.push(`limits "${effect.limitedRule}"${named.length ? ` (${named.join(", ")})` : ""}`);
  }
  if (effect?.limitedFor) parts.push(`for "${effect.limitedFor}"`);
  if (relation.semanticCondition) parts.push(`when "${relation.semanticCondition}"`);
  return parts.length ? ` — ${parts.join("; ")}` : "";
}

function relationshipFlags(relation: DraftRelationship, text: string, siblings: DraftRelationship[],
  provisions: DraftProvision[]): ReviewFlag[] {
  const flags: ReviewFlag[] = [];
  const add = (code: string, severity: ReviewFlag["severity"], message: string) =>
    flags.push({ code, severity, message, relationshipId: relation.id,
      evidence: { start: relation.start, end: relation.end, text: relation.exactMention } });
  if (!relation.sourceProvisionId) add("no_source_provision", "blocking", `"${relation.exactMention}" is outside every provision`);
  // "this subdivision" printed in the subdivision is a true citation of itself; any other self-link is a misreading.
  if (relation.sourceProvisionId && relation.targetProvisionIds.includes(relation.sourceProvisionId)) {
    if (isSelfCitation(relation.exactMention)) add("self_citation", "advisory", `"${relation.exactMention}" cites the provision it is printed in`);
    else add("self_reference", "blocking", `"${relation.exactMention}" is linked to the provision that contains it`);
  }
  const after = text.slice(relation.end, relation.end + 80);
  const list = LIST.exec(after);
  // A list item another edge already covers (either starting after this mention or enclosing the full list) is fine;
  // a chain always means this mention is only a fragment.
  const listCovered = list && siblings.some(other => other !== relation &&
    ((other.start >= relation.end && other.start <= relation.end + list[0].length) ||
     (other.start <= relation.start && other.end >= relation.end + list[0].length)));
  if ((CHAIN.test(after) && !chainAgrees(relation, text, provisions)) || (list && !listCovered)) add("partial_citation", "blocking",
    `The citation continues after "${relation.exactMention}" ("${after.slice(0, 40).trim()}…"), so its target may be wrong or incomplete`);
  const effect = effectSummary(relation, provisions);
  if (LEGAL_EFFECTS.has(relation.relationType) && relation.semanticStatus !== "needs_review")
    add("legal_effect_unverified", "blocking", `${relation.relationType} changes what the law requires; a reviewer must confirm it${effect}`);
  if (relation.semanticEffect?.direction === "reversed") add("effect_direction", "blocking",
    `${relation.relationType} points the wrong way for the rule it limits${effect}`);
  // The pattern detector alone is no evidence that a mention is a reference; only a confirmed one blocks.
  const confirmed = relation.detectedBy.includes("model") || relation.occurrenceId.startsWith("def:");
  const named = relation.targetHint && relation.targetHint !== relation.exactMention ? ` (${relation.targetHint})` : "";
  if (relation.status === "unresolved") add("unresolved_target", confirmed ? "blocking" : "advisory",
    `No target found for "${relation.exactMention}"${named}`);
  if (relation.status === "ambiguous") add("ambiguous_target", confirmed ? "blocking" : "advisory",
    `"${relation.exactMention}" matches ${relation.targetProvisionIds.length} provisions`);
  if (relation.status === "external_unavailable") add("external_unavailable", "advisory",
    `"${relation.exactMention}" refers to ${relation.externalTarget?.instrumentHint ?? "another instrument"}, which is not in the knowledge base`);
  if (relation.detectedBy.length === 1 && relation.detectedBy[0] === "source_detector" && !relation.occurrenceId.startsWith("def:"))
    add("detector_only", "advisory", `Only the pattern detector found "${relation.exactMention}"; the structure model did not confirm it`);
  if (relation.semanticStatus === "not_analyzed") add("semantic_not_run", "blocking",
    `What this link means was never checked: ${relation.semanticIssues?.join("; ") || "semantic analysis did not run"}`);
  if (relation.semanticStatus === "needs_review") {
    const why = relation.semanticIssues?.join("; ") || "the legal meaning is unconfirmed";
    if (LEGAL_EFFECTS.has(relation.relationType)) add("unconfirmed_legal_effect", "blocking", `${relation.relationType}: ${why}${effect}`);
    else add("semantic_unconfirmed", "advisory", why);
  }
  return flags;
}

/** The provision whose text shares a Docling block with the gap: the text was dropped from inside it. */
function gapOwner(map: SourceMap, provisions: DraftProvision[], gap: { start: number; end: number }) {
  const blocks = map.spans.filter(span => span.start < gap.end && span.end > gap.start);
  const holds = (p: DraftProvision) => (p.ownRanges ?? []).some(range =>
    blocks.some(block => range.start < block.end && range.end > block.start));
  return provisions.filter(holds).sort((a, b) => a.text.length - b.text.length)[0] ?? null;
}

/**
 * The numbering style of a printed label: "(lower)", "(number)", "number." and so on. "(i)", "(v)" and "(x)" can
 * be letters or Roman numerals; they take the one style their unambiguous siblings share, else they stay unknown.
 */
function labelStyle(label: string | undefined, siblings: Array<string | undefined> = []): string | null {
  const match = /^(\()?\s*([0-9]+|[a-z]{1,3}|[A-Z]{1,3})\s*(\))?(\.)?$/u.exec(label?.trim() ?? "");
  if (!match) return null;
  const value = match[2]!;
  if (/^[ivxlcdm]+$/iu.test(value)) {
    const known = new Set(siblings.filter(sibling => sibling !== label).map(sibling => labelStyle(sibling)).filter(Boolean));
    return known.size === 1 ? [...known][0]! : null;
  }
  const kind = /\d/u.test(value) ? "number" : value === value.toLowerCase() ? "lower" : "upper";
  return `${match[1] ?? ""}${kind}${match[3] ?? ""}${match[4] ?? ""}`;
}

/** The provision printed closest before a position, for text no provision holds. */
function nearestBefore(provisions: DraftProvision[], start: number) {
  const placed = provisions.filter(p => p.ownRanges?.length);
  return placed.filter(p => p.start <= start).sort((a, b) => b.start - a.start || a.text.length - b.text.length)[0] ??
    [...placed].sort((a, b) => a.start - b.start)[0] ?? null;
}

/**
 * Derive every review flag from the draft's own evidence and set each item's status from them. Pure and
 * repeatable: run it after any stage that changes the draft. Edge flags are also shown on the edge's source
 * provision, because provisions are what reviewers approve.
 */
export function flagReview(map: SourceMap, draft: ReconstructionDraft): ReconstructionDraft {
  const flags = new Map<string, ReviewFlag[]>(draft.provisions.map(p => [p.id, []]));
  const add = (provisionId: string, flag: ReviewFlag) => flags.get(provisionId)?.push(flag);
  const hasChildren = new Set(draft.provisions.map(p => p.parentId).filter((id): id is string => !!id));
  const byAddress = new Map(draft.provisions.filter(p => p.address).map(p => [addressKey(p.address!), p.id]));
  const byId = new Map(draft.provisions.map(p => [p.id, p]));
  const childrenOf = new Map<string, DraftProvision[]>();
  for (const p of draft.provisions) childrenOf.set(p.parentId ?? "", [...(childrenOf.get(p.parentId ?? "") ?? []), p]);
  const inOrder = [...draft.provisions].sort((a, b) => a.start - b.start);
  const containers = inOrder.filter(p => CONTAINERS.has(p.kind));
  const documentStart = inOrder.find(p => p.ownRanges?.length);

  for (const provision of draft.provisions) {
    const address = provision.address ?? [];
    if (!provision.parentId && address.length > 1) add(provision.id, { code: "missing_parent", severity: "blocking",
      message: `Its parent ${JSON.stringify(address.slice(0, -1))} was not found, so it is not placed in the hierarchy` });
    // A section printed after "TITLE 1.81.5" but left at the top level is outside the Title it belongs to.
    const heading = !provision.parentId && !TOP_LEVEL.has(provision.kind) ?
      containers.filter(container => container.start < provision.start).at(-1) : undefined;
    if (heading) add(provision.id, { code: "outside_heading", severity: "blocking",
      message: `Printed after "${heading.canonicalCitation ?? heading.label}" but not placed under it` });
    // "(w)" under "(a)": items numbered alike are siblings, so this one hangs under the wrong parent.
    const parent = provision.parentId ? byId.get(provision.parentId) : undefined;
    const labels = (id: string | null | undefined) => (childrenOf.get(id ?? "") ?? []).map(child => child.address?.at(-1));
    const style = labelStyle(address.at(-1), labels(provision.parentId));
    if (parent && style && style === labelStyle(parent.address?.at(-1), labels(parent.parentId))) add(provision.id, { code: "wrong_parent",
      severity: "blocking", message: `"${address.at(-1)}" is numbered like its parent "${parent.address?.at(-1)}", so it is probably its sibling` });
    if (provision.kind === "unknown") add(provision.id, { code: "unknown_structure", severity: "blocking",
      message: "The structure model could not classify this text" });
    // A parent whose words all belong to its sub-items owns nothing directly; that is normal.
    if (!provision.ownRanges?.length && !hasChildren.has(provision.id)) add(provision.id, { code: "missing_ownership",
      severity: "blocking", message: "This provision owns no source text" });
    if (provision.incompleteStructure) add(provision.id, { code: "incomplete_structure", severity: "blocking",
      message: "The structure model did not return a complete answer; the section is kept whole" });
  }
  // Every other warning lands on a provision: the unit its address names, else that unit's nearest existing
  // ancestor, else the owner of the source block it cites, else the document's first provision.
  const blockOwner = (index: number) => {
    const block = map.spans[index];
    return block ? (gapOwner(map, draft.provisions, block) ?? nearestBefore(draft.provisions, block.start))?.id : undefined;
  };
  const ancestor = (address: string[]) => {
    for (let length = address.length; length > 0; length--) {
      const id = byAddress.get(addressKey(address.slice(0, length)));
      if (id) return id;
    }
    return undefined;
  };
  for (const warning of draft.warnings) {
    if (REPORTED_ELSEWHERE.test(warning)) continue;
    const match = /^([a-z_]+): (?:(\[[^\]]*\]): )?(?:([a-z_]+):)?/u.exec(warning);
    const code = match?.[1] === "outline_review" || match?.[1] === "section_review" ? match[3] ?? match[1] : match?.[1] ?? "unclassified_warning";
    // An unanswered mention check leaves its edge detector-only, which flags it already.
    if (code === "mention_check") continue;
    let address: string[] = [];
    try { address = JSON.parse(match?.[2] ?? /\[[^\]]*\]/u.exec(warning)?.[0] ?? "[]") as string[]; } catch { /* no address */ }
    // Source blocks are cited by id ("src:131") or, in Docling's notes, by item reference ("#/texts/405").
    const block = /src:(\d+)/u.exec(warning)?.[1], item = /#\/[a-z_]+\/\d+/u.exec(warning)?.[0];
    const blockIndex = block ? Number(block) : item ? map.spans.findIndex(span => span.itemRef === item) : -1;
    const id = ancestor(address) ?? blockOwner(blockIndex) ?? documentStart?.id;
    if (id) add(id, { code, severity: ADVISORY_STRUCTURE.has(code) ? "advisory" : "blocking",
      message: warning.replace(/^[a-z_]+: /u, "") });
  }
  // A definition applied in the wrong place links its term to the wrong uses, or to none.
  for (const definition of collectDefinitions(draft)) {
    if (!definition.termFound) add(definition.provisionId, { code: "definition_term_not_found", severity: "blocking",
      message: `The structure model says this defines "${definition.term}", but the term is not printed here` });
    if (definition.detectedBy === "pattern") add(definition.provisionId, { code: "definition_detector_only", severity: "advisory",
      message: `Only the pattern scanner found the definition of "${definition.term}"; the structure model did not name it` });
    const flag = DEFINITION_SCOPE_FLAGS[definition.basis];
    if (flag) add(definition.provisionId, { code: flag.code, severity: flag.severity,
      message: `Where "${definition.term}" applies: ${definition.note ?? flag.code}` });
  }
  for (const gap of draft.unresolvedText) {
    const evidence = { start: gap.start, end: gap.end, text: gap.text.trim().slice(0, 240) };
    const owner = gapOwner(map, draft.provisions, gap);
    if (owner) { add(owner.id, { code: "unowned_text", severity: "blocking",
      message: "Text in this provision's source block belongs to no provision", evidence }); continue; }
    const nearest = nearestBefore(draft.provisions, gap.start);
    if (nearest) add(nearest.id, { code: "unclassified_text", severity: "advisory",
      message: "Text near this provision belongs to no provision", evidence });
  }

  const bySource = new Map<string, DraftRelationship[]>();
  for (const relation of draft.relationships) bySource.set(relation.sourceProvisionId ?? "",
    [...(bySource.get(relation.sourceProvisionId ?? "") ?? []), relation]);
  const relationships = draft.relationships.map(relation => {
    const own = relationshipFlags(relation, map.text, bySource.get(relation.sourceProvisionId ?? "") ?? [], draft.provisions);
    if (relation.sourceProvisionId) for (const flag of own) add(relation.sourceProvisionId, flag);
    return { ...relation, reviewFlags: own };
  });
  const provisions = draft.provisions.map(provision => {
    const reviewFlags = unique(flags.get(provision.id)!);
    return { ...provision, reviewFlags, status: isBlocking(reviewFlags) ? "needs_review" as const : "candidate" as const };
  });
  const open = provisions.some(p => p.status === "needs_review") || relationships.some(r => isBlocking(r.reviewFlags));
  return { ...draft, provisions, relationships, status: open ? "needs_review" : "candidate_ready" };
}

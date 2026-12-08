import type { ReviewFlag, ReviewProvision } from "./types";

/**
 * Plain names for the extraction's flag codes. A code missing here is shown by its own words, so a new check is
 * never hidden.
 */
const FLAG_LABELS: Record<string, string> = {
  missing_parent: "Not placed in the hierarchy",
  outside_heading: "Outside the heading it is printed under",
  outside_container: "Outside the heading it is printed under",
  wrong_parent: "Probably under the wrong parent",
  unknown_structure: "Type not recognised",
  missing_ownership: "Has no text of its own",
  incomplete_structure: "Model answer was incomplete",
  unowned_text: "Text that no article owns",
  unclassified_text: "Unclassified text nearby",
  inferred_number: "Number only partly printed",
  self_reference: "Links to itself",
  partial_citation: "Citation read only in part",
  citation_extent: "Citation longer than the model read",
  unresolved_target: "Reference target not found",
  ambiguous_target: "Reference matches several articles",
  external_unavailable: "Refers to another law",
  detector_only: "Found only by the pattern scanner",
  legal_effect_unverified: "Legal effect needs confirming",
  unconfirmed_legal_effect: "Legal effect is unconfirmed",
  effect_direction: "Legal effect may point the wrong way",
  semantic_not_run: "Link meaning never checked",
  semantic_unconfirmed: "Link meaning unconfirmed",
  relations_not_checked: "Links were never searched",
  relations_partly_checked: "Some proposed links were rejected",
  definition_scope: "Definition scope unknown",
  definition_scope_conflict: "Definition scope disputed",
  definition_scope_unclaimed: "Definition scope not stated",
  definition_scope_unchecked: "Definition scope unchecked",
  definition_scope_target: "Definition scope names a missing unit",
  profile_conflict: "Level names disagree",
  self_citation: "Cites itself (as printed)",
  page_furniture: "Left out as page furniture",
  definition_term_not_found: "Defined term not printed",
  definition_detector_only: "Definition found only by the pattern scanner",
  missing_term: "Definition without a term",
  term_not_found: "Defined term not printed",
  empty_reference: "Reference without a target",
  scope_not_found: "Scope sentence not printed",
  scope_outside_unit: "Scope sentence outside its unit",
  incomplete_context: "Incomplete context",
  invalid_provision_span: "Text does not match source",
  invalid_address: "Inconsistent hierarchy address",
  invalid_parent_containment: "Outside parent range",
  unreconciled_boundary: "Possible cross-page continuation",
  duplicate_ownership: "Overlapping text ownership",
  body_attachment_conflict: "Body overlaps attachment",
  invalid_source_location: "Unmatched PDF page location",
  duplicate_citation: "Duplicate citation",
  damaged_table: "Table structure issue",
  unresolved_footnote: "Unattached footnote",
  heuristic_relationship: "Provisional link",
  hierarchy_cycle: "Hierarchy cycle",
};

export const flagLabel = (code: string) => FLAG_LABELS[code] ?? code.replace(/_/g, " ");

const HEX_ID = /\b[a-f0-9]{32,64}\b/gi;

function provisionName(provision: ReviewProvision): string {
  const path = provision.citation?.path?.filter(Boolean);
  if (path?.length) return path.join(" › ");
  return provision.original_label || provision.citation?.label || provision.kind;
}

/** Replace internal hash IDs in saved check messages with plain text for reviewers. */
export function formatFlagMessage(
  message: string,
  current?: ReviewProvision,
  byDraftId?: Map<string, ReviewProvision>,
): string {
  const selfId = current?.draft_provision_id?.toLowerCase();
  const labelFor = (id: string, capitalize = false): string => {
    const lower = id.toLowerCase();
    if (selfId && lower === selfId) return capitalize ? "This article" : "this article";
    const match = byDraftId?.get(id) ?? byDraftId?.get(lower);
    if (match) return provisionName(match);
    return capitalize ? "This article" : "this article";
  };

  let text = message.trim();
  text = text.replace(/^[a-f0-9]{32,64}:\s*/i, "");
  text = text.replace(/^Context for ([a-f0-9]{32,64})\b/i, (_, id: string) => {
    const lower = id.toLowerCase();
    if (!selfId || lower === selfId) return "This article's context";
    const match = byDraftId?.get(id) ?? byDraftId?.get(lower);
    return match ? `Context for ${provisionName(match)}` : "This article's context";
  });
  text = text.replace(/\b(Provision|Definition|Footnote)\s+([a-f0-9]{32,64})\b/gi, (_, kind: string, id: string, offset: number) => {
    const lower = id.toLowerCase();
    const atStart = offset === 0;
    const noun = kind.toLowerCase() === "provision" ? "article" : kind.toLowerCase();
    if (selfId && lower === selfId) return atStart ? `This ${noun}` : `this ${noun}`;
    const match = byDraftId?.get(id) ?? byDraftId?.get(lower);
    if (match) return provisionName(match);
    return atStart ? `This ${noun}` : `this ${noun}`;
  });
  text = text.replace(HEX_ID, (id, offset: number) => labelFor(id, offset === 0));
  return text;
}

/** Blocking first, then the order the extraction reported them. */
export function flagsOf(provision: ReviewProvision): ReviewFlag[] {
  const flags = provision.review_flags ?? [];
  return [...flags.filter(flag => flag.severity === "blocking"), ...flags.filter(flag => flag.severity !== "blocking")];
}

export const isBlocking = (flag: ReviewFlag) => flag.severity === "blocking";
export const hasBlocking = (provision: ReviewProvision) => flagsOf(provision).some(isBlocking);

export const FLAG_STYLE = {
  blocking: "bg-badge-red text-badge-red-text",
  advisory: "bg-badge-yellow text-badge-yellow-text",
} as const;

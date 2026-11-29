import { citationKey } from "../extraction/citation-expression.js";
import type { DraftProvision, ReconstructionDraft } from "../extraction/reconstruct.js";
import type { ReviewFlag } from "../extraction/review-flags.js";

/** One judged dataset check, as the focused judge records it. */
export interface JudgedCheck { caseId: string; field: string; verdict: "pass" | "fail" | "needs_review" }

export interface FlagOutcome {
  caseId: string;
  field: string;
  verdict: JudgedCheck["verdict"];
  /** Null when the check names nothing in the graph (document facts, paths, absent nodes). */
  item: string | null;
  flags: Array<Pick<ReviewFlag, "code" | "severity">>;
}

export interface FlagScore {
  failures: number;
  /** Failures that point at a provision or edge that exists, so a flag could have marked them. */
  mappedFailures: number;
  flaggedFailures: number;
  blockingFlaggedFailures: number;
  /** Of mapped failures, the share flagged at all, and the share flagged blocking. */
  recall: number | null;
  blockingRecall: number | null;
  /** Of all failures, mapped or not, the share a blocking flag catches: what a reviewer would actually be shown. */
  blockingRecallOfAll: number | null;
  /** Of flagged items the dataset checks, the share whose check failed. Unchecked items are not counted. */
  precision: number | null;
  blockingPrecision: number | null;
  flagCounts: Record<string, number>;
  outcomes: FlagOutcome[];
}

const ratio = (part: number, whole: number) => whole ? part / whole : null;

/** Flags on a source provision that can explain a missing edge: its mentions or its discovery went wrong. */
const EDGE_GAP_CODES = new Set(["unresolved_target", "ambiguous_target", "partial_citation", "self_reference",
  "citation_extent", "relations_not_checked", "relations_partly_checked", "semantic_not_run", "no_source_provision"]);

/**
 * How well review flags mark what the evaluation found wrong. A check maps to the item it tests:
 * "section-start:24" and "node:X" to that provision, "edge:A -> B" to the edge, or to A when no edge exists.
 * Only a flag about the same kind of problem counts: a provision check is caught by the provision's own flags
 * (or those of the descendants that hold its opening words), never by flags of edges it happens to hold; an edge
 * check by that edge's flags, or, when the edge is absent, by the source's flags that explain a missing link.
 */
export function scoreReviewFlags(draft: ReconstructionDraft, checks: JudgedCheck[]): FlagScore {
  // Dataset names and citations differ only in articles and commas: "Schedule row 6" is "THE SCHEDULE, Row 6".
  const nameKey = (value: string) => citationKey(value).replace(/\bthe\b|,/gu, " ").replace(/\s+/gu, " ").trim();
  const byCitation = new Map<string, DraftProvision>();
  for (const provision of draft.provisions) {
    const key = nameKey(provision.canonicalCitation ?? "");
    if (key && !byCitation.has(key)) byCitation.set(key, provision);
  }
  const find = (name: string) => byCitation.get(nameKey(name)) ?? null;
  const children = new Map<string, DraftProvision[]>();
  for (const provision of draft.provisions) if (provision.parentId)
    children.set(provision.parentId, [...(children.get(provision.parentId) ?? []), provision]);
  const own = (provision: DraftProvision) => (provision.reviewFlags ?? []).filter(flag => !flag.relationshipId);
  const openingFlags = (provision: DraftProvision): ReviewFlag[] => {
    const first = [...(children.get(provision.id) ?? [])].sort((a, b) => a.start - b.start)[0];
    return [...own(provision), ...(first ? openingFlags(first) : [])];
  };
  const gapFlags = (source: DraftProvision) => [source, ...(children.get(source.id) ?? [])]
    .flatMap(provision => provision.reviewFlags ?? []).filter(flag => EDGE_GAP_CODES.has(flag.code));

  const outcomes = checks.map((check): FlagOutcome => {
    const base = { caseId: check.caseId, field: check.field, verdict: check.verdict };
    const [kind, ...rest] = check.field.split(":");
    const name = rest.join(":").trim();
    let item: string | null = null, flags: ReviewFlag[] = [];
    if (kind === "section-start" || kind === "node") {
      const provision = find(kind === "section-start" ? `Section ${name}` : name);
      if (provision) { item = provision.canonicalCitation ?? provision.id; flags = openingFlags(provision); }
    } else if (kind === "edge") {
      const [from, to] = name.split("->").map(part => part.trim());
      const source = from ? find(from) : null, target = to ? find(to) : null;
      const edges = source && target ? draft.relationships.filter(r => r.targetProvisionIds.includes(target.id) &&
        (r.sourceProvisionId === source.id || draft.provisions.find(p => p.id === r.sourceProvisionId)?.parentId === source.id)) : [];
      if (edges.length) { item = `edge ${name}`; flags = edges.flatMap(edge => edge.reviewFlags ?? []); }
      else if (source) { item = `${source.canonicalCitation} (edge absent)`; flags = gapFlags(source); }
    }
    return { ...base, item, flags: flags.map(({ code, severity }) => ({ code, severity })) };
  });

  const failed = outcomes.filter(outcome => outcome.verdict === "fail");
  const mapped = failed.filter(outcome => outcome.item);
  const flagged = mapped.filter(outcome => outcome.flags.length);
  const blocking = mapped.filter(outcome => outcome.flags.some(flag => flag.severity === "blocking"));
  const judgedFlagged = outcomes.filter(outcome => outcome.item && outcome.verdict !== "needs_review" && outcome.flags.length);
  const judgedBlocking = judgedFlagged.filter(o => o.flags.some(flag => flag.severity === "blocking"));
  const flagCounts: Record<string, number> = {};
  for (const provision of draft.provisions) for (const flag of provision.reviewFlags ?? []) if (!flag.relationshipId)
    flagCounts[`${flag.severity}:${flag.code}`] = (flagCounts[`${flag.severity}:${flag.code}`] ?? 0) + 1;
  for (const relation of draft.relationships) for (const flag of relation.reviewFlags ?? [])
    flagCounts[`${flag.severity}:${flag.code}`] = (flagCounts[`${flag.severity}:${flag.code}`] ?? 0) + 1;
  return { failures: failed.length, mappedFailures: mapped.length, flaggedFailures: flagged.length,
    blockingFlaggedFailures: blocking.length, recall: ratio(flagged.length, mapped.length),
    blockingRecall: ratio(blocking.length, mapped.length), blockingRecallOfAll: ratio(blocking.length, failed.length),
    precision: ratio(judgedFlagged.filter(o => o.verdict === "fail").length, judgedFlagged.length),
    blockingPrecision: ratio(judgedBlocking.filter(o => o.verdict === "fail").length, judgedBlocking.length),
    flagCounts, outcomes };
}

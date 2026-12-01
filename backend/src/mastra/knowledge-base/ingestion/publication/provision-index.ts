/**
 * What gets indexed for a locked baseline, computed from locked provisions and locked edges only (no model calls):
 * which provisions become passages, the self-contained text each passage is searched by, its citation aliases and
 * filter fields, and its context pack (the other provisions a reader needs with it, and why).
 */

export interface LockedProvision {
  id: string; revision: number; kind: string; parentId: string | null;
  label: string; path: string[]; text: string;
}
export interface LockedEdge {
  id: string; kind: string; sourceProvisionId: string; targetProvisionId: string | null;
  exactMention: string; externalTarget: { instrumentHint?: string; provisionHint?: string | null } | null;
  status: string;
}
export type DependencyReason = "parent" | "definition" | "exception" | "penalty" | "reference";
export interface ContextPack {
  provisionIds: string[];
  reasons: Array<{ provisionId: string; reason: DependencyReason; hop: number; viaRelationId: string | null }>;
  external: Array<{ exactMention: string; instrumentHint: string | null; provisionHint: string | null;
    relationId: string }>;
}

/** Structural headings, illustrations and furniture: indexed for context, never treated as binding text. */
const NON_OPERATIVE = new Set(["chapter", "part", "title", "division", "preamble", "illustration", "footnote", "table",
  "unknown"]);
const CONTAINERS = new Set(["chapter", "part", "title", "division"]);
/** Units a carve-out or penalty normally names: the passage's own section/article and nothing broader. */
const RULE_UNITS = new Set(["section", "article", "rule", "schedule", "annex"]);
const EXCEPTION_KINDS = new Set(["exempts_from", "exception_to", "exception_to_exemption", "conditional_exemption",
  "notification_dependent_exemption"]);
const REFERENCE_KINDS = new Set(["refers_to", "depends_on", "alternative_to", "interprets"]);
const DEFINITION_KINDS = new Set(["defined_term", "defines"]);

export const PASSAGE_LIMITS = { parentLeadIn: 300, largeParent: 4000, packCharacters: 16_000, packItems: 40 } as const;

export function isOperativeKind(kind: string): boolean {
  return !NON_OPERATIVE.has(kind);
}

/**
 * Index every provision a question can be answered from: leaves, and parents whose own wording is a rule. Skip
 * structural containers with children and giant wrappers whose children are indexed one by one.
 */
export function selectIndexable(provisions: LockedProvision[]): LockedProvision[] {
  const hasChildren = new Set(provisions.flatMap(p => p.parentId ? [p.parentId] : []));
  return provisions.filter(provision => {
    if (!provision.text.trim()) return false;
    if (!hasChildren.has(provision.id)) return true;
    if (CONTAINERS.has(provision.kind)) return false;
    return provision.text.length <= PASSAGE_LIMITS.largeParent;
  });
}

const ALIAS_FORMS: Record<string, string[]> = {
  section: ["Section", "Sec", "Sec.", "S.", "S", "§"],
  article: ["Article", "Art", "Art."],
  rule: ["Rule", "R.", "r."],
  regulation: ["Regulation", "Reg", "Reg."],
  clause: ["Clause", "Cl."],
  schedule: ["Schedule", "Sch.", "Sched."],
  annex: ["Annex"],
  recital: ["Recital"],
  chapter: ["Chapter", "Ch.", "Chap."],
  part: ["Part", "Pt."],
};
/** Kinds whose bare number ("8(6)") is a usual way to cite them. */
const BARE_NUMBER = new Set(["section", "article", "rule", "regulation"]);
const CITED = /^(section|article|rule|regulation|clause|schedule|annex|recital|chapter|part)\s+(.+)$/iu;

/** One spelling per alias: lower case, no spaces, no trailing dot. Queries are normalized the same way. */
export function normalizeCitationAlias(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/\s+/gu, "").replace(/\.$/u, "");
}

/** "Section 8 › (6)" → "Section 8(6)": the nearest cited unit plus the bracketed parts below it. */
export function citationFromPath(path: string[], label: string): string {
  if (CITED.test(label.trim()) || !path.length) return label.trim();
  let index = -1;
  path.forEach((part, at) => { if (CITED.test(part.trim())) index = at; });
  if (index < 0) return label.trim();
  const tail = path.slice(index + 1).map(part => part.trim());
  return tail.every(part => /^\(\s*[\w.]+\s*\)$/u.test(part))
    ? `${path[index]!.trim()}${tail.map(part => part.replace(/\s+/gu, "")).join("")}` : label.trim();
}

export function citationAliases(provision: Pick<LockedProvision, "label" | "path">): string[] {
  const cited = citationFromPath(provision.path, provision.label);
  const aliases = new Set<string>([normalizeCitationAlias(cited)]);
  if (provision.label.trim()) aliases.add(normalizeCitationAlias(provision.label));
  const match = CITED.exec(cited);
  if (match) {
    const unit = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    for (const form of ALIAS_FORMS[unit] ?? []) aliases.add(normalizeCitationAlias(`${form} ${rest}`));
    if (BARE_NUMBER.has(unit) && /^\d/u.test(rest)) aliases.add(normalizeCitationAlias(rest));
  }
  return [...aliases].filter(Boolean).sort();
}

/**
 * The text a passage is searched by: where it sits, the rule it hangs under, then its exact wording. The stored
 * provision text is never changed; this is index text only.
 */
export function passageHeader(provision: LockedProvision, byId: Map<string, LockedProvision>,
  instrumentTitle: string): string {
  const breadcrumb = [instrumentTitle.trim(), ...provision.path.map(part => part.trim()).filter(Boolean)].join(" › ");
  const parent = provision.parentId ? byId.get(provision.parentId) : undefined;
  const leadIn = parent && !CONTAINERS.has(parent.kind) ? parent.text.replace(/\s+/gu, " ").trim() : "";
  if (!leadIn) return breadcrumb;
  const clipped = leadIn.length > PASSAGE_LIMITS.parentLeadIn
    ? `${leadIn.slice(0, PASSAGE_LIMITS.parentLeadIn).replace(/\s+\S*$/u, "")}…` : leadIn;
  return `${breadcrumb}\n[Context: ${clipped}]`;
}

/**
 * The provisions to read with a passage. Its parent chain, the definitions it uses, carve-outs and penalties
 * aimed at it or its own section always come; outgoing references (two hops) fill what is left of the budget.
 * The retriever chooses from this list; storing it keeps answers consistent and cheap.
 */
export function buildContextPack(provision: LockedProvision, byId: Map<string, LockedProvision>,
  edges: { outgoing: Map<string, LockedEdge[]>; incoming: Map<string, LockedEdge[]> }): ContextPack {
  const pack: ContextPack = { provisionIds: [], reasons: [], external: [] };
  const seen = new Set<string>([provision.id]);
  let budget: number = PASSAGE_LIMITS.packCharacters;
  const add = (id: string | null, reason: DependencyReason, hop: number, via: string | null, required: boolean) => {
    if (!id || seen.has(id)) return;
    const target = byId.get(id);
    if (!target) return;
    // Never dump whole structural containers (Chapters, Parts, Titles) as optional reference targets.
    if (!required && reason === "reference" && CONTAINERS.has(target.kind)) return;
    if (!required && (target.text.length > budget || pack.provisionIds.length >= PASSAGE_LIMITS.packItems)) return;
    seen.add(id);
    // Required items (parents like a 45k-char Chapter, incoming exceptions, penalties) never drain the budget
    // reserved for definitions and cross-references.
    if (!required) budget -= Math.min(budget, target.text.length);
    pack.provisionIds.push(id);
    pack.reasons.push({ provisionId: id, reason, hop, viaRelationId: via });
  };

  const ancestors: LockedProvision[] = [];
  for (let parent = provision.parentId ? byId.get(provision.parentId) : undefined, guard = 0; parent && guard < 20;
    parent = parent.parentId ? byId.get(parent.parentId) : undefined, guard++) ancestors.push(parent);
  for (const ancestor of ancestors) add(ancestor.id, "parent", 0, null, true);

  const ruleUnit = [provision, ...ancestors].find(item => RULE_UNITS.has(item.kind));
  const aimedAt = [provision.id, ...(ruleUnit && ruleUnit.id !== provision.id ? [ruleUnit.id] : [])];
  for (const targetId of aimedAt) {
    for (const edge of edges.incoming.get(targetId) ?? []) {
      if (EXCEPTION_KINDS.has(edge.kind)) add(edge.sourceProvisionId, "exception", 1, edge.id, true);
      else if (edge.kind === "penalty_for") add(edge.sourceProvisionId, "penalty", 1, edge.id, true);
    }
  }
  const outgoing = edges.outgoing.get(provision.id) ?? [];
  for (const edge of outgoing) {
    if (DEFINITION_KINDS.has(edge.kind)) add(edge.targetProvisionId, "definition", 1, edge.id, false);
  }
  const firstHop: string[] = [];
  for (const edge of outgoing) {
    if (!REFERENCE_KINDS.has(edge.kind) && !EXCEPTION_KINDS.has(edge.kind)) continue;
    const before = pack.provisionIds.length;
    add(edge.targetProvisionId, "reference", 1, edge.id, false);
    if (pack.provisionIds.length > before) firstHop.push(edge.targetProvisionId!);
  }
  for (const id of firstHop) {
    for (const edge of edges.outgoing.get(id) ?? []) {
      if (REFERENCE_KINDS.has(edge.kind)) add(edge.targetProvisionId, "reference", 2, edge.id, false);
    }
  }
  for (const edge of outgoing) {
    if (edge.targetProvisionId || !edge.externalTarget) continue;
    pack.external.push({ exactMention: edge.exactMention, instrumentHint: edge.externalTarget.instrumentHint ?? null,
      provisionHint: edge.externalTarget.provisionHint ?? null, relationId: edge.id });
  }
  return pack;
}

export function edgeIndex(edges: LockedEdge[]): { outgoing: Map<string, LockedEdge[]>; incoming: Map<string, LockedEdge[]> } {
  const outgoing = new Map<string, LockedEdge[]>();
  const incoming = new Map<string, LockedEdge[]>();
  for (const edge of edges) {
    outgoing.set(edge.sourceProvisionId, [...(outgoing.get(edge.sourceProvisionId) ?? []), edge]);
    if (edge.targetProvisionId) incoming.set(edge.targetProvisionId, [...(incoming.get(edge.targetProvisionId) ?? []), edge]);
  }
  return { outgoing, incoming };
}

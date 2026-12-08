import { singleSourceRange } from "./owned-text.js";
import type { DraftProvision } from "./reconstruct.js";
import { parseCitation, resolveCitation } from "./citation-grammar.js";
import { citationsIn } from "./reference-detection.js";

/** A sentence saying where definitions apply, mapped onto provisions. */
export interface DefinitionScopeClaim {
  start: number;
  end: number;
  quote: string;
  introducesProvisionId: string | null;
  governsProvisionIds: string[];
  governsDocument: boolean;
  unresolvedGoverns: string[];
}

/**
 * How a definition's scope was settled. checked: the model's claim and the code's own reading of the quoted
 * sentence agree. conflict: they disagree; the code's reading is used. claim_only / quote_only: one reading could
 * not be made. unclaimed: no sentence was identified; the scope is assumed to be the enclosing unit.
 */
export type ScopeBasis = "checked" | "conflict" | "claim_only" | "quote_only" | "unclaimed" | "unresolved";

export interface DefinitionScopeReading {
  scope: "document" | "provisions" | "unresolved";
  /** Empty unless scope is "provisions": the definitions apply inside these. */
  scopeProvisionIds: string[];
  basis: ScopeBasis;
  /** The sentence that states the scope, when one was identified. */
  scopeQuote: string | null;
  /** Why the scope is not confirmed, for the reviewer. */
  note: string | null;
}

export interface DefinedTerm extends DefinitionScopeReading {
  term: string;
  provisionId: string;
  start: number;
  end: number;
  /** model: the structure model named the term. pattern: only the quoted-term pattern found it. */
  detectedBy: "model" | "pattern";
  /** Whether the term the model named is printed in its definition. */
  termFound: boolean;
}

export interface DefinitionContext {
  provisions: DraftProvision[];
  definitionScopes?: DefinitionScopeClaim[];
  profile?: { instrumentName: string | null; selfNames: string[]; levels: Record<string, number> };
}

/** General English inflection generator for singular/plural legal defined terms. */
export function termInflections(term: string): string[] {
  const words = term.trim().split(/\s+/);
  if (!words.length) return [term];
  const last = words[words.length - 1]!;
  const prefix = words.slice(0, -1).join(" ");
  const withPrefix = (w: string) => prefix ? `${prefix} ${w}` : w;
  const variants = new Set<string>([term]);
  const lower = last.toLowerCase();

  if (lower === "child") variants.add(withPrefix("children"));
  else if (lower === "children") variants.add(withPrefix("child"));
  else if (lower === "person") { variants.add(withPrefix("persons")); variants.add(withPrefix("people")); }
  else if (lower === "persons" || lower === "people") variants.add(withPrefix("person"));
  else if (/[bcdfghjklmnpqrstvwxyz]y$/iu.test(last)) {
    variants.add(withPrefix(last.slice(0, -1) + "ies"));
  } else if (last.toLowerCase().endsWith("ies") && last.length > 3) {
    variants.add(withPrefix(last.slice(0, -3) + "y"));
  } else if (/(?:[sxz]|ch|sh)$/iu.test(last)) {
    variants.add(withPrefix(last + "es"));
  } else if (last.toLowerCase().endsWith("es") && /(?:[sxz]|ch|sh)es$/iu.test(last)) {
    variants.add(withPrefix(last.slice(0, -2)));
  } else if (last.toLowerCase().endsWith("s") && !last.toLowerCase().endsWith("ss")) {
    variants.add(withPrefix(last.slice(0, -1)));
  } else {
    variants.add(withPrefix(last + "s"));
  }
  return [...variants];
}

/** Units that a definition with no stated scope is assumed to apply in, nearest first. */
const ENCLOSING_UNITS = new Set(["section", "article", "rule", "chapter", "part", "schedule", "annex", "title", "division"]);

function lineage(provision: DraftProvision, byId: Map<string, DraftProvision>): DraftProvision[] {
  const chain: DraftProvision[] = [];
  for (let at: DraftProvision | undefined = provision; at && !chain.includes(at); at = at.parentId ? byId.get(at.parentId) : undefined)
    chain.push(at);
  return chain;
}

type Reading = "document" | string[] | null;

/**
 * Where a provision's definitions apply. The structure model names the sentence that states it and the units it
 * governs; the code reads the same sentence itself, with the citation grammar ("this title") and the instrument's
 * own names ("this Act"), and the two must agree. No phrase list decides it.
 */
export function definitionScopeFor(context: DefinitionContext, provision: DraftProvision): DefinitionScopeReading {
  const { provisions } = context;
  const byId = new Map(provisions.map(p => [p.id, p]));
  const chain = lineage(provision, byId);
  const claims = context.definitionScopes ?? [];
  // The nearest claim wins: a scope inside one definition overrides the one introducing its section.
  const claim = chain.map(p => claims.find(c => c.introducesProvisionId === p.id)).find(Boolean);
  if (!claim) {
    const unit = chain.find(p => ENCLOSING_UNITS.has(p.kind));
    return { scope: unit ? "provisions" : "unresolved", scopeProvisionIds: unit ? [unit.id] : [], basis: "unclaimed",
      scopeQuote: null, note: unit ? `No sentence says where it applies; assumed to apply only inside ${unit.canonicalCitation ?? unit.label}`
        : "No sentence says where it applies, and it sits in no unit" };
  }
  const owner = claim.introducesProvisionId ? byId.get(claim.introducesProvisionId) ?? null : null;
  const depths = new Map(Object.entries(context.profile?.levels ?? {}));
  const named = [...new Set(citationsIn(claim.quote).flatMap(citation => {
    const parsed = parseCitation(citation.text);
    return parsed ? resolveCitation(parsed, owner, provisions, depths).flatMap(target => target.ids) : [];
  }))];
  const quote = claim.quote.toLocaleLowerCase("en");
  const ownName = [context.profile?.instrumentName, ...(context.profile?.selfNames ?? [])]
    .some(name => name && quote.includes(name.toLocaleLowerCase("en")));
  const code: Reading = named.length ? named : ownName ? "document" : null;
  const model: Reading = claim.governsDocument ? "document" :
    claim.governsProvisionIds.length && !claim.unresolvedGoverns.length ? claim.governsProvisionIds : null;
  // Readings agree when they cover the same provisions: "this title" and "the whole instrument" are the same
  // thing in an instrument that is one title.
  const covered = (reading: "document" | string[]) => new Set(reading === "document" ? provisions.map(p => p.id) :
    provisions.filter(p => lineage(p, byId).some(a => reading.includes(a.id))).map(p => p.id));
  const same = (a: "document" | string[], b: "document" | string[]) => {
    const x = covered(a), y = covered(b);
    return x.size === y.size && [...x].every(id => y.has(id));
  };
  const describe = (reading: "document" | string[]) => reading === "document" ? "the whole instrument" :
    reading.map(id => byId.get(id)?.canonicalCitation ?? id).join(", ");
  const result = (reading: Reading, basis: ScopeBasis, note: string | null): DefinitionScopeReading => ({
    scope: reading === "document" ? "document" : reading ? "provisions" : "unresolved",
    scopeProvisionIds: Array.isArray(reading) ? reading : [], basis, scopeQuote: claim.quote, note });
  if (code && model) return same(code, model) ? result(code, "checked", null) : result(code, "conflict",
    `"${claim.quote}" reads as ${describe(code)}, but the structure model said ${describe(model)}`);
  if (code) return result(code, "quote_only", claim.unresolvedGoverns.length
    ? `The structure model named ${claim.unresolvedGoverns.join("; ")}, which is not in the outline` : null);
  if (model) return result(model, "claim_only",
    `"${claim.quote}" names no provision and no name of the instrument, so the model's reading is unchecked`);
  return result(null, "unresolved", `"${claim.quote}" could not be tied to any part of the instrument`);
}

/** Where a term is printed in a provision, case and spacing aside. */
function locateTerm(provision: DraftProvision, term: string): { start: number; end: number } | null {
  const words = term.trim().split(/\s+/u).map(word => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const match = new RegExp(words.join("\\s+"), "iu").exec(provision.text);
  return match ? singleSourceRange(provision, match.index, match.index + match[0].length) : null;
}

/**
 * Definitions are the terms the structure model named on definition provisions. A quoted term followed by "means"
 * that the model did not name is still kept, as a recall check, and flagged for review.
 */
export function collectDefinitions(context: DefinitionContext): DefinedTerm[] {
  const { provisions } = context;
  const found: DefinedTerm[] = [];
  const scopes = new Map<string, DefinitionScopeReading>();
  const scopeOf = (provision: DraftProvision) => {
    if (!scopes.has(provision.id)) scopes.set(provision.id, definitionScopeFor(context, provision));
    return scopes.get(provision.id)!;
  };
  for (const provision of provisions) if (provision.definedTerm) {
    const at = locateTerm(provision, provision.definedTerm);
    found.push({ term: provision.definedTerm.replace(/\s+/gu, " ").trim(), provisionId: provision.id,
      start: at?.start ?? provision.start, end: at?.end ?? provision.start, detectedBy: "model", termFound: !!at,
      ...scopeOf(provision) });
  }
  const claimed = (start: number, end: number) => found.some(d => d.termFound && d.start < end && start < d.end);
  // Smallest provisions first, so a pattern match belongs to the clause that defines the term (e.g. Section 2(f)).
  for (const provision of [...provisions].sort((a, b) => (a.end - a.start) - (b.end - b.start))) {
    for (const match of provision.text.matchAll(/["'“‘]([^"'”’\n]{2,100})["'”’]\s*(?:means|includes|has the meaning|refers to)\b/giu)) {
      const located = singleSourceRange(provision, match.index!, match.index! + match[0].length);
      // A marker-only fragment ending at "means" is not a usable definition target.
      if (!located || !provision.text.slice(match.index! + match[0].length).trim()) continue;
      if (claimed(located.start, located.start + match[0].length)) continue;
      found.push({ term: match[1]!.replace(/\s+/gu, " ").trim(), provisionId: provision.id, start: located.start,
        end: located.start + match[0].length, detectedBy: "pattern", termFound: true, ...scopeOf(provision) });
    }
  }
  return found;
}

export function definitionApplies(definition: DefinedTerm, use: DraftProvision, byId: Map<string, DraftProvision>): boolean {
  if (definition.scope === "unresolved") return false;
  if (definition.scope === "document") return true;
  return lineage(use, byId).some(p => definition.scopeProvisionIds.includes(p.id));
}

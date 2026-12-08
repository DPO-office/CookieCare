import { z } from "zod";
import type { RegimeInfo, RuleCard, TriggerExpression } from "./schemas/rule-card.js";
import { TriggerExpressionSchema } from "./schemas/rule-card.js";
import type { Queryable } from "./storage.js";
import { exactCitation } from "./utils/citation.js";

/** Where checkable rules come from. Law rules come only from active KB publications; nothing unapproved is served. */
export interface RuleCatalog {
  listRegimes(actorId: string): Promise<RegimeInfo[]>;
  cards(actorId: string, regimeId: string): Promise<RuleCard[]>;
  /**
   * Ranked search by meaning and words (the KB's hybrid keyword + vector index). Optional: until the KB retriever is
   * wired in, find_rules falls back to citation matching plus word overlap over the cards (tools/kb-tools.ts).
   */
  search?(actorId: string, regimeId: string, query: string, limit: number): Promise<RuleCard[]>;
}

export interface CatalogVocabulary {
  documentTypes: string[];
  addressees: string[];
  facts: { fact: string; question: string }[];
}

/** Vocabulary comes from the tags on the cards themselves, so the profiler and fact finder ask in the KB's terms. */
export function vocabularyOf(cards: RuleCard[]): CatalogVocabulary {
  const facts = new Map<string, string>();
  const walk = (t: TriggerExpression | null) => {
    if (!t) return;
    if ("fact" in t) facts.set(t.fact, facts.get(t.fact) ?? t.question ?? `Does the document show: ${t.fact.replace(/_/g, " ")}?`);
    else if ("all" in t) t.all.forEach(walk);
    else if ("any" in t) t.any.forEach(walk);
    else walk(t.not);
  };
  cards.forEach(c => walk(c.tags.triggers));
  const uniq = (values: string[]) => [...new Set(values.map(v => v.trim()).filter(Boolean))].sort();
  return {
    documentTypes: uniq(cards.flatMap(c => c.tags.documentTypes)),
    addressees: uniq(cards.flatMap(c => c.tags.addressees)),
    facts: [...facts].map(([fact, question]) => ({ fact, question })),
  };
}

export class InMemoryRuleCatalog implements RuleCatalog {
  constructor(private readonly regimes: RegimeInfo[], private readonly byRegime: Record<string, RuleCard[]>) {}
  async listRegimes() { return this.regimes; }
  async cards(_actorId: string, regimeId: string) { return this.byRegime[regimeId] ?? []; }
}

/** Adds session playbooks to a law catalog. A playbook's regime id is `playbook:<docId>`. */
export class SessionRuleCatalog implements RuleCatalog {
  private playbooks = new Map<string, { info: RegimeInfo; cards: RuleCard[] }>();
  constructor(private readonly law: RuleCatalog) {}
  addPlaybook(info: RegimeInfo, cards: RuleCard[]) { this.playbooks.set(info.id, { info, cards }); }
  /** Any rule set that lives with the session or run rather than the KB (playbooks, the request's own criteria). */
  add(info: RegimeInfo, cards: RuleCard[]) { this.playbooks.set(info.id, { info, cards }); }
  async listRegimes(actorId: string) { return [...await this.law.listRegimes(actorId), ...[...this.playbooks.values()].map(p => p.info)]; }
  async cards(actorId: string, regimeId: string) {
    return this.playbooks.get(regimeId)?.cards ?? this.law.cards(actorId, regimeId);
  }
}

/**
 * Tags live in the approved requirement's applicability JSON next to the KB's existing fields. Unknown or missing
 * fields mean "not tagged", never "not applicable".
 */
const ApplicabilityTagsSchema = z.object({
  addressees: z.array(z.string()).optional(),
  documentTypes: z.array(z.string()).optional(),
  triggers: TriggerExpressionSchema.nullable().optional(),
  checkable: z.boolean().nullable().optional(),
  relations: z.array(z.object({ kind: z.enum(["any_of", "fallback", "requires", "exception", "reference"]),
    targetCitation: z.string() })).optional(),
}).passthrough();

const ProofElementSchema = z.object({
  id: z.string(), description: z.string(), kind: z.enum(["mandatory", "conditional", "alternative", "optional"]),
  proofGuidance: z.string().optional(), nonProofTraps: z.array(z.string()).default([]),
}).passthrough();
const AnalysisProfileSchema = z.object({
  proofElements: z.array(ProofElementSchema).default([]), nonProofTraps: z.array(z.string()).default([]),
}).passthrough();

const DependencyReasonSchema = z.array(z.object({
  provisionId: z.string(), reason: z.enum(["parent", "definition", "exception", "penalty", "reference"]), hop: z.number(),
}).passthrough());

/** Indexed passages that are never a check of their own: they are read with the rules that use them. */
const NOT_A_RULE = new Set(["definition", "recital", "explanation", "illustration"]);
/** Parents whose text is a heading, not a lead-in, and whole structural containers never dumped as reference text. */
const CONTAINER_KINDS = new Set(["chapter", "part", "title", "division", "preamble"]);
/** Units a carve-out or penalty normally names: the passage's own section/article and nothing broader. */
const RULE_UNITS = new Set(["section", "article", "rule", "schedule", "annex"]);
const EXCEPTION_KINDS = new Set(["exempts_from", "exception_to", "exception_to_exemption", "conditional_exemption",
  "notification_dependent_exemption"]);
const REFERENCE_KINDS = new Set(["refers_to", "depends_on", "alternative_to", "interprets"]);
const DEFINITION_KINDS = new Set(["defined_term", "defines"]);
/** Character budget for optional outgoing cross-references per card (matches provision-index.ts). */
const LINK_BUDGET = 16_000;

/** Same visibility rule as the KB review screens: curated, own private, or a workspace the actor belongs to. */
const VISIBLE = (alias: string, actorParam: string) => `(${alias}.visibility = 'curated_shared'
  OR (${alias}.visibility = 'private' AND ${alias}.owner_user_id = ${actorParam})
  OR (${alias}.visibility = 'workspace' AND EXISTS (SELECT 1 FROM kb_workspace_memberships wm
    WHERE wm.workspace_id = ${alias}.workspace_id AND wm.user_id = ${actorParam})))`;

interface PublicationRow { instrument_id: string; title: string; jurisdiction: string | null; publication_id: string;
  lock_id: string | null }

/** An article title such as "Article 28 Processor": no sentence, its duties live in its paragraphs. */
function isHeadingOnly(text: string): boolean {
  const t = text.trim();
  return t.length <= 150 && !/[.:;]$/.test(t) && !/\b(shall|must|may|will)\b/i.test(t);
}

/**
 * Reads cards from the KB. One publication per law: the most recently activated one the actor may see. Law text,
 * lead-ins, definitions and linked provisions all come from that publication's locked entries and stored context
 * packs; approved requirements and analysis profiles in the same publication add tags and checklists.
 */
export class KbRuleCatalog implements RuleCatalog {
  private cache = new Map<string, { at: number; cards: RuleCard[] }>();
  constructor(private readonly db: Queryable, private readonly cacheMs = 5 * 60_000) {}

  private async publications(actorId: string, instrumentId?: string): Promise<PublicationRow[]> {
    const { rows } = await this.db.query(`
      SELECT DISTINCT ON (s.instrument_id) s.instrument_id, s.title, s.jurisdiction, pub.id AS publication_id, pub.lock_id
      FROM kb_publications pub
      JOIN kb_sources s ON s.id = pub.source_id
      WHERE pub.state = 'active' AND ${VISIBLE("s", "$1")} AND ($2::text IS NULL OR s.instrument_id = $2)
      ORDER BY s.instrument_id, pub.activated_at DESC NULLS LAST, pub.created_at DESC`, [actorId, instrumentId ?? null]);
    return rows as PublicationRow[];
  }

  async listRegimes(actorId: string): Promise<RegimeInfo[]> {
    const regimes: RegimeInfo[] = [];
    for (const pub of await this.publications(actorId)) {
      const cards = await this.cards(actorId, pub.instrument_id);
      regimes.push({ id: pub.instrument_id, name: pub.title, shortName: shortName(pub.title), jurisdiction: pub.jurisdiction,
        publicationId: pub.publication_id, ruleCount: cards.length,
        taggedRuleCount: cards.filter(c => c.tags.addressees.length && c.tags.documentTypes.length && c.tags.checkable !== null).length,
        checklistRuleCount: cards.filter(c => c.checklist.length).length });
    }
    return regimes.sort((a, b) => a.name.localeCompare(b.name));
  }

  async cards(actorId: string, regimeId: string): Promise<RuleCard[]> {
    const [pub] = await this.publications(actorId, regimeId);
    if (!pub) return [];
    const key = `${pub.publication_id}/${regimeId}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.cacheMs) return hit.cards;
    const cards = await this.load(pub);
    this.cache.set(key, { at: Date.now(), cards });
    return cards;
  }

  private async load(pub: PublicationRow): Promise<RuleCard[]> {
    const { rows: entries } = await this.db.query(`
      SELECT DISTINCT ON (e.provision_id) e.provision_id, e.provision_revision, e.citation_label, e.citation_path,
             e.is_operative, e.dependency_reasons, p.text, p.kind, p.parent_id, p.parent_revision
      FROM kb_search_entries e
      JOIN kb_provisions p ON p.id = e.provision_id AND p.revision = e.provision_revision
      WHERE e.publication_id = $1 AND e.purpose = 'legal_passage' AND e.provision_id IS NOT NULL
      ORDER BY e.provision_id, e.chunk_index`, [pub.publication_id]);
    if (!entries.length) return [];
    const byProvision = new Map(entries.map(e => [e.provision_id as string, e]));

    // Parents too long to be indexed still give their lead-in; they are read at the locked revision.
    const missingParents = entries.filter(e => e.parent_id && !byProvision.has(e.parent_id))
      .map(e => `${e.parent_id}:${e.parent_revision}`);
    const parents = new Map<string, { text: string; kind: string; parentId: string | null; parentRevision: number | null }>();
    if (missingParents.length) {
      const { rows } = await this.db.query(`SELECT id, revision, text, kind, parent_id, parent_revision FROM kb_provisions
        WHERE (id || ':' || revision) = ANY($1)`, [[...new Set(missingParents)]]);
      for (const r of rows) {
        parents.set(`${r.id}:${r.revision}`, { text: r.text, kind: r.kind, parentId: r.parent_id, parentRevision: r.parent_revision });
      }
    }
    const parentOf = (e: any): { text: string; kind: string } | null => {
      if (!e.parent_id) return null;
      const indexed = byProvision.get(e.parent_id);
      return indexed ? { text: indexed.text, kind: indexed.kind } : parents.get(`${e.parent_id}:${e.parent_revision}`) ?? null;
    };

    // Published, approved edges frozen with this publication: supplements stored search context packs so links
    // dropped by earlier pack-budget truncation still reach every rule card directly from the locked graph.
    const { rows: pubRels } = await this.db.query(`
      SELECT r.source_provision_id, r.target_provision_id, r.kind
      FROM kb_publication_relations pr
      JOIN kb_legal_relation_revisions r
        ON r.id = pr.relation_id AND r.revision = pr.relation_revision
      WHERE pr.publication_id = $1
        AND r.target_provision_id IS NOT NULL
        AND r.status = 'proposed'`, [pub.publication_id]);
    const outgoingBySource = new Map<string, Array<{ targetId: string; kind: string }>>();
    const incomingByTarget = new Map<string, Array<{ sourceId: string; kind: string }>>();
    for (const rel of pubRels) {
      const src = rel.source_provision_id as string;
      const tgt = rel.target_provision_id as string;
      const kind = rel.kind as string;
      outgoingBySource.set(src, [...(outgoingBySource.get(src) ?? []), { targetId: tgt, kind }]);
      if (EXCEPTION_KINDS.has(kind) || kind === "penalty_for") {
        incomingByTarget.set(tgt, [...(incomingByTarget.get(tgt) ?? []), { sourceId: src, kind }]);
      }
    }

    // Linked provisions the index skipped (long articles, carve-outs, big tables) are read from the baseline lock,
    // at the revision that was approved, so a context-pack or published-graph link is never silently dropped.
    const linkedOutside = new Set<string>();
    for (const e of entries) {
      const reasons = DependencyReasonSchema.safeParse(parseJson(e.dependency_reasons) ?? []);
      for (const dep of reasons.success ? reasons.data : [])
        if (dep.reason !== "parent" && !byProvision.has(dep.provisionId)) linkedOutside.add(dep.provisionId);
    }
    for (const rel of pubRels) {
      const src = rel.source_provision_id as string;
      const tgt = rel.target_provision_id as string;
      if (!byProvision.has(tgt)) linkedOutside.add(tgt);
      if ((EXCEPTION_KINDS.has(rel.kind as string) || rel.kind === "penalty_for") && !byProvision.has(src)) {
        linkedOutside.add(src);
      }
    }
    const locked = new Map<string, { text: string; citation: string; kind: string }>();
    if (linkedOutside.size && pub.lock_id) {
      const { rows } = await this.db.query(`
        SELECT p.id, p.kind, p.text, coalesce(nullif(p.citation->>'label', ''), p.original_label, p.id) AS citation
        FROM kb_baseline_locks l
        CROSS JOIN LATERAL jsonb_array_elements(l.manifest) m
        JOIN kb_provisions p ON p.id = m->>'provisionId' AND p.revision = (m->>'revision')::int
        WHERE l.id = $1 AND p.id = ANY($2)`, [pub.lock_id, [...linkedOutside]]);
      for (const r of rows) locked.set(r.id, { text: r.text, citation: r.citation, kind: r.kind });
    }

    const hasChildren = new Set(entries.filter(e => e.parent_id).map(e => e.parent_id as string));
    const headingOnly = (id: string | null, text: string) => !!id && hasChildren.has(id) && isHeadingOnly(text);

    const cards = new Map<string, RuleCard>();
    const usedIds = new Set<string>();
    for (const e of entries) {
      if (!e.is_operative || NOT_A_RULE.has(e.kind)) continue;
      // A bare title whose duties sit in its paragraphs is not a check of its own.
      if (headingOnly(e.provision_id, e.text)) continue;
      const path = toPath(e.citation_path);
      const label = (e.citation_label as string) || path.join(" ");
      let id = `${pub.instrument_id}:${path.length ? path.join("/") : e.provision_id}`;
      if (usedIds.has(id)) id = `${pub.instrument_id}:${e.provision_id}`;
      usedIds.add(id);
      const parent = parentOf(e);
      cards.set(e.provision_id, {
        id, regimeId: pub.instrument_id, regimeName: pub.title, source: "law",
        citation: { label, path }, title: label, text: e.text,
        parentText: parent && !CONTAINER_KINDS.has(parent.kind) && !headingOnly(e.parent_id, parent.text) ? parent.text : null,
        definitions: [], linked: [],
        tags: { addressees: [], documentTypes: [], triggers: null, checkable: null },
        relations: [], checklist: [], traps: [], positions: null,
        provenance: { publicationId: pub.publication_id,
          record: { kind: "provision", id: e.provision_id, revision: Number(e.provision_revision) }, playbookQuote: null },
        reviewStatus: "provision",
      });
    }

    const resolveTarget = (provisionId: string): { text: string; citation: string; kind: string } | null => {
      const indexed = byProvision.get(provisionId);
      if (indexed) {
        return { text: indexed.text as string, kind: indexed.kind as string,
          citation: (indexed.citation_label as string) || toPath(indexed.citation_path).join(" ") };
      }
      return locked.get(provisionId) ?? null;
    };
    const enclosingRuleUnit = (entry: any): string | null => {
      let id: string | null = entry.provision_id as string;
      let rev: number | null = entry.provision_revision;
      for (let guard = 0; id && guard < 20; guard++) {
        const indexed = byProvision.get(id);
        if (indexed) {
          if (RULE_UNITS.has(indexed.kind)) return id;
          id = indexed.parent_id; rev = indexed.parent_revision;
        } else {
          const p: { text: string; kind: string; parentId: string | null; parentRevision: number | null } | undefined =
            rev !== null ? parents.get(`${id}:${rev}`) : undefined;
          if (!p) return null;
          if (RULE_UNITS.has(p.kind)) return id;
          id = p.parentId; rev = p.parentRevision;
        }
      }
      return null;
    };

    // Combine the stored context pack with approved edges from kb_publication_relations (deduped per target).
    for (const e of entries) {
      const card = cards.get(e.provision_id);
      if (!card) continue;
      const seen = new Set<string>([e.provision_id]);
      let refBudget = LINK_BUDGET;
      const attach = (targetId: string, reason: "definition" | "exception" | "penalty" | "reference", required: boolean) => {
        if (!targetId || seen.has(targetId)) return;
        const target = resolveTarget(targetId);
        if (!target) return;
        if (!required && reason === "reference" && (CONTAINER_KINDS.has(target.kind) || target.text.length > refBudget)) return;
        seen.add(targetId);
        if (reason === "definition") {
          card.definitions.push({ term: termOf(target.text), text: target.text });
          return;
        }
        if (!required && reason === "reference") refBudget -= Math.min(refBudget, target.text.length);
        card.linked.push({ reason, citation: target.citation, text: target.text });
        const targetCard = cards.get(targetId);
        if (targetCard && reason !== "penalty") {
          card.relations.push({ kind: reason === "exception" ? "exception" : "reference", targetRuleId: targetCard.id });
        }
      };

      const reasons = DependencyReasonSchema.safeParse(parseJson(e.dependency_reasons) ?? []);
      for (const dep of reasons.success ? reasons.data : []) {
        if (dep.reason === "parent") continue;
        attach(dep.provisionId, dep.reason, dep.reason === "exception" || dep.reason === "penalty");
      }

      const unitId = enclosingRuleUnit(e);
      const aimedAt = [e.provision_id as string, ...(unitId && unitId !== e.provision_id ? [unitId] : [])];
      for (const id of aimedAt) {
        for (const inc of incomingByTarget.get(id) ?? []) {
          if (EXCEPTION_KINDS.has(inc.kind)) attach(inc.sourceId, "exception", true);
          else if (inc.kind === "penalty_for") attach(inc.sourceId, "penalty", true);
        }
      }
      const outgoing = outgoingBySource.get(e.provision_id) ?? [];
      for (const out of outgoing) {
        if (DEFINITION_KINDS.has(out.kind)) attach(out.targetId, "definition", false);
      }
      for (const out of outgoing) {
        if (REFERENCE_KINDS.has(out.kind) || EXCEPTION_KINDS.has(out.kind)) attach(out.targetId, "reference", false);
      }
    }

    await this.overlayRequirements(pub, cards);
    const list = [...cards.values()];
    for (const card of list) {
      for (const rel of card.relations) {
        if (rel.targetRuleId.startsWith("cite:")) rel.targetRuleId = exactCitation(rel.targetRuleId.slice(5), list)?.id ?? rel.targetRuleId;
      }
    }
    return list;
  }

  /** Approved requirements and analysis profiles in the same publication add tags and checklists to their provision. */
  private async overlayRequirements(pub: PublicationRow, byProvision: Map<string, RuleCard>): Promise<void> {
    const { rows } = await this.db.query(`
      SELECT r.id, r.revision, r.title, r.applicability, rs.provision_id, prof.content AS profile
      FROM kb_publications pub
      JOIN kb_rules r ON pub.manifest->'approvedRecords' @> jsonb_build_array(jsonb_build_object('kind', 'requirement',
          'record', jsonb_build_object('id', r.id, 'revision', r.revision)))
      JOIN kb_rule_sources rs ON rs.rule_id = r.id AND rs.rule_revision = r.revision AND rs.role = 'target'
      LEFT JOIN LATERAL (
        SELECT content FROM kb_rule_profiles rp
        WHERE rp.rule_id = r.id AND rp.rule_revision = r.revision AND rp.module = 'analysis' AND rp.review_status = 'approved'
          AND pub.manifest->'approvedRecords' @> jsonb_build_array(jsonb_build_object('kind', 'profile',
            'record', jsonb_build_object('id', rp.id, 'revision', rp.revision)))
        ORDER BY rp.revision DESC LIMIT 1) prof ON true
      WHERE pub.id = $1 AND r.review_status = 'approved'`, [pub.publication_id]);
    for (const row of rows) {
      const card = byProvision.get(row.provision_id);
      if (!card) continue;
      const tags = ApplicabilityTagsSchema.safeParse(parseJson(row.applicability) ?? {});
      if (tags.success) {
        card.tags = { addressees: tags.data.addressees ?? [], documentTypes: tags.data.documentTypes ?? [],
          triggers: tags.data.triggers ?? null, checkable: tags.data.checkable ?? null };
        card.relations.push(...(tags.data.relations ?? []).map(r => ({ kind: r.kind, targetRuleId: `cite:${r.targetCitation}` })));
      }
      const profile = AnalysisProfileSchema.safeParse(parseJson(row.profile) ?? {});
      if (profile.success && profile.data.proofElements.length) {
        card.checklist = profile.data.proofElements.map(e => ({ id: e.id, description: e.description, kind: e.kind,
          proofGuidance: e.proofGuidance ?? null, traps: e.nonProofTraps }));
        card.traps = profile.data.nonProofTraps;
      }
      card.title = row.title || card.title;
      card.provenance.record = { kind: "requirement", id: row.id, revision: Number(row.revision) };
      card.reviewStatus = "approved";
    }
  }
}

function toPath(value: unknown): string[] {
  const parsed = parseJson<unknown>(value);
  return Array.isArray(parsed) ? parsed.map(String) : [];
}

function termOf(definition: string): string {
  const raw = /[“"‘']([^”"’']{1,60})[”"’']/.exec(definition)?.[1] ?? definition.slice(0, 40);
  return raw.replace(/\s+/g, " ").trim();
}

function shortName(title: string): string {
  const acronym = /\(([A-Z][A-Z0-9-]{1,10})\)/.exec(title)?.[1];
  return acronym ?? title.slice(0, 40);
}

function parseJson<T = unknown>(value: unknown): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") { try { return JSON.parse(value) as T; } catch { return null; } }
  return value as T;
}

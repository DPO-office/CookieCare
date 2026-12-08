import type { AnalysisDocument, Section } from "../schemas/document.js";

export interface EvidencePack {
  blockIds: string[];
  /** Why each section is included, so the assessor knows a block is context, not a finding. */
  reasons: Record<string, string>;
  /** Linked material that did not fit. The assessor is told so and can read it with read_section. */
  omitted: string[];
  characters: number;
}

/**
 * Builds the text an assessor reads for one rule in a long document: each located clause whole, with its parent's
 * lead-in, its sub-clauses, the clauses it points to, the clauses that point to it, and the definitions it uses.
 * No clause is cut part-way, except one too long to fit at all: then the located blocks and their neighbours come,
 * and the rest is listed in omitted.
 */
export function buildEvidencePack(doc: AnalysisDocument, seedBlockIds: string[], maxCharacters = 60_000): EvidencePack {
  const sections = new Map(doc.sections.map(s => [s.id, s]));
  const blockById = new Map(doc.blocks.map(b => [b.id, b]));
  const included = new Set<string>();
  const reasons: Record<string, string> = {};
  const omitted: string[] = [];
  let characters = 0;

  const blocksOf = (s: Section) => doc.blocks.filter(b => b.start >= s.start && b.end <= s.end).map(b => b.id);
  const directBlocks = (s: Section) => s.blockIds;
  const add = (ids: string[], section: Section, reason: string): boolean => {
    const fresh = ids.filter(id => !included.has(id));
    const size = fresh.reduce((n, id) => n + (blockById.get(id)!.end - blockById.get(id)!.start), 0);
    if (!fresh.length) return true;
    if (characters + size > maxCharacters) { omitted.push(`${section.ref ?? section.heading} (${reason})`); return false; }
    fresh.forEach(id => included.add(id));
    characters += size;
    reasons[section.id] ??= reason;
    return true;
  };

  const seedSections = [...new Set(seedBlockIds.map(id => blockById.get(id)?.sectionId).filter((id): id is string => !!id))]
    .map(id => sections.get(id)!);
  const sizeOf = (id: string) => blockById.get(id)!.end - blockById.get(id)!.start;
  for (const s of seedSections) {
    if (add(blocksOf(s), s, "located clause")) continue;
    // Too long to include whole (common in unnumbered documents): the located blocks always come, then the blocks
    // around them, nearest first, while they fit. What is left out is named so the assessor can read it.
    omitted.pop();
    const ids = blocksOf(s);
    const seeds = ids.filter(id => seedBlockIds.includes(id));
    for (const id of seeds) if (!included.has(id)) { included.add(id); characters += sizeOf(id); }
    reasons[s.id] ??= "located passage (clause too long to include whole)";
    const at = seeds.map(id => ids.indexOf(id));
    let grew = true;
    for (let distance = 1; grew && distance < ids.length; distance++) {
      grew = false;
      for (const i of at) for (const j of [i - distance, i + distance]) {
        const id = ids[j];
        if (!id || included.has(id) || characters + sizeOf(id) > maxCharacters) continue;
        included.add(id); characters += sizeOf(id); grew = true;
      }
    }
    if (ids.some(id => !included.has(id))) omitted.push(`rest of ${s.ref ?? s.heading} (too long to include whole)`);
  }
  for (const s of seedSections) {
    const parent = s.parentId ? sections.get(s.parentId) : null;
    if (parent && parent.id !== "s0") add(directBlocks(parent), parent, "lead-in of the parent clause");
  }
  const text = () => [...included].map(id => blockById.get(id)!).map(b => doc.text.slice(b.start, b.end)).join("\n");
  for (const d of doc.definitions) {
    if (new RegExp(`\\b${escapeRegex(d.term)}\\b`).test(text())) {
      const section = sections.get(d.sectionId)!;
      const ids = doc.blocks.filter(b => b.start >= d.start && b.end <= d.end).map(b => b.id);
      add(ids, section, `definition of "${d.term}"`);
    }
  }
  const seedIds = new Set(seedSections.map(s => s.id));
  for (const r of doc.references) {
    if (seedIds.has(r.fromSectionId) && r.targetSectionId && !r.external) {
      const target = sections.get(r.targetSectionId)!;
      add(blocksOf(target), target, `referred to as "${r.mention}"`);
    }
  }
  for (const r of doc.references) {
    if (r.targetSectionId && seedIds.has(r.targetSectionId) && !r.external) {
      const from = sections.get(r.fromSectionId)!;
      add(blocksOf(from), from, `refers to this clause ("${r.mention}")`);
    }
  }
  const order = new Map(doc.blocks.map((b, i) => [b.id, i]));
  return { blockIds: [...included].sort((a, b) => order.get(a)! - order.get(b)!), reasons, omitted, characters };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type SearchPurpose = "legal_passage" | "rule_discovery" | "evidence_query";
export interface RetrievalScope {
  publicationId: string;
  indexVersion: string;
  allowedSourceVersionIds: string[];
  approvedRecordKeys: string[];
}
export interface SearchHit { entryId: string }
export interface PublishedEntry {
  id: string;
  indexVersion: string;
  sourceVersionId: string;
  purpose: SearchPurpose;
  recordKind: "provision" | "requirement" | "profile";
  recordId: string;
  recordRevision: number;
  text: string;
  citation: string;
  dependencyEntryIds: string[];
  referenceMentions?: string[];
}
export interface RetrievalAdapters {
  scope(actorId: string, publicationId: string): Promise<RetrievalScope>;
  exactCitation(query: string, scope: RetrievalScope, purpose: SearchPurpose): Promise<SearchHit[]>;
  lexical(query: string, scope: RetrievalScope, purpose: SearchPurpose): Promise<SearchHit[]>;
  dense(query: string, scope: RetrievalScope, purpose: SearchPurpose): Promise<SearchHit[]>;
  loadEntries(ids: string[]): Promise<PublishedEntry[]>;
  incomingReferences?(entryIds: string[], scope: RetrievalScope): Promise<SearchHit[]>;
}

/** One access-fenced path for analysis, drafting and legal Q&A. */
export class SharedKbRetriever {
  constructor(private readonly adapters: RetrievalAdapters) {}

  async retrieve(actorId: string, publicationId: string, query: string,
    purpose: SearchPurpose, limit = 10, options: { maxEntries?: number; maxCharacters?: number; maxDepth?: number } = {}): Promise<{
      publicationId: string; indexVersion: string; entries: PublishedEntry[];
      incompleteContext: boolean }> {
    if (!query.trim() || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Invalid retrieval request");
    }
    const maxEntries = options.maxEntries ?? 40, maxCharacters = options.maxCharacters ?? 60_000,
      maxDepth = options.maxDepth ?? 2;
    if (![maxEntries, maxCharacters, maxDepth].every(Number.isInteger) || maxEntries < limit ||
        maxEntries > 200 || maxCharacters < 1 || maxCharacters > 1_000_000 || maxDepth < 0 || maxDepth > 5)
      throw new Error("Invalid retrieval budget");
    const scope = await this.adapters.scope(actorId, publicationId);
    if (scope.publicationId !== publicationId || !scope.indexVersion) throw new Error("Publication scope mismatch");
    const allowedSources = new Set(scope.allowedSourceVersionIds);
    const approved = new Set(scope.approvedRecordKeys);
    const accepted = (entry: PublishedEntry, expectedPurpose: SearchPurpose | null): boolean =>
      entry.indexVersion === scope.indexVersion && allowedSources.has(entry.sourceVersionId) &&
      (!expectedPurpose || entry.purpose === expectedPurpose) &&
      approved.has(`${entry.recordKind}:${entry.recordId}:${entry.recordRevision}`);
    const [exact, lexical, dense] = await Promise.all([
      this.adapters.exactCitation(query, scope, purpose),
      this.adapters.lexical(query, scope, purpose),
      this.adapters.dense(query, scope, purpose),
    ]);
    const scores = new Map<string, number>();
    const add = (hits: SearchHit[], weight: number) => hits.forEach((hit, rank) => {
      scores.set(hit.entryId, (scores.get(hit.entryId) ?? 0) + weight / (60 + rank + 1));
    });
    add(exact, 3); add(lexical, 1); add(dense, 1);
    const rankedIds = [...scores].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    const loaded = new Map((await this.adapters.loadEntries(rankedIds)).map(entry => [entry.id, entry]));
    const primary = rankedIds.map(id => loaded.get(id)).filter((entry): entry is PublishedEntry =>
      !!entry && accepted(entry, purpose)).slice(0, limit);
    const entries: PublishedEntry[] = [];
    const seen = new Set<string>();
    let incompleteContext = false, characters = 0;
    const accept = (entry: PublishedEntry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      if (!accepted(entry, null)) { incompleteContext = true; return false; }
      if (entries.length >= maxEntries || characters + entry.text.length > maxCharacters) {
        incompleteContext = true; return false;
      }
      entries.push(entry); characters += entry.text.length; return true;
    };
    for (const entry of primary) accept(entry);
    // One independent support-search round; no model calls and no dependence on complete graph edges.
    const subjects = entries.slice(0, 3);
    const mentions = [...new Set(subjects.flatMap(entry => [
      ...(entry.referenceMentions ?? []),
      ...Array.from(entry.text.matchAll(/\b(?:section|article|rule)\s+\d+(?:\.\d+)*(?:\([^)]+\))*/giu), m => m[0]),
    ]))].slice(0, 20);
    const supplemental = await Promise.all([
      ...subjects.flatMap(entry => [
        this.adapters.lexical(entry.citation, scope, purpose),
        this.adapters.dense(`${query}\n${entry.citation}\napplicable exceptions conditions definitions`, scope, purpose),
      ]),
      ...mentions.map(mention => this.adapters.exactCitation(mention, scope, purpose)),
      ...(this.adapters.incomingReferences ? [this.adapters.incomingReferences(subjects.map(e => e.id), scope)] : []),
    ]);
    const supportIds = [...new Set(supplemental.flatMap(hits => hits.slice(0, 10).map(h => h.entryId)))]
      .filter(id => !seen.has(id));
    if (supportIds.length > maxEntries) incompleteContext = true;
    const support = new Map((await this.adapters.loadEntries(supportIds.slice(0, maxEntries))).map(e => [e.id, e]));
    for (const id of supportIds.slice(0, maxEntries)) {
      const entry = support.get(id);
      if (entry) accept(entry); else incompleteContext = true;
    }
    const queue = entries.flatMap(entry => entry.dependencyEntryIds.map(id => ({ id, depth: 1 })));
    while (queue.length) {
      const next = queue.splice(0, 50).filter(item => !seen.has(item.id));
      const batch = next.filter(item => item.depth <= maxDepth);
      if (batch.length !== next.length) incompleteContext = true;
      const dependencies = new Map((await this.adapters.loadEntries([...new Set(batch.map(item => item.id))]))
        .map(entry => [entry.id, entry]));
      for (const { id, depth } of batch) {
        const entry = dependencies.get(id);
        if (!entry) { seen.add(id); incompleteContext = true; continue; }
        if (accept(entry)) queue.push(...entry.dependencyEntryIds.map(id => ({ id, depth: depth + 1 })));
      }
    }
    return { publicationId, indexVersion: scope.indexVersion, entries, incompleteContext };
  }
}

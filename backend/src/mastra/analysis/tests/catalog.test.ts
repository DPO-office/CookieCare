import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { runMigrations } from "../../knowledge-base/ingestion/storage/migrate.js";
import { KbRuleCatalog, vocabularyOf } from "../catalog.js";
import { PostgresAnalysisStore } from "../storage.js";
import type { Queryable } from "../storage.js";
import type { LedgerEntry } from "../schemas/ledger.js";

/** PGlite with the real KB migrations, so the catalog's SQL is checked against the schema it reads. */
async function kbDatabase() {
  const db = new PGlite({ extensions: { vector } });
  await db.exec(`CREATE TABLE users (id VARCHAR(255) PRIMARY KEY, role VARCHAR(50), status VARCHAR(50));
    INSERT INTO users (id, role, status) VALUES ('alice','USER','APPROVED'), ('bob','USER','APPROVED'),
      ('curator','ADMIN','APPROVED');`);
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      if (params?.length) return db.query(sql, params);
      const results = await db.exec(sql);
      return results.at(-1) ?? { rows: [] };
    },
    release() {},
  };
  await runMigrations(client as never);
  const q: Queryable = { query: (sql, params) => db.query(sql, params) as Promise<{ rows: any[] }> };
  return { db, q };
}

const hash = (c: string) => c.repeat(64);

async function addSource(q: Queryable, id: string, instrument: string, title: string, owner: string | null) {
  await q.query(`INSERT INTO kb_sources (id, instrument_id, title, jurisdiction, visibility, owner_user_id, curator_user_id,
    authority_status) VALUES ($1,$2,$3,'EU',$4,$5,$6,'verified')`,
  [id, instrument, title, owner ? "private" : "curated_shared", owner, owner ? null : "curator"]);
  await q.query(`INSERT INTO kb_source_versions (id, source_id, upload_revision, object_key, checksum, original_file_name,
    mime_type, byte_size, uploaded_at, support_status) VALUES ($1,$2,1,$3,$4,'law.pdf','application/pdf',10,now(),'pilot_supported')`,
  [`${id}-v1`, id, `kb/${id}/v1.pdf`, hash("a")]);
}

interface P { id: string; kind: string; text: string; parent?: string; path?: string[]; label?: string;
  indexed?: boolean; operative?: boolean; deps?: { provisionId: string; reason: string; hop: number }[] }

/** A baseline lock naming the approved revision of each provision. Only the lock row matters here, so the review
 *  set and job it normally points to are skipped by turning off foreign-key triggers for this one insert. */
async function lockBaseline(q: Queryable, lockId: string, versionId: string, provisionIds: string[]) {
  await q.query("SET session_replication_role = replica");
  await q.query(`INSERT INTO kb_baseline_locks (id, source_version_id, review_set_id, manifest, manifest_hash, provision_count,
    locked_by) VALUES ($1,$2,'review-set-x',$3,$4,$5,'curator')`, [lockId, versionId,
    JSON.stringify(provisionIds.map(id => ({ provisionId: id, revision: 1, contentHash: hash("d"), kind: "x", label: null }))),
    hash("f"), provisionIds.length]);
  await q.query("SET session_replication_role = DEFAULT");
}

async function publish(q: Queryable, sourceId: string, instrument: string, pubId: string, activatedAt: string, provisions: P[],
  lockId: string | null = null) {
  const version = `${sourceId}-v1`;
  await q.query(`INSERT INTO kb_publications (id, manifest_hash, manifest, index_version, lexical_status, dense_status, state,
    created_by, created_at, source_id, activated_at, lock_id) VALUES ($1,$2,$3,'idx-1','ready','ready','active','curator',$4,$5,$4,$6)`,
  [pubId, hash("c"), JSON.stringify({ approvedRecords: [] }), activatedAt, sourceId, lockId]);
  for (const p of provisions) {
    await q.query(`INSERT INTO kb_provisions (id, revision, source_version_id, citation, parent_id, parent_revision, kind, text,
      reconstruction_status, content_hash) VALUES ($1,1,$2,$8,$3,$4,$5,$6,'complete',$7)
      ON CONFLICT DO NOTHING`, [p.id, version, p.parent ?? null, p.parent ? 1 : null, p.kind, p.text, hash("d"),
      JSON.stringify({ label: p.label ?? "", path: p.path ?? [] })]);
    if (p.indexed === false) continue;
    await q.query(`INSERT INTO kb_search_entries (id, index_version, source_version_id, provision_id, provision_revision, purpose,
      search_text, text_hash, embedding_model, embedding_dimensions, embedding_configuration_version, document_task, query_task,
      embedding, publication_id, source_id, instrument_id, provision_kind, is_operative, citation_label, citation_path,
      dependency_reasons) VALUES ($1,'idx-1',$2,$3,1,'legal_passage',$4,$5,'m',3,'c','d','q','[1,0,0]',$6,$7,$8,$9,$10,$11,$12,$13)`,
    [`${pubId}-${p.id}`, version, p.id, p.text, hash("e"), pubId, sourceId, instrument, p.kind, p.operative ?? true,
      p.label ?? "", p.path ?? [], JSON.stringify(p.deps ?? [])]);
  }
}

const GDPR: P[] = [
  { id: "ch4", kind: "chapter", text: "Chapter IV Controller and processor", indexed: false, path: ["Chapter IV"] },
  { id: "def-pd", kind: "definition", text: "‘personal data’ means any information relating to an identified or identifiable natural person",
    path: ["Article 4", "(1)"], label: "Article 4(1)" },
  { id: "rec-81", kind: "recital", text: "To ensure compliance, the controller should use only processors providing sufficient guarantees.",
    path: ["Recital 81"], label: "Recital 81" },
  { id: "a28", kind: "article", parent: "ch4", text: "Article 28 Processor", path: ["Chapter IV", "Article 28"], label: "Article 28" },
  { id: "a28-3", kind: "paragraph", parent: "a28", text: "Processing by a processor shall be governed by a contract that sets out the subject-matter and duration of the processing. That contract shall stipulate, in particular, that the processor:",
    path: ["Chapter IV", "Article 28", "(3)"], label: "Article 28(3)" },
  { id: "a28-3-a", kind: "point", parent: "a28-3", text: "processes the personal data only on documented instructions from the controller;",
    path: ["Chapter IV", "Article 28", "(3)", "(a)"], label: "Article 28(3)(a)",
    deps: [{ provisionId: "a28-3", reason: "parent", hop: 0 }, { provisionId: "def-pd", reason: "definition", hop: 1 },
      { provisionId: "a29", reason: "reference", hop: 1 }, { provisionId: "a28-10", reason: "exception", hop: 1 },
      { provisionId: "a49", reason: "exception", hop: 1 }] },
  // A long carve-out the index skipped: the catalog must still read it, from the lock, at the approved revision.
  { id: "a49", kind: "article", parent: "ch4", indexed: false, path: ["Chapter V", "Article 49"], label: "Article 49",
    text: `In the absence of an adequacy decision, a transfer shall take place only on one of the following conditions. ${"Derogation text. ".repeat(300)}` },
  { id: "a28-10", kind: "paragraph", parent: "a28", text: "Without prejudice to Articles 82, 83 and 84, if a processor infringes this Regulation by determining the purposes and means of processing, the processor shall be considered to be a controller.",
    path: ["Chapter IV", "Article 28", "(10)"], label: "Article 28(10)" },
  { id: "a29", kind: "article", parent: "ch4", text: "The processor shall not process those data except on instructions from the controller.",
    path: ["Chapter IV", "Article 29"], label: "Article 29" },
];

test("catalog serves law cards from the newest active publication the actor may see", async () => {
  const { db, q } = await kbDatabase();
  try {
    await addSource(q, "gdpr-src", "eu-2016-679", "General Data Protection Regulation (GDPR)", null);
    await publish(q, "gdpr-src", "eu-2016-679", "pub-old", "2026-01-01T00:00:00Z",
      [{ id: "old-a28", kind: "article", text: "Old wording", path: ["Article 28"], label: "Article 28" }]);
    await lockBaseline(q, "lock-new", "gdpr-src-v1", GDPR.map(p => p.id));
    await publish(q, "gdpr-src", "eu-2016-679", "pub-new", "2026-06-01T00:00:00Z", GDPR, "lock-new");
    await addSource(q, "bob-src", "bob-law", "Bob's private law", "bob");
    await publish(q, "bob-src", "bob-law", "pub-bob", "2026-06-01T00:00:00Z",
      [{ id: "bob-1", kind: "section", text: "Bob only.", path: ["Section 1"], label: "Section 1" }]);

    const catalog = new KbRuleCatalog(q);
    const regimes = await catalog.listRegimes("alice");
    assert.deepEqual(regimes.map(r => [r.id, r.shortName, r.publicationId]), [["eu-2016-679", "GDPR", "pub-new"]]);
    assert.equal((await catalog.listRegimes("bob")).length, 2);
    assert.deepEqual(await catalog.cards("alice", "bob-law"), [], "a private law is never served to someone else");

    const cards = await catalog.cards("alice", "eu-2016-679");
    const labels = cards.map(c => c.citation.label).sort();
    // Definitions and recitals are read with rules, not checked as rules; old publication text is gone.
    // "Article 28 Processor" is a bare title over its paragraphs, not a check of its own.
    assert.deepEqual(labels, ["Article 28(10)", "Article 28(3)", "Article 28(3)(a)", "Article 29"]);
    assert.ok(!cards.some(c => c.text === "Old wording"));

    const point = cards.find(c => c.citation.label === "Article 28(3)(a)")!;
    assert.equal(point.id, "eu-2016-679:Chapter IV/Article 28/(3)/(a)");
    assert.match(point.parentText!, /That contract shall stipulate/);
    assert.deepEqual(point.definitions.map(d => d.term), ["personal data"]);
    assert.deepEqual(point.linked.map(l => [l.reason, l.citation]).sort(),
      [["exception", "Article 28(10)"], ["exception", "Article 49"], ["reference", "Article 29"]]);
    assert.match(point.linked.find(l => l.citation === "Article 49")!.text, /absence of an adequacy decision/);
    assert.deepEqual(point.relations.map(r => r.kind).sort(), ["exception", "reference"]);
    assert.ok(point.relations.every(r => cards.some(c => c.id === r.targetRuleId)));
    assert.equal(point.reviewStatus, "provision");
    assert.deepEqual(point.provenance.record, { kind: "provision", id: "a28-3-a", revision: 1 });
    // Article 28(3)'s parent is a bare title, not a lead-in.
    assert.equal(cards.find(c => c.citation.label === "Article 28(3)")!.parentText, null);
    // No requirement overlay yet: untagged, which means "not tagged", never "not applicable".
    assert.deepEqual(point.tags, { addressees: [], documentTypes: [], triggers: null, checkable: null });
    assert.deepEqual(vocabularyOf(cards), { documentTypes: [], addressees: [], facts: [] });
  } finally {
    await db.close();
  }
});

test("catalog hydrates definitions and linked provisions directly from kb_publication_relations even when search dependency_reasons only hold parents", async () => {
  const { db, q } = await kbDatabase();
  try {
    await addSource(q, "gdpr-rel", "eu-gdpr-rel", "GDPR", null);
    const items: P[] = [
      { id: "ch3", kind: "chapter", text: "Chapter III ".repeat(2_000), indexed: false, path: ["Chapter III"], label: "Chapter III" },
      { id: "def-proc", kind: "definition", text: "‘processor’ means a person which processes personal data on behalf of the controller",
        path: ["Article 4", "(8)"], label: "Article 4(8)" },
      { id: "a32", kind: "article", indexed: false, text: "Taking into account the state of the art, implement appropriate technical and organisational measures.",
        path: ["Chapter IV", "Article 32"], label: "Article 32" },
      { id: "a28-3-c", kind: "point", text: "takes all measures required pursuant to Article 32;",
        path: ["Chapter IV", "Article 28", "3.", "(c)"], label: "Article 28(3)(c)",
        // Mirrors pre-fix search entries where parent ancestors exhausted the context-pack budget.
        deps: [{ provisionId: "ch3", reason: "parent", hop: 0 }] },
    ];
    await lockBaseline(q, "lock-rel", "gdpr-rel-v1", items.map(p => p.id));
    await publish(q, "gdpr-rel", "eu-gdpr-rel", "pub-rel", "2026-06-01T00:00:00Z", items, "lock-rel");

    // Seed approved, published relations in kb_legal_relation_revisions + kb_publication_relations.
    await q.query("SET session_replication_role = replica");
    const rels = [
      ["rel-def", "a28-3-c", "def-proc", "defined_term", "proposed", "processor"],
      ["rel-a32", "a28-3-c", "a32", "refers_to", "proposed", "Article 32"],
      ["rel-ch3", "a28-3-c", "ch3", "refers_to", "proposed", "Chapter III"],
      ["rel-unres", "a28-3-c", null, "refers_to", "unresolved", "this Regulation"],
    ] as const;
    for (const [id, src, tgt, kind, status, mention] of rels) {
      await q.query(`INSERT INTO kb_legal_relation_revisions
        (id, revision, source_provision_id, source_provision_revision, target_provision_id, target_provision_revision,
         kind, basis, supporting_passages, content_hash, source_version_id, status, exact_mention, detected_by)
        VALUES ($1,1,$2,1,$3,$4,$5,'explicit','[]'::jsonb,$6,'gdpr-rel-v1',$7,$8,'{model}')`,
      [id, src, tgt, tgt ? 1 : null, kind, hash("b"), status, mention]);
      await q.query(`INSERT INTO kb_publication_relations
        (publication_id, relation_id, relation_revision, revision_hash, review_id)
        VALUES ('pub-rel',$1,1,$2,'rev-1')`, [id, hash("b")]);
    }
    await q.query("SET session_replication_role = DEFAULT");

    const catalog = new KbRuleCatalog(q);
    const cards = await catalog.cards("alice", "eu-gdpr-rel");
    const c = cards.find(card => card.citation.label === "Article 28(3)(c)")!;
    assert.deepEqual(c.definitions.map(d => d.term), ["processor"]);
    assert.deepEqual(c.linked.map(l => [l.reason, l.citation]), [["reference", "Article 32"]]);
    assert.match(c.linked[0]!.text, /appropriate technical and organisational measures/);
  } finally {
    await db.close();
  }
});

test("analysis store keeps documents in upload order and the ledger append-only with supersede", async () => {
  const { db, q } = await kbDatabase();
  try {
    const store = new PostgresAnalysisStore(q);
    await store.migrate();
    await store.migrate();
    const session = await store.createSession("alice");
    assert.equal(await store.sessionOwner(session), "alice");
    const baseDoc = { sessionId: session, uploadedAt: "", text: "x", pageBreaks: [], blocks: [], sections: [], definitions: [],
      references: [], tokenEstimate: 1, readingMode: "full" as const, windows: [], profile: null, derivedFrom: null, warnings: [] };
    await store.saveDocument({ ...baseDoc, id: "d2", name: "second", order: 2 });
    await store.saveDocument({ ...baseDoc, id: "d1", name: "first", order: 1 });
    assert.deepEqual((await store.listDocuments(session)).map(d => d.name), ["first", "second"]);
    const intakeInputs = await store.listIntakeInputs(session);
    assert.deepEqual(intakeInputs.map(d => d.name), ["first", "second"]);
    assert.ok(intakeInputs.every(d => !("text" in d)), "restoring intake does not load document bodies");
    await store.saveSessionSettings(session, { ourSide: "Customer", playbookDocId: "d2" });
    await store.saveSessionSettings(session, { strictness: "strict", playbookDocId: null });
    assert.deepEqual(await store.getSessionSettings(session), { ourSide: "Customer", strictness: "strict" });

    const entry = (id: string, supersedes: string | null = null): LedgerEntry => ({
      id, sessionId: session, runId: "run-1", kind: "requirement_check", documentIds: ["d1"], perspective: null,
      regimeId: "eu-2016-679", ruleId: "r1", citationLabel: "Article 28(3)(a)", ruleSource: "law", verdict: "met",
      position: null, elements: [], reasoning: "ok", suggestedFix: null, assumptions: [], conflicts: [],
      externalDependencies: [], hypothetical: false,
      verification: { quotes: "pass", independent: "agree", note: null, attempts: 1 }, status: "verified", supersedes,
      createdAt: new Date().toISOString() });
    await store.appendLedger(entry("e1"));
    await assert.rejects(store.appendLedger(entry("e1")), "ledger ids are never overwritten");
    await store.appendLedger(entry("e2", "e1"));
    await store.supersede(session, "e1");
    assert.deepEqual((await store.listLedger(session)).map(e => e.id), ["e2"]);
    assert.deepEqual((await store.listLedger(session, { includeSuperseded: true })).map(e => [e.id, e.status]),
      [["e1", "superseded"], ["e2", "verified"]]);
    assert.deepEqual((await store.listLedger(session, { docId: "other" })), []);

    await store.appendMessage({ id: "m0", sessionId: session, role: "user", text: "message 0", createdAt: new Date().toISOString() });
    await store.appendMessage({
      id: "m1", sessionId: session, role: "assistant", text: "message 1", createdAt: new Date().toISOString(),
      meta: {
        traceSteps: [{ id: "docs-load", label: "Read first", status: "done", stage: "documents", at: "2026-12-01T00:00:00.000Z" }],
        durationMs: 1200,
        traceSummary: "Reviewed · 1s",
      },
    });
    await store.appendMessage({ id: "m2", sessionId: session, role: "user", text: "message 2", createdAt: new Date().toISOString() });
    const recent = await store.listMessages(session, 2);
    assert.deepEqual(recent.map(m => [m.role, m.text]), [["assistant", "message 1"], ["user", "message 2"]],
      "the most recent messages, oldest first");
    assert.ok(typeof recent[0]?.seq === "number" && typeof recent[1]?.seq === "number" && recent[1]!.seq! > recent[0]!.seq!);
    assert.equal(recent[0]?.meta?.traceSummary, "Reviewed · 1s");
    assert.equal(recent[0]?.meta?.traceSteps[0]?.label, "Read first");

    assert.equal(await store.getSessionMemory(session), null);
    await store.saveSessionMemory({
      sessionId: session, compactedThroughSeq: recent[0]!.seq!, summary: "### User side\n- Customer",
      structured: { userSideAndPreferences: ["Customer"] }, updatedAt: "2026-12-02T10:00:00.000Z",
    });
    // Monotonic guard: an older compactedThroughSeq never overwrites a newer checkpoint.
    await store.saveSessionMemory({
      sessionId: session, compactedThroughSeq: recent[0]!.seq! - 1, summary: "stale",
      structured: null, updatedAt: "2026-12-02T09:59:00.000Z",
    });
    const mem = await store.getSessionMemory(session);
    assert.equal(mem?.compactedThroughSeq, recent[0]!.seq!);
    assert.match(mem?.summary ?? "", /Customer/);

    await store.saveLinks(session, [
      { url: "https://example.com/policy", linkedFrom: "d1", status: "failed", docId: null, reason: "HTTP 404", fetchedAt: "2026-11-30T10:00:00.000Z", sha256: null },
    ]);
    assert.deepEqual((await store.listLinks(session)).map(l => [l.url, l.status, l.reason]), [["https://example.com/policy", "failed", "HTTP 404"]]);
  } finally {
    await db.close();
  }
});

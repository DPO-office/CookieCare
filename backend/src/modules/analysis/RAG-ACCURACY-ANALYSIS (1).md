# RAG Pipelines — Accuracy Analysis

**Date:** 2026-09-25 · **Commit analysed:** `78ce14e` (branch `development`)
**Audience:** Engineers working on retrieval, Analysis, Negotiate, and the privacy agents.

The repository contains five separate retrieval pipelines that share one embedding layer. This document explains how each one works, then assesses each one for **accuracy**: whether the right evidence reaches the LLM, and whether wrong or irrelevant evidence can reach it presented as grounded context.

**Legend**

- ✅ **Verified.** Confirmed in code. Findings C1 and C2 were also reproduced by running the relevant code verbatim (see [Appendix A](#appendix-a--reproduction)).
- ⚠️ **Inferred.** Follows from reading the code but has not been measured against real documents.

---

## 1. Pipeline map

```mermaid
flowchart LR
  subgraph ING["Ingestion"]
    U["Upload"] --> P["parseDocument<br/>docling or native text"]
    P --> G["Document graph<br/>clauses, headings, refs"]
    P --> CT["canonicalText"]
    CT --> CH["splitIntoClauseAwareChunks<br/>800 chars, 150 overlap"]
    CH --> E1["Gemini embed, 768d"]
  end
  subgraph ST["Stores"]
    LDC[("legal_document_chunks<br/>text + vector")]
    DSA[("document_structure_artifacts<br/>encrypted graph")]
    DEE[("document_evidence_embeddings<br/>vector cache")]
    LIB[("clause_catalog, templates,<br/>playbook_rules")]
  end
  E1 --> LDC
  G --> DSA
  subgraph RET["Retrievers"]
    R1["1 searchHybrid<br/>pgvector + FTS, RRF"]
    R2["2 Investigation<br/>exact + BM25 + dense"]
    R3["3 Shared candidates<br/>dense + lexical RRF"]
    R4["4 Negotiate v2<br/>cosine + token overlap"]
    R5["5 Drafting<br/>SQL lookup, no vectors"]
  end
  LDC --> R1
  DSA --> R2
  DEE <--> R2
  DSA --> R3
  DOC["Document text per request"] --> R4
  LIB --> R5
  R1 --> C1["Analyze interact, Ask AI Lawyer,<br/>DPA, Vendor, AI Ethics"]
  R2 --> C2["Analysis PAC compliance"]
  R3 --> C2
  R4 --> C3["Negotiate"]
  R5 --> C4["Drafting PAC"]
```

| # | Pipeline | Code | Consumers |
|---|---|---|---|
| 1 | Vault RAG (`searchHybrid`) | [RAG/ragService.ts](../backend/src/RAG/ragService.ts) | Analyze interact, Ask AI Lawyer, DPA Review, Vendor Review, AI Ethics |
| 2 | Compliance investigation | [investigation/hybrid-retrieval.ts](../backend/src/modules/analysis/capabilities/act/compliance/investigation/hybrid-retrieval.ts) | Analysis PAC (compliance) |
| 3 | Shared candidate retrieval | [act/shared/candidate-retrieval.ts](../backend/src/modules/analysis/capabilities/act/shared/candidate-retrieval.ts) | Analysis PAC |
| 4 | Negotiate v2 clause retrieval | [negotiate/v2/retrieve.ts](../backend/src/modules/negotiate/v2/retrieve.ts) | Negotiate |
| 5 | Drafting retrievers | [drafting/retrieval/](../backend/src/modules/drafting/retrieval) | Drafting PAC |

### Shared embedding layer

| Setting | Value | Source |
|---|---|---|
| Model | `gemini-embedding-001` | [model-specs.ts:18](../backend/src/llm/config/model-specs.ts#L18) |
| Dimensions | 768 (`outputDimensionality`) | [model-specs.ts:15](../backend/src/llm/config/model-specs.ts#L15), [gemini-provider.ts:263](../backend/src/llm/provider/gemini-provider.ts#L263) |
| Entry point | `executeEmbedding(texts)`. Gemini only; OpenRouter has no embedding endpoint. | [llm/index.ts:250](../backend/src/llm/index.ts#L250) |
| Batch size | `GEMINI_EMBED_BATCH_SIZE`, default 64 | [llm/index.ts:240](../backend/src/llm/index.ts#L240) |
| Rate limit | Its own scheduler, separate from generation. Defaults: 60 requests per 12 s window, 50 ms minimum gap, 4 in flight. | [llm-scheduler.ts:73](../backend/src/modules/compare/utils/llm-scheduler.ts#L73) |
| Failure mode | Never throws. A failed batch returns `null` for each of its texts, and every caller then falls back to lexical-only retrieval. | `executeEmbedding` |

Pipelines 2 and 3 are better designed: they work on clause-level units, use three retrieval channels, and cache embeddings by content hash. Pipeline 1 is the one users hit directly, and it has the most serious accuracy problems. Pipeline 5 does no semantic retrieval.

---

## 2. Pipeline 1 — Vault RAG (`searchHybrid`)

### 2.1 Ingestion and chunking

```mermaid
flowchart LR
  PDF["PDF, DOCX, MD"] --> D["docling blocks<br/>joined with single newline"]
  TXT["TXT, CSV, JSON"] --> N["raw text<br/>blank lines kept"]
  D --> SP{"chunker splits<br/>on blank lines only"}
  N --> SP
  SP -->|docling text| ONE["1 chunk = entire document"]
  SP -->|plain text| MANY["about 800-char chunks"]
```

- **Chunker.** [`splitIntoClauseAwareChunks`](../backend/src/RAG/ragService.ts#L11) splits the text into paragraphs on `\n\n+`, packs paragraphs into chunks of up to 800 characters with about 150 characters of overlap, and drops chunks shorter than 15 characters.
- **Embedding.** Each chunk is embedded one at a time.
- **Storage.** Rows go to `legal_document_chunks` with columns `file_id, user_id, chunk_index, content, embedding vector(768)`. A chunk whose embedding failed is stored with a NULL embedding and remains searchable lexically.
- **Indexes.** There is no vector index and no full-text index on this table.

### 2.2 Query path

```mermaid
flowchart TD
  Q["Query:<br/>fixed keyword list, or<br/>seed terms + prompt first 120 chars, or<br/>raw prompt"] --> EQ["embed query<br/>no taskType"]
  EQ -->|vector| S["Dense: cosine distance, LIMIT 20<br/>no similarity floor"]
  EQ -->|null| SX["dense skipped"]
  Q --> L["Lexical: plainto_tsquery, ALL terms ANDed<br/>OR ILIKE on whole query, LIMIT 20"]
  S --> F{"both empty?"}
  L --> F
  SX --> F
  F -->|no| RRF["RRF k=60<br/>0.7 dense, 0.3 lexical"]
  F -->|yes| B["Broad regex with literal %<br/>BUG: never matches"]
  B --> A["Last resort: any 20 chunks<br/>ORDER BY chunk_index"]
  A --> RRF
  RRF --> T["top 5 into LLM prompt<br/>no low-confidence flag"]
```

**Scope.** Search can be limited by `fileIds` or `folderIds`, where the `"root"` sentinel means `folder_id IS NULL`. It is always limited by `user_id` and runs under Row-Level Security.

**Query sources.**

| Caller | Query |
|---|---|
| `legalAgent` reference context | `REFERENCE_RETRIEVAL_QUERY` (fixed keyword list) |
| Analyze interact, initial turn | `LEGAL_SEED_TERMS` (about 25 words) + first 120 characters of the prompt |
| Analyze interact, follow-up | raw prompt |
| Ask AI Lawyer | raw prompt, and only when documents are selected |
| DPA / Vendor / AI Ethics | fixed keyword lists (`DPA_RETRIEVAL_QUERY`, etc.) |

---

## 3. Pipeline 2 — Analysis compliance investigation

```mermaid
flowchart TD
  R["Requirement<br/>hypothesis + hints"] --> BQ["build-queries<br/>exact = hints with 2+ words<br/>sparse = hypothesis + hints<br/>dense = hypothesis + exact"]
  BQ --> X["Exact substring<br/>top 8, score = words + 1, no IDF"]
  BQ --> BM["BM25 in memory<br/>k1 1.2, b 0.75, no stemming, top 25"]
  BQ --> DN["Dense cosine<br/>top 25"]
  GU[("Graph units, scope-filtered")] --> X & BM & DN
  CA[("Embedding cache<br/>content-hash keyed")] --> DN
  X & BM & DN --> F["RRF k=60, unweighted<br/>normalised by max"]
  F --> H["Heuristic rerank<br/>+0.12 exact, +0.08 multi-channel, +0.05 heading<br/>+0.04 shall/must, +0.02 main<br/>-0.05 sparse-only, -0.08 mere reference, -0.12 definition"]
  H --> P["Review pool of 16<br/>1 slot reserved per channel"]
  P --> LLM["LLM judges the requirement"]
```

- **Units.** The units searched are evidence units from the canonical document graph, not vault chunks, so they are clause-level by construction.
- **Embedding cache.** Unit embeddings are stored in `document_evidence_embeddings`, keyed on user, file, version, graph schema version, model, and node, with a content hash. Only cache misses are embedded ([embedding-cache-repository.ts](../backend/src/modules/analysis/capabilities/act/compliance/investigation/embedding-cache-repository.ts)).
- **Degradation.** If the database or the embedding call fails, retrieval continues on the exact and sparse channels only.
- **Query plan.** Built in [build-queries.ts](../backend/src/modules/analysis/capabilities/act/compliance/investigation/build-queries.ts).
- **BM25 implementation.** In [evidence-index.ts](../backend/src/modules/analysis/capabilities/act/compliance/investigation/evidence-index.ts#L151).

---

## 4. Pipelines 3 and 4 — shared candidates and Negotiate v2

```mermaid
flowchart LR
  subgraph NV["Negotiate v2"]
    S1["Clause segments<br/>first 2000 chars only"] --> EB["one embed batch<br/>segments + rule queries"]
    RQ["Rule query = label + question<br/>+ synonyms + clause types"] --> EB
    EB --> SC["0.7 cosine + 0.3 token overlap<br/>keep score above 0.05, topK"]
  end
  subgraph SC2["Analysis shared candidates"]
    PO["Evidence pool"] --> IX["in-memory index<br/>heading path + clauseType + text"]
    QT["queryText"] --> DD["dense top 20"]
    IX --> DD
    PO --> LX["injected lexical scorer, top 20"]
    DD & LX --> RF["RRF k=60, 0.5 / 0.5, cap"]
  end
```

**Shared candidates** ([candidate-retrieval.ts](../backend/src/modules/analysis/capabilities/act/shared/candidate-retrieval.ts))

- The query is opaque text: a proof standard, a hypothesis, or a follow-up question.
- The index is in memory only and never persisted. Each item is embedded as `[structuralPath · clauseType] quotedText`.
- If there is no index or the query embedding fails, retrieval falls back to lexical ranking.
- The file enforces a rule that it contains no topic-specific branches.

**Negotiate v2** ([retrieve.ts](../backend/src/modules/negotiate/v2/retrieve.ts))

- All segments and all rule queries are embedded in one batch.
- Ranking blends cosine similarity with token overlap. Only tokens longer than 3 characters count toward overlap.
- If embeddings fail, ranking is lexical only.
- The 14,000/1,500-character windows in `spotting.ts` and `negotiateChunker.ts` split text into LLM context windows. They are not retrieval.

**Drafting** (pipeline 5)

- Templates, clauses, and playbook rules are selected by SQL: `contract_type` / `ILIKE` matching and status filters, with `LIMIT 50` for clauses, up to 200 playbook rules, and 1 template.
- No embeddings are involved.
- `DRAFTING_ALLOW_GENERIC_FALLBACK` defaults to on outside production.

---

## 5. Accuracy findings

### Critical

#### C1. PDF, DOCX and Markdown files become one chunk per document ✅

**Cause.**

- The docling parser joins blocks with a single newline ([parser.ts:252](../backend/src/modules/analysis/capabilities/ingest/document-structure/parser.ts#L252)).
- The chunker splits only on blank lines ([ragService.ts:12](../backend/src/RAG/ragService.ts#L12)).
- A "paragraph" longer than 800 characters is never split further.

Only TXT, CSV and JSON uploads, and documents that went through the legacy fallback parser, keep blank lines and get real chunks. Reproduction: a 13,955-character docling-style document produced **1 chunk**, while the same text with blank lines produced 24 chunks of at most 796 characters.

**Consequences.**

- **It stops being retrieval.** The top 5 results can be up to 5 whole documents pasted into the prompt. `legalAgent` and `askLawyer` do not truncate this context, so long documents risk context overflow and loss of attention in the middle of the prompt.
- **The embedding represents only the start of the document.** gemini-embedding-001 has an input limit of about 2,048 tokens (per the model documentation; not checked in code). The vector therefore reflects parties and recitals, or the call fails and the embedding is stored as NULL.
- **Citations point to the wrong place.** Ask AI Lawyer shows the first 200 characters of each source chunk ([askLawyerAgent.ts:62](../backend/src/agents/askLawyerAgent.ts#L62)). For a whole-document chunk that is the document header, not the clause the answer relied on.
- **Results depend on file format.** DPA Review uses RAG context when chunks exist and otherwise `documentText.substring(0, 14000)` ([dpaReviewAgent.ts:418](../backend/src/agents/dpaReviewAgent.ts#L418)):

  | DPA uploaded as | What the LLM reviews |
  |---|---|
  | PDF / DOCX | the whole DPA, with no cap |
  | TXT | 5 chunks, at most about 4,000 characters, which makes false "missing clause" findings likely |
  | PDF where RAG fails | the first 14,000 characters |

  Vendor Review and AI Ethics follow the same pattern, with a 12,000-character cap.

#### C2. The broad fallback regex can never match ✅

**Cause.** The pattern is built as `` `%(${broadTerms.join("|")})%` `` and used with Postgres `~*` ([ragService.ts:222](../backend/src/RAG/ragService.ts#L222), [ragService.ts:245](../backend/src/RAG/ragService.ts#L245)). `~*` is a POSIX regular-expression match, so `%` is a literal character rather than a wildcard. In reproduction the pattern returned `false` for "The indemnity and liability clause".

**Consequences.**

- Whenever both primary arms return nothing, search always falls through to the last resort: any 20 chunks in scope, ordered by `chunk_index`, across files.
- These reach the LLM as if they were relevant grounded context.
- DPA, Vendor and AI Ethics discard chunks from other files. `legalAgent` and `askLawyer` do not.

**When it triggers.** When pgvector is missing, the embedding call fails, or the files in scope have no stored vectors. In a healthy deployment dense search always returns rows, which leads to C3.

### High

#### C3. Vault RAG has no relevance floor ✅

- Dense search always returns the 20 nearest chunks, however unrelated they are.
- The LLM always receives 5 chunks and never a "no relevant content found" signal.
- For Ask AI Lawyer, which is positioned as strictly grounded, the default failure mode is therefore an answer that looks grounded but is not.

#### C4. The lexical arm rarely contributes ✅ (code) · ⚠️ (effect)

- `plainto_tsquery` ANDs every term. The fixed queries contain 20–30 terms, and no 800-character chunk contains all of them.
- `ILIKE '%<whole query>%'` requires the entire query string to appear verbatim, so it never matches either.
- The fusion weights make it worse:

  | Hit | Score |
  |---|---|
  | lexical-only, rank 1 | 0.3 / 61 = 0.0049 |
  | dense-only, rank 20 | 0.7 / 80 = 0.0088 |

  A lexical-only hit can never reach the top 5. Lexical matches only act as a boost to chunks that dense search already found.
- Legal retrieval depends heavily on exact tokens such as `Clause 14.2`, `Schedule 3` and defined terms, and dense embeddings are weak at those.

#### C5. Queries dilute user intent and cap coverage ⚠️

- On the initial Analyze turn, about 25 seed words are prepended to the first 120 characters of the prompt ([legalAgent.ts:238](../backend/src/agents/legalAgent.ts#L238)).
- The resulting embedding is an average of many topics. It tends to retrieve generic chunks and drowns out what the user actually asked.
- One query returning 5 chunks cannot cover a checklist-style review. A DPA review alone has 12 or more distinct topics (Art. 28(3)(a)–(h), sub-processors, international transfers, and so on).
- **Sequencing risk.** Fixing C1 on its own would make DPA, Vendor and AI Ethics reviews *less* accurate, because they would drop from seeing the whole document to seeing 5 small chunks.

#### C6. The index goes stale or holds duplicates ✅

| Code path | Problem |
|---|---|
| Negotiate save-step ([negotiate.ts:1133](../backend/src/routes/negotiate.ts#L1133)) | Content updated, no re-index |
| Accept redline ([documents.ts:909](../backend/src/controllers/documents.ts#L909)) | Content updated, no re-index |
| Drafting resume ([drafting-handler.ts:552](../backend/src/services/jobs/handlers/drafting-handler.ts#L552)) | Content updated, no re-index |
| Initial draft generation ([drafting-handler.ts:230](../backend/src/services/jobs/handlers/drafting-handler.ts#L230)) | Indexing is commented out, so new drafts are not searchable |
| Drafting refine ([drafting-handler.ts:462](../backend/src/services/jobs/handlers/drafting-handler.ts#L462)) | Re-chunks without deleting old chunks, so old and new versions are both retrieved |
| `updateDocument` ([documents.ts:637](../backend/src/controllers/documents.ts#L637)) | Delete then re-insert is fire-and-forget and not transactional; if the insert fails, the document silently disappears from search |

In practice, after a negotiation, Q&A over the same document answers from the pre-negotiation text.

### Medium

#### M1. Chunks carry no structural context ✅

- Vault chunks have no heading path, clause number or page.
- The `metadata` column is never populated.
- The document graph, built in the same ingestion job, already has clause boundaries, and Analysis already prefixes its embeddings with `[path · clauseType]`. The vault RAG ignores both.

#### M2. No embedding task type ✅

- None of the pipelines set `taskType`.
- gemini-embedding-001 supports asymmetric `RETRIEVAL_DOCUMENT` / `RETRIEVAL_QUERY` embeddings, which usually improve retrieval quality.
- Adopting them requires re-embedding all stored vectors.

#### M3. Follow-up questions are not rewritten ✅

- Follow-up retrieval uses the raw prompt and ignores the conversation history.
- A question such as "what about the other party's obligations?" retrieves poorly.
- Ask AI Lawyer with no documents selected sends zero context, and its prompt permits answers from "general legal principles". That conflicts with the README's claim that answers are strictly grounded.

#### M4. Investigation ranking is dominated by hand-tuned boosts ⚠️

- With RRF k=60 on short ranked lists (8–25 items), rank 1 and rank 25 in a channel score 1/61 and 1/85.
- After max-normalisation, the whole within-channel spread is about 0.09. That is smaller than the ±0.12 heuristic adjustments, so order is decided mostly by how many channels a unit appeared in and by the heuristics.
- The −0.12 definition penalty works against requirements that are about definitions, for example checking that "Personal Data" is defined consistently with GDPR.
- The shall/must modality regex only recognises English.

#### M5. The investigation has a recall ceiling ⚠️

- Only 16 units reach the LLM. Evidence ranked 17th or lower produces a false "not found".
- In compliance review, absence claims are the most damaging error. They should be backed by an exhaustive check, not by top-k retrieval.
- The in-memory BM25 has no stemming, so terminate/termination and processor/processing do not match, unlike the Postgres full-text arm.
- The exact channel's score has no IDF component. Ties are broken by document order, which biases results toward early clauses.

#### M6. Negotiate mixes scores on different scales ⚠️

- Cosine similarity between clauses from the same legal domain usually falls in a narrow band, while token overlap spans 0–1. The lexical term therefore likely drives the ordering.
- The 0.05 threshold has no effect when embeddings are present.
- Segments are truncated to 2,000 characters before embedding, so carve-outs and caps at the end of long clauses are invisible to the dense score.
- Negotiate is the only module with a gold evaluation set ([negotiate/eval](../backend/src/modules/negotiate/eval)), so this can be measured directly.

### Low

- The RRF dedupe key is `file_id` plus the first 50 characters of content. The chunk `id` would be exact.
- The lack of a vector index currently means exact nearest-neighbour search, which is good for accuracy. If an HNSW index is added later, the filtered queries (`user_id`, `file_id`) will lose recall unless iterative index scans are enabled.
- Degradation is silent. A pgvector or embedding outage moves search to lexical-only and then to the arbitrary last resort, visible only in logs.
- Pipelines 1–3 have no retrieval evaluation (recall@k, MRR), so none of their weights or thresholds are validated.

---

## 6. Recommended fix order

| # | Change | Addresses |
|---|---|---|
| 1 | Single-document reviewers (DPA, Vendor, AI Ethics, and Analyze on one file) use the full text or the document graph when it fits in the model's context, instead of top-5 RAG. **Land this before or together with #2.** | C1, C5 |
| 2 | Build vault chunks from graph nodes at clause level. Prefix each chunk with its heading path and clause number, store `node_id` and page in `metadata`, and hard-split oversized nodes. Force a full re-index; `reindexUnchunkedDocuments` skips files that already have chunks. | C1, M1 |
| 3 | Remove the last-resort fallback, or at least fix the regex. Add a similarity floor. Tell the LLM and the UI explicitly when retrieved context is insufficient. | C2, C3 |
| 4 | Re-index on every content write, and perform the delete and insert in one transaction. | C6 |
| 5 | Lexical search: use `websearch_to_tsquery` or OR-joined terms, issue one query per topic for checklist reviews, and add a GIN index on a stored `tsvector` column. | C4, C5 |
| 6 | Set embedding `taskType` and re-embed. | M2 |
| 7 | Rewrite follow-up queries using conversation history, and cite at chunk level. | M3, C1 |
| 8 | Build a gold retrieval set of (question, document, expected clause ids). Use it to tune RRF k (10–20 suits short lists), fusion weights, heuristics and review-pool size. Add stemming to the in-memory BM25. Require an exhaustive scan before reporting a clause as absent. | M4, M5, M6 |

---

## Appendix A — Reproduction

The chunker and the fallback pattern were copied verbatim from `ragService.ts` into a standalone script and run with Node:

```js
// splitIntoClauseAwareChunks copied verbatim from ragService.ts:11-36
const blocks = Array.from({ length: 120 }, (_, i) =>
  `${i + 1}. Clause ${i + 1}. The Supplier shall indemnify the Customer against losses arising under section ${i + 1} of this Agreement.`);
splitIntoClauseAwareChunks(blocks.join("\n"));   // docling-style (parser.ts:252)
splitIntoClauseAwareChunks(blocks.join("\n\n")); // TXT-style

// Broad fallback pattern, ragService.ts:222 (Postgres ~* is POSIX regex; % is literal)
const terms = ["indemnity", "liability", "termination", "confidential", "intellectual property",
  "payment", "governing law", "compliance", "data protection", "obligation"];
new RegExp(`%(${terms.join("|")})%`, "i").test("The indemnity and liability clause");
```

Output:

```
docling-style text: 13955 chars -> 1 chunk(s), largest 13955 chars
txt-style text:     14074 chars -> 24 chunk(s), largest 796 chars
fallback regex matches "The indemnity and liability clause": false
```

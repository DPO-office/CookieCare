# Analysis Pipeline — Issues That Can Impact Accuracy

**Date:** 2026-09-25 · **Commit analysed:** `78ce14e` (branch `development`)
**Test set:** `myAnalysis/test docs/` (4 DPAs)
**Scope:** The upload → structure graph → compliance investigation → bundle → verify path, as exercised by the phase dumps in `backend/src/modules/analysis/temp/`. Also covers flaws in the testing method itself.

Companion document: [RAG-ACCURACY-ANALYSIS.md](./RAG-ACCURACY-ANALYSIS.md). It covers the vault RAG path used when the same DPAs go through the **DPA Review** feature instead of Analysis.

## How to read this

**Status markers**

| Marker | Meaning |
|---|---|
| ✅ | Confirmed in code, or reproduced (on the existing dump in `backend/out/` or by running the code). |
| 🔶 | The code behaviour is confirmed, and the triggering pattern is present in the test PDFs. Whether it fires depends on how `docling.rs` split the PDF into blocks, so it should be checked against your ingest-graph dump for that document. |
| ⚠️ | Inferred from code; the effect has not been measured. |

**Limitation.** This environment has no `node_modules`, docling models or database, so the pipeline was **not** re-run on the four PDFs. Evidence here comes from:
- reading the code;
- extracting text from the PDFs with `pdftotext`;
- the one existing dump, `backend/out/doc_754b36ad-….json`. This is `DPA - 1.pdf`, produced by the older structure-tree tool.

---

## 1. Test set profile

| File | Source | Pages | Patterns that stress the pipeline |
|---|---|---|---|
| `DPA - 1 (2).pdf` | Bitrix24 / Alaio, Word 365 | 17 | Three-level decimal numbering (2.5.1). 23 number-only lines. Inline "Appendix 2 to this DPA…" references that start a line. Appendix 2 restarts numbering at 1–9. |
| `DPA - 2.pdf` | Salesforce, Word 2019, signed via Docusign | 17 | 83 clause numbers on their own line, separate from the clause text. Docusign ID, title and date repeated on all 17 pages. Many signature blocks. Schedule 2 written as `Label: value` lines. |
| `DPA - 3.pdf` | Entrust Datacard, Acrobat PDFMaker | 17 | Page numbers as bare lines (2–12). Heading typo `INTERNATIONAL DATA TRANFERS`. Schedule 1 uses unnumbered sub-headings with bullets. Schedule 2 is the full 2010 SCC text (Clauses 1–12 restart numbering, with ranges like "Clauses 9 to 12" and "Clause 5(a) to (e), and (g) to (j)"). Security measures written as `Label: text`. |
| `DPA - 5.pdf` | HCL vendor DPVSA, Word 365, US Letter | 16 | 26 definitions in the form `Term means:` with the definition on the next line. Running header repeated 15 times. Page-number lines. 28 number-only lines. |

All four are Word-generated, text-layer PDFs, so OCR does not apply. See T7 for what the set does not cover.

---

## 2. Where the issues sit

```mermaid
flowchart LR
  UP["PDF upload"] --> P["1 Parse<br/>P1 to P6"]
  P --> G["2 Structure graph<br/>G1 to G5"]
  G --> U["3 Evidence units<br/>E1 to E5"]
  U --> R["4 Hybrid retrieval<br/>R1 to R5"]
  R --> V["5 LLM candidate review<br/>V1 to V2"]
  V --> B["6 Expansion and bundle<br/>B1 to B2"]
  B --> X["7 Verify and report<br/>X1 to X2"]
  G -.-> D1[("ingest-graph dump")]
  U -.-> D0[("NOT dumped")]
  B -.-> D2[("compliance-bundles dump")]
  X -.-> D3[("pre-report dump")]
```

Stage 3 (evidence units) has no dump. The graph can be correct while stage 3 discards the evidence (E1, E2), and that loss is invisible in the current workflow.

---

## 3. Summary

| ID | Stage | Issue | Severity | Status | Test docs |
|---|---|---|---|---|---|
| E1 | Units | A clause's own text is excluded once it has any child (subclause, list item, or continuation paragraph) | **High** | ✅ | all |
| G1 | Graph | The `Label: text` pattern turns operative text into "definitions", which are then dropped | **High** | 🔶 | 2, 3 (also 1, 5) |
| E2 | Units | Definition nodes never become evidence units | **High** | ✅ | all |
| P2 | Parse | Clause numbers split from their text, or dropped as list markers, so numbering structure is lost | **High** | 🔶 | 2, 5, 1 |
| P1 | Parse | Page headers, footers and page numbers are not filtered and become nodes and units | **High** | 🔶 | 2, 5, 3 |
| X1 | Verify | It is unclear which verifier produced the report (code and docs disagree on the default) | **High** | ✅ | all |
| X2 | Verify | Phase 4B lexical matcher false misses (P-4B-01, still open) | **High** | ✅ | 1 (and Mastercard) |
| P3 | Parse | Fallback parser creates one node per line, cutting sentences into fragments | **High** when it triggers | ✅ | any (e.g. docling models missing) |
| G2 | Graph | For `Term means:` definitions, the definition text becomes a separate node | Medium | 🔶 | 5 |
| G3 | Graph | Appendix/schedule boundaries and numbering restarts are misplaced | Medium | ✅ legacy · 🔶 current | 1, 2, 3 |
| V1 | Review | The LLM role review sees only the first 1,800 chars of each unit | Medium | ✅ | 2, 3 |
| B1 | Bundle | Expansion is capped at 12, with parent context added last | Medium | ✅ | all |
| R4 | Retrieval | Review pool of 16, so an absence claim is only a top-16 claim | Medium | ✅ | all |
| E4 | Units | Parent text is copied into every child's search text, so siblings crowd the pool | Medium | ⚠️ | all |
| R1 | Retrieval | Heuristic relationship-scope filter runs before ranking | Medium | ⚠️ | 2 |
| G4 | Graph | Reference ranges only partly parsed | Medium | ✅ | 3 |
| G5 | Graph | LLM relation discovery and adjudication are off, so ambiguous references stay unresolved | Medium | ✅ | all |
| P4 | Parse | The 99.5% text-coverage gate cannot detect text the parser dropped | Medium | ✅ | all |
| R5 | Retrieval | Dense retrieval degrades silently when embeddings fail | Medium | ✅ | all |
| V2 | Review | LLM stages are non-deterministic | Medium | ⚠️ | all |
| R2 | Retrieval | No stemming or typo tolerance | Low–Med | ✅ | 3 |
| R3 | Retrieval | RRF k=60 on short lists, so hand-tuned boosts decide the order | Low–Med | ✅ | all |
| B2 | Bundle | Expansion follows resolved relations only | Low–Med | ✅ | all |
| E3 | Units | Units shorter than 20 chars are dropped | Low | ✅ | 2, 3 |
| E5 | Units | Table rows lose their column headers | Low | ⚠️ | (none obvious) |
| P5 | Parse | OCR is English-only and images are skipped | Low (this set) | ✅ | none |
| P6 | Parse | Spanned table cells are flattened | Low | ⚠️ | (none obvious) |

Issues in the testing method itself are listed separately in §5 (T1–T8).

---

## 4. Details

### Stage 1 — Parsing ([parser.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/parser.ts))

#### P1. Page furniture is not filtered 🔶 · High

- **Cause.** `orderedItems()` walks `document.body`. No code in the ingest module filters `page_header`, `page_footer`, footnotes or `content_layer`.
- **Test docs.**
  - `DPA - 2`: "Docusign Envelope ID: 6A0D…" ×17, "Salesforce Data Processing Addendum" ×17, "April 2026" ×17.
  - `DPA - 5`: "HCL - Data Processing and Vendor Security Agreement" ×15.
  - `DPA - 3` and `DPA - 5`: bare page numbers.
- **Effect** (if docling.rs emits these in the body):
  - Every repeated header of 20 characters or more becomes an evidence unit. These match queries like "data processing" or "security" and take slots in the 16-unit review pool.
  - "Docusign Envelope ID: …" becomes a definition 17 times (see G1).
  - A header that lands between the two halves of a clause splits that clause into two nodes.
- **Check in your dump:** search the ingest-graph JSON for `Docusign Envelope ID` and `HCL - Data Processing`.

#### P2. Clause numbering lost when the number is separate from the text 🔶 · High

- **Cause.**
  - The parser uses `item.text` and ignores `marker` / `enumerated`, so a Word auto-number that docling stores as a list marker is dropped.
  - If docling instead emits the number as its own block ("2.1."), `NUMBER_RE` ([hierarchy.ts:30](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/hierarchy.ts#L30)) requires text after the number, so the block is not recognised as a clause marker.
- **Test docs.** Number-only lines: `DPA - 2` 83, `DPA - 5` 28, `DPA - 1` 23.
- **Effect.**
  - Clauses become unnumbered paragraphs or list items with no hierarchy.
  - Many `numbered_parent_missing` warnings; the graph becomes "degraded", not "blocked".
  - References like "Section 6.3" cannot resolve.
  - Structural paths and citations are wrong.
  - The 5-character number block is below the 20-character unit minimum, so it disappears.
- **Check in your dump:** compare the count of `clause`/`subclause` nodes with the number of numbered clauses in the PDF. Look for nodes whose text is only `"2.1."`.

#### P3. Fallback parser produces one node per line ✅ · High when triggered

- **Cause.** When docling fails or its PDF models are missing (`DOCLING_RS_HOME` unset), `legacyFallback` → `nativeTextDocument` makes every line a block. TXT, CSV and JSON uploads always take this path.
- **Evidence.** The existing `DPA - 1.pdf` dump (old tool) has **307 of 545 paragraphs starting mid-sentence**, and every paragraph is at most 99 characters, i.e. one PDF line.
- **Effect.**
  - Obligations are split across nodes: "delete…" is on one line and "unless applicable law…" on the next.
  - The graph is only "degraded" (warning `format_parser_fallback`), so analysis still runs on fragments.
- **Check:** the parser name (`docling` vs `legacy-fallback`) in the graph, and `GET /api/health` for PDF-model readiness.

#### P4. The text-coverage gate is self-referential ✅ · Medium

- **Cause.** Coverage divides node text by `canonicalText`, and `canonicalText` is built from the same blocks ([validator.ts:17-27](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/validator.ts#L17)). It is therefore about 100% by construction.
- **Effect.** Text docling never extracted (headers, footnotes, text boxes, cells, missed OCR) cannot be detected. "Coverage 100%" gives false confidence. Only comparison against an independent extraction (`pdftotext`) or the PDF itself can reveal dropped text.

#### P5. OCR is English-only and images are skipped ✅ · Low for this set

- **Cause.** `ocrLang: "en"`, `fetchImages: false`.
- **Effect.** No impact on these four text-layer PDFs. Scanned or non-English DPAs, and stamps or signatures rendered as images, will lose text.

#### P6. Spanned table cells are flattened ⚠️ · Low

- **Cause.** `tableText` writes each spanned cell only into its first grid position.
- **Effect.** Merged-cell tables (common in Annex I) lose alignment between cells.

### Stage 2 — Structure graph ([hierarchy.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/hierarchy.ts), [relations.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/relations.ts))

#### G1. `Label: text` becomes a "definition" 🔶 · High

- **Rule.** Any block that starts with at most 80 characters and at most 10 words, contains no `. ; ! ?`, begins with a capital, and is followed by `: text` is classified as a definition ([hierarchy.ts:61-62](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/hierarchy.ts#L61)).
- **Precedence.** Definition classification wins over every other marker, numbered clauses included ([hierarchy.ts:209](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/hierarchy.ts#L209)). A block like "3. Customer must: (a) …" becomes a definition.
- **Test-doc hits.**

  | Document | Lines that would become definitions |
  |---|---|
  | `DPA - 2` Schedule 2 | "Role: For the purposes of SCC Module 2 Customer is a Controller…"; "Activities relevant to the data transferred under these clauses: Performance of the Services…"; "Data exporter(s): …"; "Data importer(s): …" |
  | `DPA - 3` Schedule 1 | "Reliability of Personnel: Entrust Datacard conducts background checks…"; "Compliance, audits, and certifications: …" |
  | `DPA - 3`, `DPA - 2` main body | Schedule index lines such as "Schedule 1: Details of the Processing" (these also compete with the real schedule as reference targets) |
  | `DPA - 2` | Signature blocks; the Docusign header |

- **Effect.** Combined with E2, these passages are **removed from investigation entirely**. That includes Art 28(3) particulars, the controller/processor role, personnel confidentiality and audit evidence. Expect false "not located" results.
- **Check in your dump:** list nodes with `kind: "definition"` and read their `definedTerm`. Anything that is not a real defined term is a hit.

#### G2. `Term means:` loses its definition text 🔶 · Medium

- **Cause.** The definition node is only the block "Controller means:". The actual definition is the next block, which becomes an ordinary paragraph.
- **Test docs.** `DPA - 5`, 26 definitions.
- **Effect.**
  - The definitions index points to text with no meaning.
  - `defined_by` expansion hands the LLM an empty definition.
  - Checks that depend on definitions (for example, whether "Personal Data" is at least as broad as the GDPR definition) cannot be evaluated.

#### G3. Boundary and numbering-restart errors ✅ (legacy dump) · 🔶 (current) · Medium

- **Evidence in the old dump of `DPA - 1`.**
  - Main clauses **6–13** (security, sub-processors, incidents, audits, DPIA, transfers) sit under a false `appendix-2` node. It was created from the line "Appendix 2 to this DPA and such obligations…".
  - "11. 4 The security…" was split into a separate clause.
- **Current code.**
  - The logic is stricter: a boundary line must be heading-like, or be exactly "Appendix 2".
  - "Heading-like" includes any all-caps block of 100 characters or less.
  - Schedule index lines can open a namespace if docling labels them as headers.
  - Appendix 2 in `DPA - 1` restarts at 1–9. If its heading is missed, those items collide with main clauses 1–9. "Section 8 (Data Incidents)" could then resolve to Appendix 2 item 8 ("Data Centers & Network Security").
- **Check:** for each clause node, confirm `namespace` and the parent path against the PDF.

#### G4. Reference ranges only partly parsed ✅ · Medium

- **Cause.** `RANGE_REFERENCE_RE` only handles "clauses N to M **of the appendix/schedule X**" ([relations.ts:21](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/relations.ts#L21)).
- **Test docs.** `DPA - 3` SCC: "Clauses 9 to 12", "Clause 4(b) to (i)", "Clause 5(a) to (e), and (g) to (j)". Only the first target of each is linked.
- **Effect.** Dependency and third-party-beneficiary expansion misses the clauses in the rest of each range.

#### G5. LLM relation discovery and adjudication are off ✅ · Medium

- **Cause.** `DOCUMENT_GRAPH_LLM_RELATIONS=0` in the [Dockerfile](../CookieCare-main/Dockerfile). Adjudication is off by default.
- **Effect.**
  - Implicit references ("the Security Measures", "as set out above") are never linked.
  - Ambiguous references stay ambiguous.
  - Expansion follows only resolved edges (B2), so their targets never enter the bundle.
- This is a deliberate privacy trade-off; its accuracy cost is not measured.

### Stage 3 — Evidence units ([evidence-index.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/evidence-index.ts))

#### E1. A clause's own text is excluded once it has children ✅ · High

- **Rule.** Only **leaf** nodes of kind clause, subclause, paragraph or list_item, with at least 20 characters, become units ([evidence-index.ts:117-124](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/evidence-index.ts#L117)).
- **What counts as a child.** Continuation paragraphs attach to the last numbered clause ([hierarchy.ts:210](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/hierarchy.ts#L210)). So **any numbered clause followed by a sub-item or a second paragraph loses its own text** as a unit.
- **Test docs.**
  - `DPA - 1` §2.5 "Deletion on Term Expiry… delete… *unless any applicable law requires storage*" has children 2.5.1 and 2.5.2, so it is not a unit. This is the same Bitrix G4 proviso as in P-4B-01. The legacy bundles found it; graph-native retrieval can miss it.
  - Other examples: `DPA - 1` §7.2 and §11.3; `DPA - 2` §6.3 (audit) with §6.3.1–6.3.5.
- **Effect.**
  - The parent text survives only inside each child's **search text** (E4). The quote the LLM reviews is the child's own text.
  - The parent's obligation reaches the LLM only through `structural:parent_context` expansion. That requires the parent text to be under 2,000 characters, a child to have been selected first, and the expansion budget not to be exhausted (B1).
- **Check:** for each gold clause, confirm it exists as a unit's `rawText` in the bundle, not merely as `parent_context`.

#### E2. Definitions are never units ✅ · High

- **Cause.** `OPERATIVE_KINDS` excludes `definition`.
- **Effect.**
  - Real definitions are reachable only through `defined_by` expansion.
  - Everything G1 misclassifies disappears.
  - The −0.12 "definition penalty" in hybrid retrieval can never fire for graph units, so that code is dead.

#### E3. Units shorter than 20 characters are dropped ✅ · Low

- **Examples.** "Role: Processor" (also a G1 hit), "None.", "Not applicable."
- **Effect.** Short answers that prove absence, such as "Special categories: None", cannot be cited.

#### E4. Parent text is duplicated into each child's search text ⚠️ · Medium

- **Cause.** `ancestorHeading` returns the parent's `title`. For numbered clauses the title is the **entire block text after the number** ([hierarchy.ts:108-110](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/hierarchy.ts#L108)).
- **Effect.**
  - All siblings share their parent's vocabulary, so BM25 and exact matching tie across them.
  - Siblings of one clause can fill the 16-unit pool and push out other relevant clauses.
- **Check:** look for bundles where several items share one parent.

#### E5. Table rows lose their column headers ⚠️ · Low

- **Cause.** Row units hold only the row's cell text.
- **Effect.** A row such as "Employees · name, email" arrives without "Categories of data subjects / Categories of data". Rows whose cells aren't contiguous in the text are skipped silently.

### Stage 4 — Retrieval ([hybrid-retrieval.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/hybrid-retrieval.ts), [build-queries.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/build-queries.ts))

#### R1. Heuristic scope filter runs before ranking ⚠️ · Medium

- **Cause.** Units whose inferred `relationshipScope` does not match the requirement are dropped before retrieval.
- **Test docs.** `DPA - 2` makes Customer both Controller (SCC Module 2) and Processor (Module 3).
- **Effect.** If the inference is wrong, the correct clause is removed before any ranking and cannot be recovered later.

#### R2. No stemming or typo tolerance ✅ · Low–Medium

- **Cause.** BM25 tokenises on `[a-z0-9]+` with no stemming. The exact channel is a substring match.
- **Effect.**
  - "terminate" does not match "termination"; "processor" does not match "processing".
  - `DPA - 3` "DATA TRANFERS" loses its heading match with "transfers".
- Whitespace **is** collapsed in unit search text, so P-4B-01's Bug A does not affect retrieval, only the Phase 4B matcher.

#### R3. RRF k=60 on short lists ✅ · Low–Medium

- **Cause.** Within one channel, rank 1 and rank 25 end up about 0.09 apart after normalisation. The heuristic adjustments are ±0.12.
- **Effect.** Order is decided by the number of channels that hit and by the hand-tuned boosts, which have never been measured against gold results.

#### R4. Review pool of 16 ✅ · Medium

- **Effect.**
  - Evidence ranked 17th or lower is never reviewed.
  - "Not located" means "not in the top 16", not "absent from the document".
  - Combined with E4 crowding and P1 junk units, the effective pool is smaller than 16.

#### R5. Dense retrieval degrades silently ✅ · Medium

- **Cause.** When embedding calls fail or hit rate limits, retrieval falls back to exact + BM25 only.
- **Effect.** Results change between runs depending on Gemini quota. The only trace is a log event (`compliance.investigation.embedding.degraded`).

### Stage 5 — LLM candidate review ([rerank-evidence.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/rerank-evidence.ts))

#### V1. The review sees only the first 1,800 characters of each unit ✅ · Medium

- **Cause.** Each candidate is truncated to 1,800 characters before the LLM assigns its role ([rerank-evidence.ts:117](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/rerank-evidence.ts#L117)).
- **Test docs.** Long clauses in `DPA - 2` (e.g. §6.3.2) and the `DPA - 3` SCC clauses.
- **Effect.** Provisos, carve-outs and caps at the end of a long clause are invisible when deciding its role, so the clause can be marked irrelevant.

#### V2. LLM stages are non-deterministic ⚠️ · Medium

- **Cause.** Candidates are reviewed in batches of 4 by an LLM. The code comments acknowledge inconsistent structured output.
- **Effect.** A single run per document cannot distinguish a real defect from run-to-run noise.

### Stage 6 — Expansion and bundle ([expand-evidence.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/expand-evidence.ts), [build-bundle.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/build-bundle.ts))

#### B1. Expansion cap of 12, parent context added last ✅ · Medium

- **Cause.** `MAX_EXPANSIONS = 12` ([expand-evidence.ts:29](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/investigation/expand-evidence.ts#L29)). Relation-based expansions are added first; parent context (the fix for E1) comes last (line 161) and is skipped for parents over 2,000 characters.
- **Effect.** When relation expansions use up the budget, the parent context that would have supplied the missing clause text never enters the bundle.

#### B2. Expansion follows resolved relations only ✅ · Low–Medium

- **Effect.** Because of G4 and G5, references that are partial ranges or ambiguous never bring their targets into the bundle.

### Stage 7 — Verification and report

#### X1. Which verifier produced the report is unclear ✅ · High (for testing)

| Source | Says the default is |
|---|---|
| [rollout.ts:10](../CookieCare-main/backend/src/modules/analysis/capabilities/act/compliance/runtime/rollout.ts#L10) (code) | `canonical` |
| investigation README, compliance-verification README, `runLegacyVerification` comment | `legacy` |

- Legacy and shadow modes run the Phase 4B matcher (X2). Canonical mode does not.
- Unless `COMPLIANCE_VERIFICATION_MODE` is recorded for each run, you cannot tell which engine's accuracy you measured.
- The pre-report dump's `handedToReporting` is what the report actually shows. Bundles in `latest.json` are not the same thing.

#### X2. Phase 4B matcher false misses ✅ · High (legacy/shadow modes)

Documented in [P-4B-01](../CookieCare-main/docs/analysis-phase-problems/P-4B-01-lexical-matcher-bitrix-vs-mastercard.md) and still open:
- **Bug A.** `includes()` is whitespace-sensitive.
- **Bug B.** The G1/G4 trigger phrases are too narrow.
- **Bug C.** The Phase 5 CHOICE aggregation cascades those misses into the requirement status.

The document also gives Bitrix-specific ground truth that can be reused as gold data.

### Same documents through DPA Review (vault RAG)

If a DPA is reviewed through the **DPA Review** page instead of Analysis, the findings in [RAG-ACCURACY-ANALYSIS.md](./RAG-ACCURACY-ANALYSIS.md) apply:
- **C1.** A docling-parsed PDF becomes one chunk, so the review sees the whole DPA. A TXT upload would get only 5 chunks.
- **C2 / C3.** Broken fallback regex; no relevance floor.
- **C5.** One keyword query cannot cover the Art 28 checklist.

---

## 5. Issues in the testing method

The current method is: upload a document, dump each phase to files, then give a general LLM the document plus the dumped nodes or bundle and ask how accurate they are.

#### T1. The LLM judge has no ground truth

- "How accurate is it?" produces a score with no definition of accuracy behind it. It cannot be reproduced, and it drifts with the prompt.
- LLM judges are weakest at the error that matters most here: **omissions**. In a 17-page DPA plus roughly 700 nodes, the judge is unlikely to notice a clause that is missing (P2, E1) or a clause mislabelled as a definition (G1).
- The judge reads the PDF through its own text extraction, so it cannot confirm page furniture (P1) or text dropped by docling (P4).

#### T2. What is judged is not what is consumed

- The graph gets judged, but investigation consumes **evidence units**: leaves only, definitions removed, parent text only in search text (E1–E4).
- A graph that looks right can still lose the evidence.
- **Fix:** dump the units (`buildEvidenceUnits(graph)`) and judge those too.

#### T3. Bundles are judged for plausibility, not recall

- The questions that matter are:
  - Is each gold clause for each Art 28(3) element **in the bundle as `rawText`**?
  - Did it reach the LLM review?
  - What role was it given?
- These need a per-element list of gold clauses. P-4B-01 already has one for Bitrix (`DPA - 1`).

#### T4. One run per document

- The candidate review, verification, relation adjudication (when enabled) and the embedding path (R5) all vary between runs.
- Measure at least 3 runs per document and report the variance.

#### T5. Run configuration is not recorded

Each of these changes results and should be captured with every run:
- `COMPLIANCE_VERIFICATION_MODE`
- `DOCUMENT_GRAPH_LLM_RELATIONS`
- `DOCUMENT_GRAPH_LLM_ADJUDICATION`
- `ANALYSIS_SEMANTIC_RETRIEVAL` (off by default)
- docling readiness (`/api/health`)
- parser name (`docling` vs `legacy-fallback`)
- whether dense retrieval degraded

#### T6. Dumps overwrite each other

The `latest.json` files for bundles and pre-report are replaced on every run. Keep the stamped copies, or copy each run's output folder, before re-running.

#### T7. The test set is narrow

- Covered: four Word-generated, English, text-layer DPAs.
- Not covered:
  - scanned PDFs (P5)
  - DOCX uploads (the earlier P-4B-01 runs used DOCX)
  - table-heavy Annex I (E5, P6)
  - non-English documents
  - other contract types
- On the positive side, the four documents do cover furniture, split numbering, `Label: value` annexes and embedded SCCs, which makes them a good structural stress set.

#### T8. Mixed dump formats

- `backend/out/doc_754b36ad-….json` comes from the **old** structure-tree tool (`spanId`, `legacySegmentCount`). It is not the current `CanonicalDocumentGraph`.
- Conclusions from it (for example the false Appendix 2 parenting in G3) describe the old segmenter. Re-check them against the current ingest-graph dump.

---

## 6. Recommended test protocol

1. **Gold file per DPA** (about 1–2 hours each), listing:
   - every numbered clause: label, first 8 words, page;
   - every real definition;
   - for each Art 28(3) element (and each transfers element), the clause or clauses that prove it, or "absent".
2. **Graph metrics.** Use the existing [benchmark.ts](../CookieCare-main/backend/src/modules/analysis/capabilities/ingest/document-structure/benchmark.ts), which compares an extracted graph with a human gold graph. Measure node recall/precision, parent accuracy, numbering coverage, definition precision/recall and reference resolution.
3. **Unit and bundle metrics.**
   - Gold clause present as a unit (catches E1, E2, G1).
   - Gold clause in the top 16 (R4).
   - Gold clause kept as primary after review (V1).
   - Gold clause in the final bundle (B1).
4. **Verdict accuracy.** Compare each requirement status with the gold result, with at least 3 runs per document and a fixed, recorded configuration (T5).
5. **Keep the LLM judge for diagnosis, not scoring.** When it is used, ask targeted questions with the relevant PDF pages attached. For example: "List every numbered clause on pages 3–5 that has no node", or "Which of these `definition` nodes are not defined terms?"

## 7. Quick checks on your existing dumps

| Check | Issue |
|---|---|
| Nodes whose text contains `Docusign Envelope ID`, `HCL - Data Processing`, or is a bare page number | P1 |
| `clause` / `subclause` node count vs numbered clauses in the PDF; nodes whose text is only `"N.N."` | P2 |
| `parser.name` in the graph | P3 |
| `kind: "definition"` nodes with a `definedTerm` that is not a real defined term (Role, Data exporter(s), Reliability of Personnel, Schedule 1…) | G1 |
| Definition nodes whose text ends in `means:` | G2 |
| `namespace` of main clauses 6–13 in `DPA - 1` | G3 |
| Any gold clause that appears in a bundle only as `parent_context`, or not at all | E1, B1 |
| Bundles where several items share one parent | E4 |
| `compliance.investigation.embedding.degraded` in the session compliance log | R5 |
| `meta.graphNativeMode`, plus the verification mode in the pre-report `whatSystemDid` | X1 |

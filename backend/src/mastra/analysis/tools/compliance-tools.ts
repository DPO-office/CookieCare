import { reusableEntries, applyReuse } from "../utils/reuse.js";
import { confirmAboveUsd, estimateBatches } from "../utils/estimate.js";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { ANALYSIS_MODELS } from "../agents/model/index.js";
import type { ComplianceRunState } from "../context.js";
import { cardsFor, pendingBatches, pendingFor, referenceDocuments, subjectOf, unavailableLinks } from "../context.js";
import { estimateUsdCost } from "../utils/tokens.js";
import type { AnalysisDocument } from "../schemas/document.js";
import type { RequestContext } from "../utils/assess.js";
import { ledgerEntriesFor, notCheckedEntry } from "../utils/ledger.js";
import { assessWithReading, locate, locatorItems, sectionExcerpt } from "../utils/reading.js";
import { parseCitation } from "../utils/citation.js";
import { decideScope, searchCardsByTopic } from "../utils/scope.js";
import type { TopicResolver } from "../utils/scope.js";
import type { RuleCard } from "../schemas/rule-card.js";
import { formatVerdictCounts, humanVerdict, joinShort, makeTraceStep } from "../schemas/trace.js";
import { CRITERIA_REGIME } from "../utils/criteria.js";
import { createDocumentTools } from "./document-tools.js";
import { createKnowledgeTools } from "./kb-tools.js";

/** Pre-resolves non-citation topic phrases for a regime using KB search when available, else safe local topic matching. */
export async function buildTopicResolver(state: Pick<ComplianceRunState, "actorId" | "catalog">, regimeId: string, cards: RuleCard[],
  queries: { include?: string[]; exclude?: string[]; focus?: string[] }): Promise<TopicResolver> {
  const cache = new Map<string, RuleCard[]>();
  const all = new Set([...(queries.include ?? []), ...(queries.exclude ?? []), ...(queries.focus ?? [])].filter(q => q.trim() && !parseCitation(q).length));
  for (const query of all) {
    if (state.catalog.search) {
      try {
        const hits = await state.catalog.search(state.actorId, regimeId, query, 25);
        cache.set(`search:${query}`, hits);
      } catch { /* fall back to local card search below */ }
    }
  }
  return (query, kind) => {
    const searched = cache.get(`search:${query}`);
    if (searched) return searched;
    return searchCardsByTopic(cards, query, { titleOnly: kind === "exclude" });
  };
}

/** Characters one read_section call returns to the specialist. */
export const SPECIALIST_READ_LIMIT = 6_000;

/** Batches assessed at the same time inside one assess_batches call. */
const PARALLEL_BATCHES = 4;
/** Scopes larger than this auto-pause for user confirmation even when confirmScope was omitted/false. */
const AUTO_CONFIRM_MAX_ITEMS = 40;
const AUTO_CONFIRM_MAX_BATCHES = 18;

export function complianceBudgetStatus(state: ComplianceRunState): string | null {
  if (state.budgetExceeded) return state.budgetExceeded;
  // Generous runaway safety ceiling (normal full checks finish well below this; prevents infinite loops).
  const maxCost = state.maxCostUsd ?? (Number(process.env.ANALYSIS_COMPLIANCE_BUDGET_USD) || 2.5);
  const maxCalls = state.maxAssessorCalls ?? (Number(process.env.ANALYSIS_COMPLIANCE_MAX_CALLS) || 80);
  if ((state.costUsd ?? 0) >= maxCost) {
    state.budgetExceeded = `compliance safety cap reached ($${(state.costUsd ?? 0).toFixed(2)} / $${maxCost.toFixed(2)})`;
  } else if (state.usage.calls >= maxCalls) {
    state.budgetExceeded = `compliance call safety cap reached (${state.usage.calls} / ${maxCalls} calls)`;
  }
  return state.budgetExceeded ?? null;
}

/** The brief's entry for a document; a what-if copy uses the entry of the document it was made from. */
function briefEntry(state: ComplianceRunState, doc: AnalysisDocument) {
  return state.run.brief.documents.find(b => b.docId === (doc.derivedFrom?.docId ?? doc.id) || b.docId === doc.id);
}

/**
 * The compliance specialist's tools: the shared reading and knowledge tools plus the four that only a compliance check
 * has (set_scope, assess_batches, reassess_rule, progress). Created per run: the closure is the only state they touch.
 */
export function createComplianceTools(state: ComplianceRunState) {
  // The specialist does not read whole pages (the assessor reads the documents itself), reads sections in short parts,
  // and gets compact law lookups: its context is re-sent on every step, so every read is paid for again and again.
  const { read_page: _wholePages, ...documentTools } = createDocumentTools(state, { readLimit: SPECIALIST_READ_LIMIT,
    fetchNote: () => "Added as a reference document: batches assessed from now on read it." +
      (state.ledger.some(e => e.status !== "superseded") ? " Rules already assessed did not see it; use reassess_rule for one whose answer depends on it." : "") });
  const shared = { ...documentTools, ...createKnowledgeTools(state, { compact: true }) };

  const setScope = createTool({
    id: "set_scope",
    description: "Propose which provisions of one law or playbook to check. Code corrects the list and returns the final scope.",
    inputSchema: z.object({ regimeId: z.string(),
      rules: z.array(z.object({ citation: z.string(), reason: z.string() })).describe("Provisions to check, each with a short reason") }),
    execute: async ({ regimeId, rules }) => {
      if (regimeId === CRITERIA_REGIME || regimeId.startsWith("playbook:"))
        return { note: "This rule set was supplied by the user and is already in scope in full. Assess its batches." };
      const allowed = state.run.brief.regimes.map(r => r.id);
      const regimes = await state.catalog.listRegimes(state.actorId);
      const matchedRegime = regimes.find(r => r.id === regimeId);
      if (!matchedRegime) return { error: `"${regimeId}" is not an available law. Call list_regimes.` };
      if (allowed.length && !allowed.includes(regimeId) && regimeId !== state.run.brief.playbookDocId && !regimeId.startsWith("playbook:"))
        return { error: `The request is limited to: ${allowed.join(", ")}.` };
      const cards = await cardsFor(state, regimeId);
      const documentTypes = state.subjects.map(d => d.profile?.documentType).filter((t): t is string => !!t);
      const resolveTopic = await buildTopicResolver(state, regimeId, cards, state.run.brief.scope);
      const decision = decideScope({ regimeId, cards, proposed: rules, brief: state.run.brief, documentTypes, resolveTopic });
      const batchCount = new Set(decision.items.map(i => i.batchKey)).size;
      state.run.scope = [...state.run.scope.filter(s => s.regimeId !== regimeId), decision];
      // Estimate before spending: results already recorded in the session are reused (free), the rest is priced. A check
      // above the threshold (or very large) waits for the user's go instead of being cut off by a budget halfway.
      const reusable = await reusableEntries(state);
      const reusableKeys = new Set(reusable.map(e => `${e.documentIds[0]}|${e.ruleId}`));
      const toAssess = pendingBatches(state).map(b => ({ ...b, ruleIds: b.ruleIds.filter(r => b.docIds.some(d => !reusableKeys.has(`${d}|${r}`))) }))
        .filter(b => b.ruleIds.length);
      const estimate = estimateBatches(state, toAssess);
      const needsConfirmation = !state.run.brief.confirmScope && !state.confirmedByUser &&
        (estimate.usd > confirmAboveUsd() || decision.items.length > AUTO_CONFIRM_MAX_ITEMS || batchCount > AUTO_CONFIRM_MAX_BATCHES);
      if (needsConfirmation) state.run.brief.confirmScope = true;
      state.run.estimate = { ...estimate, needsConfirmation };
      state.run.status = state.run.brief.confirmScope ? "awaiting_scope_confirmation" : "assessing";
      state.run.updatedAt = new Date().toISOString();
      await state.store.saveRun(state.run);
      const regimeName = matchedRegime.name;
      if (!decision.items.length && decision.unmatched.length) {
        state.emptyScopes = (state.emptyScopes ?? 0) + 1;
        state.onTrace?.(makeTraceStep(`comp-scope-${state.run.id}-${regimeId}`, `Could not match provisions in ${regimeName}`, "warn", {
          stage: "compliance",
          detail: `${decision.unmatched.length} requested citation${decision.unmatched.length === 1 ? "" : "s"} not found`,
        }));
        // Proposing other spellings of the same citations does not help; say what the law's provisions look like.
        const sample = cards.slice(0, 5).map(c => c.citation.label).join("; ");
        return { error: `None of the proposed provisions exist in this law, so nothing can be checked yet. Its provisions are ` +
          `labelled like: ${sample}. Use find_rules to locate the right ones once, then call set_scope again; if they ` +
          "still cannot be found, stop and say so.", notFound: decision.unmatched };
      }
      const scopeDetailParts = [
        decision.items.length <= 4
          ? joinShort(decision.items.map(i => i.citationLabel), 4)
          : `${batchCount} assessment ${batchCount === 1 ? "group" : "groups"}`,
        decision.dropped.length ? `skipped ${decision.dropped.length} not verifiable from text alone` : null,
        decision.unmatched.length ? `${decision.unmatched.length} not found` : null,
        reusable.length ? `${reusable.length} already checked earlier (reused)` : null,
        estimate.modelCalls ? `about ${estimate.modelCalls} model calls, ~$${estimate.usd.toFixed(2)}` : null,
        state.run.brief.confirmScope ? "awaiting your confirmation" : null,
      ].filter((x): x is string => !!x);
      state.onTrace?.(makeTraceStep(
        `comp-scope-${state.run.id}-${regimeId}`,
        `Selected ${decision.items.length} ${decision.items.length === 1 ? "provision" : "provisions"} from ${regimeName}`,
        decision.unmatched.length ? "warn" : "done",
        { stage: "compliance", detail: scopeDetailParts.join(" · ") },
      ));
      return {
        rules: decision.items.map(i => `${i.citationLabel}${i.focus ? " (focus)" : ""} — ${i.group}`),
        notFound: decision.unmatched, dropped: decision.dropped.map(d => `${d.citationLabel}: ${d.reason}`), notes: decision.notes,
        batches: [...new Set(decision.items.map(i => i.batchKey))],
        estimate: { modelCalls: estimate.modelCalls, usd: estimate.usd, minutes: estimate.minutes, reusedFromEarlierChecks: reusable.length },
        ...(needsConfirmation ? { largeScopeNote: `This check covers ${decision.items.length} provisions (${batchCount} batches): about ` +
          `${estimate.modelCalls} model calls, ~$${estimate.usd.toFixed(2)}, ~${estimate.minutes} min. It waits for the user's go before running.` } : {}),
        ...(state.run.brief.confirmScope ? { confirmationRequired: "The user must confirm this scope. Stop now and summarise it." } : {}),
      };
    },
  });

  const assessBatches = createTool({
    id: "assess_batches",
    description: "Check the given batches of rules against the documents being checked. Results are recorded automatically and are final.",
    inputSchema: z.object({ batchKeys: z.array(z.string()).min(1).max(12) }),
    execute: async ({ batchKeys }) => {
      if (state.run.status === "awaiting_scope_confirmation") return { error: "The scope is waiting for the user's confirmation." };
      // Results already recorded in this session for the same rule, document and side are copied, not assessed again.
      const reusedNow = await applyReuse(state);
      if (reusedNow) state.onTrace?.(makeTraceStep(`comp-reuse-${state.run.id}`, `Reused ${state.reused} result${state.reused === 1 ? "" : "s"} from earlier checks`,
        "done", { stage: "compliance", detail: "Same rule, document and side: not assessed again" }));
      const pending = new Map(pendingBatches(state).map(b => [b.batchKey, b]));
      const unknown = batchKeys.filter(k => !pending.has(k));
      const todo = batchKeys.filter(k => pending.has(k));
      const results: Record<string, unknown> = {};
      const citationByRuleId = new Map<string, string>();
      for (const d of state.run.scope) for (const item of d.items) citationByRuleId.set(item.ruleId, item.citationLabel);
      // The first batch runs alone so the provider caches the shared opening of the prompt (the document); the rest
      // then run in parallel and read it at the cached price instead of all missing the cache together.
      const groups = todo.length > 1 ? [todo.slice(0, 1)] : [];
      for (let i = groups.length; i < todo.length; i += PARALLEL_BATCHES) groups.push(todo.slice(i, i + PARALLEL_BATCHES));
      for (const group of groups) {
        if (state.abortSignal?.aborted || complianceBudgetStatus(state)) break;
        await Promise.all(group.map(async key => {
          if (state.abortSignal?.aborted || complianceBudgetStatus(state)) return;
          const batch = pending.get(key)!;
          const citations = batch.ruleIds.map(id => citationByRuleId.get(id)).filter((c): c is string => !!c);
          const batchLabel = citations.length ? joinShort(citations, 3) : `${batch.ruleIds.length} rules`;
          const batchDocs = state.subjects.filter(d => batch.docIds.includes(d.id));
          const docDetail = batchDocs.length === 1 ? `Checking against ${batchDocs[0]!.name}` : `Checking across ${batchDocs.length} documents`;
          const stepId = `comp-batch-${state.run.id}-${key}`;
          state.onTrace?.(makeTraceStep(stepId, `Checking ${batchLabel}`, "running", { stage: "compliance", detail: docDetail }));
          try {
            const assessed = await assessRules(state, batch.ruleIds, { docIds: batch.docIds });
            results[key] = assessed;
            const counts: Record<string, number> = {};
            for (const r of assessed.recorded) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
            const detail = formatVerdictCounts(counts) || "Recorded findings";
            state.onTrace?.(makeTraceStep(stepId, `Checked ${batchLabel}`, "done", { stage: "compliance", detail }));
          } catch (error) {
            results[key] = { error: `Assessment failed: ${String(error).slice(0, 200)}. Try this batch again.` };
            state.lastError = String((error as Error)?.message ?? error).slice(0, 200);
            state.onTrace?.(makeTraceStep(stepId, `Could not finish checking ${batchLabel}`, "warn", {
              stage: "compliance", detail: "Will retry or mark remaining rules for review",
            }));
          }
        }));
      }
      const budgetNote = complianceBudgetStatus(state);
      return {
        results,
        ...(unknown.length ? { notPending: unknown } : {}),
        ...(reusedNow ? { reusedFromEarlierChecks: reusedNow } : {}),
        ...(budgetNote ? { stoppedBecause: budgetNote } : {}),
        stillPending: pendingBatches(state).length,
      };
    },
  });

  const reassessRule = createTool({
    id: "reassess_rule",
    description: "Re-check ONE rule for ONE document once, with a pointer to evidence the first check missed. The new result replaces the old.",
    inputSchema: z.object({ citation: z.string().describe("The rule's citation as shown in the results"),
      docId: z.string().optional().describe("The document to re-check; needed when several documents are being checked"),
      note: z.string() }),
    execute: async ({ citation, docId, note }) => {
      const current = state.ledger.filter(e => e.status !== "superseded" && e.citationLabel === citation && (!docId || subjectOf(e) === docId));
      if (!current.length) return { error: `No recorded result for "${citation}"${docId ? ` on ${docId}` : ""}.` };
      const docs = [...new Set(current.map(subjectOf))];
      if (docs.length > 1) return { error: `"${citation}" was checked for several documents (${docs.join(", ")}). Say which one with docId.` };
      const target = docs[0]!;
      const ruleId = current[0]!.ruleId;
      const key = `${target}|${ruleId}`;
      if (state.reassessed.has(key)) return { error: "This rule was already re-checked once for this document; its result stands." };
      state.reassessed.add(key);
      const stepId = `comp-recheck-${state.run.id}-${ruleId}`;
      state.onTrace?.(makeTraceStep(stepId, `Re-checking ${citation}`, "running", { stage: "compliance", detail: note.slice(0, 140) }));
      const rechecked = await assessRules(state, [ruleId], { note, supersede: current.map(e => e.id), docIds: [target] });
      const first = rechecked.recorded[0];
      state.onTrace?.(makeTraceStep(stepId, `Re-checked ${citation}`, "done", {
        stage: "compliance",
        detail: first ? `Updated verdict: ${humanVerdict(first.verdict)}` : "Updated recorded result",
      }));
      return rechecked;
    },
  });

  const progress = createTool({
    id: "progress",
    description: "What is in scope, what is still pending, and the verdicts so far.",
    inputSchema: z.object({}),
    execute: async () => {
      const current = state.ledger.filter(e => e.status !== "superseded");
      const counts: Record<string, number> = {};
      current.forEach(e => { counts[e.verdict] = (counts[e.verdict] ?? 0) + 1; });
      return { status: state.run.status, regimesScoped: state.run.scope.map(s => s.regimeId),
        pending: pendingBatches(state).map(b => `${b.batchKey} (${b.docIds.join(", ")})`), verdicts: counts };
    },
  });

  return { ...shared, set_scope: setScope, assess_batches: assessBatches, reassess_rule: reassessRule, progress };
}

/** Every card in scope, so one Locator pass over a long document serves all batches. */
async function scopedCards(state: ComplianceRunState) {
  const out = [];
  for (const decision of state.run.scope) {
    const ids = new Set(decision.items.map(i => i.ruleId));
    out.push(...(await cardsFor(state, decision.regimeId)).filter(c => ids.has(c.id)));
  }
  return out;
}

/** Long documents: locate every item in scope that has not been located yet (a no-op for short documents). */
async function ensureLocated(state: ComplianceRunState, docs: AnalysisDocument[]) {
  const items = locatorItems(await scopedCards(state));
  for (const doc of docs.filter(d => d.readingMode === "windowed")) {
    let evidence = state.evidence.get(doc.id);
    if (!evidence) { evidence = { items: new Map(), failedWindows: new Map() }; state.evidence.set(doc.id, evidence); }
    const needsLocate = items.some(i => !evidence!.items.has(i.id));
    if (!needsLocate || !doc.windows.length) continue;
    const stepId = `comp-locate-${state.run.id}-${doc.id}`;
    state.onTrace?.(makeTraceStep(stepId, `Scanning ${doc.name} for relevant clauses`, "running", {
      stage: "compliance",
      detail: `Long document · scanning ${doc.windows.length} excerpts`,
    }));
    const usage = await locate(state.assessor, doc, items, evidence);
    state.usage.calls += usage.calls; state.usage.inputTokens += usage.inputTokens; state.usage.outputTokens += usage.outputTokens;
    const failedCount = [...evidence.failedWindows.values()].filter(v => v.length > 0).length;
    state.onTrace?.(makeTraceStep(stepId, `Located relevant clauses in ${doc.name}`, failedCount > 0 ? "warn" : "done", {
      stage: "compliance",
      detail: failedCount > 0
        ? `Scanned ${doc.windows.length} excerpts · some sections could not be searched and will be flagged for review`
        : `Mapped relevant passages across ${doc.windows.length} excerpts`,
    }));
  }
}

/** What the user asked for, from the brief, for one document: delivered by code to every Assessor call. */
export function requestFor(state: ComplianceRunState, doc: AnalysisDocument, ruleIds: string[]): RequestContext {
  const { brief } = state.run;
  const focus = state.run.scope.flatMap(s => s.items).filter(i => i.focus && ruleIds.includes(i.ruleId)).map(i => i.citationLabel);
  const sections = briefEntry(state, doc)?.sectionRefs ?? [];
  const userWords = state.followUpWords && state.followUpWords.trim() !== brief.verbatim.trim()
    ? `${brief.verbatim}\nFollow-up: ${state.followUpWords}` : brief.verbatim;
  return { userWords, side: brief.facts.ourSide ?? null, role: brief.facts.ourRole ?? null,
    statements: brief.facts.statements, strictness: brief.standard.strictness,
    ...(focus.length ? { focus } : {}), ...(sections.length ? { sections } : {}) };
}

/** Assessor call(s) for some rules against the documents being checked, then the ledger write. Code only. */
async function assessRules(state: ComplianceRunState, ruleIds: string[], options: { note?: string; supersede?: string[]; docIds?: string[] } = {}) {
  const regimeId = state.run.scope.find(s => s.items.some(i => i.ruleId === ruleIds[0]))?.regimeId;
  if (!regimeId) throw new Error("Rule is not in scope");
  const allCards = (await cardsFor(state, regimeId)).filter(c => ruleIds.includes(c.id));
  const summary: { citation: string; document: string; verdict: string; why: string }[] = [];
  const notes: string[] = [];
  const references = referenceDocuments(state);
  const unavailable = unavailableLinks(state);
  const docs = state.subjects.filter(d => !options.docIds || options.docIds.includes(d.id));
  const { brief } = state.run;
  await ensureLocated(state, [...docs.filter(d => !briefEntry(state, d)?.sectionRefs.length), ...references]);
  for (const doc of docs) {
    // A rule already decided for this document is not assessed again, unless this is a re-check that replaces it.
    const cards = options.supersede ? allCards : allCards.filter(c => pendingFor(state, doc.id, [c.id]).length);
    if (!cards.length) continue;
    const request = requestFor(state, doc, cards.map(c => c.id));
    const supersedes = new Map<string, string>();
    for (const id of options.supersede ?? []) {
      const old = state.ledger.find(e => e.id === id && subjectOf(e) === doc.id);
      if (old) supersedes.set(old.ruleId, old.id);
    }
    // Results reopened for a re-check were already marked superseded; the new entries point back to them.
    for (const card of cards) {
      const old = state.replaced.get(`${doc.id}|${card.id}`);
      if (old && !supersedes.has(card.id)) supersedes.set(card.id, old);
    }
    const entries = [];
    if (request.sections) {
      const { pack, unknown } = sectionExcerpt(doc, request.sections);
      if (unknown.length) notes.push(`Not found in ${doc.name}: ${unknown.join(", ")}.`);
      if (!pack) {
        // Nothing the user named exists: recorded as needs_review with the reason, never checked against other text.
        for (const card of cards) entries.push(notCheckedEntry(state.run, [doc.id], card.id, card.regimeId, card.citation.label, card.source,
          `The sections the user asked to check (${request.sections.join(", ")}) were not found in ${doc.name}.`));
      } else request.sections = request.sections.filter(r => !unknown.includes(r));
    }
    if (!entries.length) {
      const effectiveNote = options.note ?? (cards.some(c => state.replaced.has(`${doc.id}|${c.id}`)) ? state.recheckNote ?? undefined : undefined);
      const { elements, usage, verified } = await assessWithReading({ call: state.assessor, cards, subject: doc, references, unavailable,
        evidence: state.evidence, request, verify: true, ...(effectiveNote ? { note: effectiveNote } : {}) });
      state.usage.calls += usage.calls; state.usage.inputTokens += usage.inputTokens; state.usage.outputTokens += usage.outputTokens;
      state.costUsd = (state.costUsd ?? 0) + estimateUsdCost(ANALYSIS_MODELS.assessor, usage);
      if (verified > 0) {
        const stats = state.verifierStats ??= { total: 0, agreed: 0, disagreed: 0 };
        stats.total += verified;
        for (const el of elements) {
          if (!el.verification) continue;
          if (el.verification.agree) stats.agreed++;
          else stats.disagreed++;
        }
        const detailParts = [
          `Double-checked ${stats.total} potential ${stats.total === 1 ? "gap" : "gaps"}`,
          stats.agreed > 0 ? `${stats.agreed} confirmed` : null,
          stats.disagreed > 0 ? `${stats.disagreed} flagged for review after disagreement` : null,
        ].filter((x): x is string => !!x);
        state.onTrace?.(makeTraceStep(
          `comp-verify-${state.run.id}`,
          "Independent second check",
          stats.disagreed > 0 ? "warn" : "done",
          { stage: "verifier", detail: detailParts.join(" · ") },
        ));
      }
      // A verdict that used a reference document lists it, so the report can show what was read and when it was fetched.
      const usedDocs = [...new Set(elements.flatMap(e => e.quotes.map(q => q.docId)))].filter(id => id !== doc.id);
      entries.push(...ledgerEntriesFor(state.run, [doc.id, ...usedDocs], cards, elements, {
        supersedes, hypothetical: !!doc.derivedFrom, note: effectiveNote ? `Re-checked with the note: ${effectiveNote}` : null,
        assumptions: [...(brief.facts.ourSide || brief.facts.ourRole ? [`Read from the side of ${[brief.facts.ourSide, brief.facts.ourRole].filter(Boolean).join(", ")} (user)`] : []),
          ...brief.facts.statements.map(s => `${s} (stated by the user)`), ...(doc.derivedFrom ? [`What-if: section ${doc.derivedFrom.sectionRef} replaced by the user's wording`] : [])],
        externalDependencies: [...references.filter(r => usedDocs.includes(r.id)).map(r => r.fetched ? `${r.fetched.url} (fetched ${r.fetched.fetchedAt}, sha256 ${r.fetched.sha256.slice(0, 16)})` : r.name),
          ...unavailable.map(u => `${u.url} (not available: ${u.reason})`)] }));
    }
    for (const old of supersedes.values()) {
      if (state.ledger.find(e => e.id === old)?.status === "superseded") continue;
      await state.store.supersede(state.run.sessionId, old);
      const entry = state.ledger.find(e => e.id === old);
      if (entry) entry.status = "superseded";
    }
    for (const entry of entries) {
      await state.store.appendLedger(entry);
      state.ledger.push(entry);
      summary.push({ citation: entry.citationLabel, document: doc.name, verdict: entry.verdict, why: entry.reasoning.slice(0, 220) });
    }
  }
  return { recorded: summary, ...(notes.length ? { notes } : {}) };
}

import type { EvaluationJudge, JudgeDecision, JudgeInput } from "./review-dataset.js";
import { hashRevision } from "../schemas/common.js";

type RecordValue = Record<string, any>;

export interface FocusedJudgeCall {
  caseId: string;
  field: string;
  kind: "expected" | "forbidden";
  inputCharacters: number;
  verdict: "pass" | "fail" | "needs_review";
  found?: boolean;
  reason: string;
  attempts: number;
  failureCategory?: "evidence_too_large" | "missing_evidence" | "invalid_judge_response" | "judge_request_error";
  reused?: boolean;
  inputHash?: string;
}

export interface FocusedGraphJudgeOptions {
  maxAttempts?: number;
  previousCalls?: FocusedJudgeCall[];
  onProgress?: (calls: readonly FocusedJudgeCall[]) => void | Promise<void>;
  /** Decide only what code can decide; everything else stays needs_review and no model is called. */
  freeOnly?: boolean;
}

const words = (value: unknown) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const mentionWords = (value: unknown) => words(value).replace(/^(?:the|a|an)\s+/u, "");
const mentionCompatible = (actual: unknown, expected: unknown) => {
  const found = mentionWords(actual), wanted = mentionWords(expected);
  return Boolean(wanted) && (found === wanted || found.endsWith(` ${wanted}`) || found.startsWith(`${wanted} `) || found.includes(wanted));
};
const tokens = (value: unknown) => new Set(words(value).split(" ").filter(token => token.length > 2));
const short = (value: unknown) => String(value).slice(0, 900);
const failureCategory = (error: unknown): NonNullable<FocusedJudgeCall["failureCategory"]> => {
  const message = error instanceof Error ? error.message : String(error);
  if (/evidence.*too large|exceeds.*limit/iu.test(message)) return "evidence_too_large";
  if (/evidence missing|source.*missing/iu.test(message)) return "missing_evidence";
  if (/omitted or renamed|invalid.*response|parse/iu.test(message)) return "invalid_judge_response";
  return "judge_request_error";
};
const identity = (value: unknown) => words(value).replace(/^the /u, "");
const matchesIdentity = (provision: RecordValue, label: string) =>
  identity(provision.canonicalCitation ?? provision.label) === identity(label) ||
  provision.kind === "schedule" && identity(label) === "schedule" &&
    identity(provision.canonicalCitation ?? provision.label).endsWith(" schedule");
const hasCompatibleKind = (expected: string, relation: RecordValue) =>
  [relation.referenceType, relation.relationType].some(actual => typeof actual === "string" &&
    referenceTypeCompatible(expected, actual));
const graphNodes = (graph: RecordValue) => Array.isArray(graph.provisions) ? graph.provisions as RecordValue[] : [];

export function referenceTypeCompatible(expected: string, actual: string): boolean {
  return expected === actual || expected === "explicit_reference" &&
    ["explicit_relative_reference", "explicit_procedural_reference"].includes(actual);
}

export function deterministicGraphCheck(input: JudgeInput, field: string, expected: any) {
  const graph = input.evidence[0]?.value as RecordValue | undefined;
  if (!graph) return null;
  const completeGraph = graph.selection?.completeGraph === true;
  const nodesAll = graphNodes(graph);
  if (completeGraph && ["act_section_count", "chapter_count"].includes(field) && typeof expected === "number") {
    const found = new Set(nodesAll.filter(p => field === "chapter_count" ? p.kind === "chapter" :
      ["section", "article", "rule"].includes(p.kind) && /^(Section|Article|Rule)\s+[\w.]+$/u.test(p.canonicalCitation ?? ""))
      .map(p => identity(p.canonicalCitation ?? p.label))).size;
    return { field, verdict: found === expected ? "pass" as const : "fail" as const,
      reason: `Complete graph contains ${found} distinct units; expected ${expected}.` };
  }
  // A node absent from the complete graph fails without asking a model.
  if (completeGraph && field.startsWith("node:") && !nodesAll.some(p => matchesIdentity(p, field.slice(5))))
    return { field, verdict: "fail" as const, reason: `No provision cited as ${field.slice(5)} exists in the complete graph.` };
  if (!expected || typeof expected !== "object") return null;
  if (completeGraph && Array.isArray(expected) && field === "lettered_points") {
    const missing = expected.filter(label => !nodesAll.some(p => matchesIdentity(p, label)));
    return { field, verdict: missing.length ? "fail" as const : "pass" as const,
      reason: missing.length ? `Missing canonical nodes: ${missing.join(", ")}` : "Every required point exists in the complete graph." };
  }
  if (field === "boundary" && expected.provision && expected.nextProvision) {
    const nodes = graphNodes(graph);
    const subsection = nodes.find(node => matchesIdentity(node, expected.provision));
    const next = nodes.find(node => matchesIdentity(node, expected.nextProvision));
    if (subsection && next && Array.isArray(subsection.sourceRanges)) {
      const pages = new Set(subsection.sourceRanges.map((range: RecordValue) => range.page));
      const correct = pages.has(expected.startsOnPage) && pages.has(expected.continuesOnPage) &&
        subsection.end <= next.start;
      return { field, verdict: correct ? "pass" as const : "fail" as const,
        reason: correct ? "The provision has the required pages and ends before the next provision." :
          "The provision does not have the required page span or boundary." };
    }
  }
  if (field === "illustrations_parent" && typeof expected.parent === "string") {
    const nodes = graphNodes(graph);
    const parent = nodes.find(node => matchesIdentity(node, expected.parent));
    const next = nodes.find(node => matchesIdentity(node, expected.before));
    if (parent && next) {
      const illustrations = nodes.filter(node => node.kind === expected.kind &&
        node.start >= parent.start && node.start < next.start);
      const byId = new Map(nodes.map(node => [node.id, node]));
      const attached = (node: RecordValue) => {
        let cursor = node.parentId;
        const seen = new Set<string>();
        while (cursor && !seen.has(cursor)) {
          if (cursor === parent.id) return true;
          seen.add(cursor);
          cursor = byId.get(cursor)?.parentId;
        }
        return false;
      };
      const correct = illustrations.length > 0 && illustrations.every(attached);
      return { field, verdict: correct ? "pass" as const : "fail" as const,
        reason: correct ? "Illustrations before the next subsection belong to the specified parent." :
          "Illustrations before the next subsection are missing or attached to another parent." };
    }
  }
  if (field.startsWith("section-start:") && typeof expected.first_line_exact_text === "string" &&
      typeof expected.physical_page === "number" && Array.isArray(graph.provisions)) {
    const normal = (text: string) => text.replace(/\s+/gu, " ")
      .replace(/\(\s*/gu, "(").replace(/\s*\)/gu, ")").replace(/[\u2010-\u2015]/gu, "-").trim();
    const found = graph.provisions.filter((p: any) => ["section", "article", "rule"].includes(p.kind) &&
      normal(`${p.sourceMarker && !String(p.text).trimStart().startsWith(p.sourceMarker) ? p.sourceMarker + " " : ""}${p.text ?? ""}`)
        .startsWith(normal(expected.first_line_exact_text)));
    if (!found.length) return null; // Absence in a selected view is not proof of absence in the source.
    const pages = found.flatMap((p: any) => {
      const spans = p.sourceRanges ?? p.sourceSpans ?? [];
      const start = typeof p.start === "number" ? p.start + String(p.text).search(/\S/u) : null;
      if (start !== null) return spans.filter((s: any) => s.start <= start && s.end > start)
        .map((s: any) => s.page ?? s.physicalPage);
      const uniquePages = [...new Set(spans.map((s: any) => s.page ?? s.physicalPage))];
      return uniquePages.length === 1 ? uniquePages : [];
    });
    if (pages.includes(expected.physical_page)) return { field, verdict: "pass" as const,
      reason: "Exact first-line wording and physical page are present in saved graph evidence." };
  }
  if (field.startsWith("edge:") && typeof expected.relation === "string" &&
      Object.keys(expected).every(key => ["from", "to", "relation", "source_words", "explanation"].includes(key))) {
    const source = graphNodes(graph).find(node => matchesIdentity(node, expected.from));
    const target = graphNodes(graph).find(node => matchesIdentity(node, expected.to));
    const sourceMatches = graphNodes(graph).filter(node => matchesIdentity(node, expected.from));
    const targetMatches = graphNodes(graph).filter(node => matchesIdentity(node, expected.to));
    if (sourceMatches.length > 1 || targetMatches.length > 1) return { field, verdict: "needs_review" as const,
      reason: "Ambiguous canonical identity: more than one node matches an endpoint." };
    const edge = graph.relationships?.find((r: any) => (source ? r.sourceId === source.id :
      identity(r.sourceLabel) === identity(expected.from)) &&
      (target ? r.targetIds?.includes(target.id) : r.targetLabels?.some((label: string) =>
        identity(label) === identity(expected.to))) && ["proposed", "resolved"].includes(r.status) &&
      (!expected.source_words || mentionCompatible(r.exactMention, expected.source_words)) &&
      hasCompatibleKind(expected.relation, r));
    if (edge) return { field, verdict: "pass" as const,
      reason: "Saved edge has matching source, target, mention and compatible reference subtype." };
    // A broad semantic kind plus role/condition requires source-backed interpretation.
    // Exact spelling of a fixture's semantic name is not a factual edge-existence check.
    const structuralKind = ["explicit_reference", "explicit_relative_reference", "range_reference", "defined_term"].includes(expected.relation);
    if (!structuralKind) return null;
    if (completeGraph && (!source || !target)) return { field, verdict: "fail" as const,
      reason: `Missing canonical ${!source ? "source" : "target"} node in the complete graph.` };
    if (source && target) return { field, verdict: "fail" as const,
      reason: "Source and target nodes exist, but no matching directed relationship is saved." };
  }
  if (field.startsWith("path:") && Array.isArray(expected.path) &&
      expected.path.length === expected.relation_sequence?.length + 1) {
    const nodes = expected.path.map((label: string) => graphNodes(graph).find(node => matchesIdentity(node, label)));
    if (nodes.every(Boolean)) {
      if (expected.relation_sequence.some((kind: string) => !["contains", "explicit_reference", "explicit_relative_reference", "range_reference", "defined_term"].includes(kind))) return null;
      const complete = expected.relation_sequence.every((kind: string, index: number) => {
        const from = nodes[index]!, to = nodes[index + 1]!;
        if (kind === "contains") return to.parentId === from.id;
        return graph.relationships?.some((relation: RecordValue) => relation.sourceId === from.id &&
          relation.targetIds?.includes(to.id) && ["proposed", "resolved"].includes(relation.status) &&
          hasCompatibleKind(kind, relation));
      });
      return { field, verdict: complete ? "pass" as const : "fail" as const,
        reason: complete ? "Every directed edge and parent link in the saved path exists." :
          "One or more directed edges or parent links in the saved path are absent." };
    }
    if (completeGraph && nodes.some((node: any) => !node)) return { field, verdict: "fail" as const,
      reason: "At least one canonical node in the required path is absent from the complete graph." };
  }
  return null;
}

function score(provision: RecordValue, value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (Array.isArray(value)) return Math.max(0, ...value.map(item => score(provision, item)));
  const expected = typeof value === "object" ? value as RecordValue : { text_hint: String(value) };
  const exact = expected.exact_source_text ?? expected.first_line_exact_text ?? expected.breach_exact_text ?? expected.text_hint ?? "";
  const expectedTokens = tokens(exact);
  const observedTokens = tokens(provision.text);
  const overlap = expectedTokens.size ? [...expectedTokens].filter(token => observedTokens.has(token)).length /
    expectedTokens.size : 0;
  const identity = expected.id ?? expected.from ?? expected.section ?? expected.path?.[0] ?? "";
  const id = words(identity);
  const label = words(provision.label);
  const headingMatch = id && (label.startsWith(id) || words(provision.text).startsWith(id)) ? 1 : 0;
  const section = /^(?:Section\s+)?(\d+(?:\.\d+)*)(?:\(([^)]+)\))?$/i.exec(String(identity));
  const lead = String(provision.text ?? "").trimStart();
  const numberedHeading = section ? section[2]
    ? new RegExp(`^(?:${section[1]}\\.\\s*)?\\(\\s*${section[2]}\\s*\\)`).test(lead) &&
      (section[2] !== "1" || lead.startsWith(`${section[1]}.`) || words(provision.parentLabel).includes(`section ${section[1]}`))
    : new RegExp(`^${section[1]}\\.`).test(lead) : false;
  return overlap * 4 + headingMatch * 10 + (numberedHeading ? 12 : 0);
}

function sourceForField(input: JudgeInput, value: unknown) {
  const selector = words(JSON.stringify(value));
  const ranked = [...input.source].sort((a, b) => {
    const scoreRef = (ref: string) => tokens(ref).size ? [...tokens(ref)].filter(token => selector.includes(token)).length : 0;
    return scoreRef(b.ref) - scoreRef(a.ref);
  });
  let budget = 16_000;
  return ranked.map(item => {
    const text = item.text.slice(0, Math.max(0, Math.min(12_000, budget)));
    budget -= text.length;
    return { ref: item.ref, text, sourceTruncated: text.length !== item.text.length };
  }).filter(item => item.text);
}

export function focusGraphJudgeInput(input: JudgeInput, field: string, expected: unknown,
  forbidden: string[] = []): JudgeInput {
  const artifact = input.evidence[0]?.value as RecordValue | undefined;
  if (!artifact || !Array.isArray(artifact.provisions) || !Array.isArray(artifact.relationships))
    throw new Error(`Graph evidence missing for ${input.caseId}`);
  const provisions: RecordValue[] = artifact.provisions;
  const isSectionStart = field.startsWith("section-start:");
  const structuralOverview = isSectionStart || field.startsWith("chapter:") ||
    ["act_section_count", "chapter_count", "schedule_presence"].includes(field);
  const ranked = [...provisions].map(provision => ({ provision, rank: score(provision, expected) }))
    .sort((a, b) => b.rank - a.rank);
  const requirement = expected && typeof expected === "object" ? expected as RecordValue : {};
  const named = field.startsWith("node:") ? [field.slice(5)] :
    field.startsWith("edge:") ? [requirement.from, requirement.to] :
      field.startsWith("path:") ? requirement.path ?? [] :
        field === "boundary" && requirement.provision ? [requirement.provision, requirement.nextProvision] :
          field === "illustrations_parent" ? [requirement.parent, requirement.before] :
            field.startsWith("inherited-condition:") ? requirement.children ?? field.slice("inherited-condition:".length).split(",") :
              field === "lettered_points" && Array.isArray(expected) ? expected : [];
  if (!named.length && !structuralOverview) {
    for (const key of Object.keys(input.expected)) if (/^node:(?:Section|Article|Rule)\s+\w+$/u.test(key)) named.push(key.slice(5));
  }
  // Source references identify the subject, but expected source wording is never credited as output.
  if (!named.length && !structuralOverview) {
    for (const source of input.source) {
      const match = /(?:section|article|rule)[:\s]+(\d+(?:\.\d+)*(?:\([^)]+\))*)/iu.exec(source.ref);
      if (match) named.push(match[0].replace(":", " "));
    }
  }
  const exact = provisions.filter(provision => named.some((label: string) => matchesIdentity(provision, label)));
  const ancestorNodes = exact.flatMap(node => {
    const ancestors: RecordValue[] = [], seen = new Set<string>();
    let cursor = node.parentId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor); const parent = provisions.find(p => p.id === cursor);
      if (!parent) break; ancestors.push(parent); cursor = parent.parentId;
    }
    return ancestors;
  });
  let detailed = [...new Map([...exact, ...ancestorNodes, ...ranked.filter(row => row.rank > 0)
    .slice(0, structuralOverview ? 1 : 3).map(row => row.provision)]
    .map(provision => [provision.id, provision])).values()].slice(0, 5);
  // Never substitute unrelated first records when selection fails.
  const nearIds = new Set(detailed.map(provision => provision.id));
  for (const provision of detailed) if (provision.parentId) nearIds.add(provision.parentId);
  for (const provision of provisions) if (provision.parentId && nearIds.has(provision.parentId))
    nearIds.add(provision.id);
  const relations: RecordValue[] = artifact.relationships;
  const relevantRelations = relations.filter(relation => nearIds.has(relation.sourceId) ||
    relation.targetIds?.some((id: string) => nearIds.has(id))).sort((a, b) => {
      const priority = (r: RecordValue) => Number(exact.some(p => p.id === r.sourceId)) * 2 +
        Number(r.targetIds?.some((id: string) => exact.some(p => p.id === id)));
      return priority(b) - priority(a);
    });
  const relationFacts = relevantRelations.slice(0, 40).map(relation => ({
    sourceId: relation.sourceId,
    sourceLabel: relation.sourceLabel?.slice(0, 120),
    targetIds: relation.targetIds,
    targetLabels: relation.targetLabels?.map((label: string) => label?.slice(0, 120)),
    relationType: relation.relationType ?? relation.kind ?? relation.type ?? "explicit_reference",
    referenceType: relation.referenceType,
    semanticRole: relation.semanticRole,
    semanticCondition: relation.semanticCondition,
    semanticStatus: relation.semanticStatus,
    semanticIssues: relation.semanticIssues,
    exactMention: relation.exactMention,
    status: relation.status,
    range: relation.range,
    external: relation.external,
  }));
  const includeTables = !structuralOverview &&
    /schedule|table|row|penalty/i.test(field + " " + JSON.stringify(expected) + " " + forbidden.join(" "));
  const evidence = {
    evaluationInstructions: "Check legal meaning using kind, role, condition and source evidence together. " +
      "Generic refers_to is not proof of an exemption. parentId represents containment. " +
      "Omitted text or relationships are not evidence of absence; use needs_review when the packet cannot establish a claim.",
    graphFacts: { completeGraphAvailable: artifact.selection?.completeGraph === true,
      totalProvisions: provisions.length, totalRelationships: relations.length,
      requestedNodes: named.map((label: string) => ({ label,
        matchingIds: provisions.filter(p => matchesIdentity(p, label)).map(p => p.id) })),
      omittedRelevantRelationships: Math.max(0, relevantRelations.length - relationFacts.length) },
    selection: artifact.selection,
    sourcePageInventory: artifact.sourcePageInventory ?? null,
    inventory: (structuralOverview ? provisions.filter(provision =>
      isSectionStart || field === "act_section_count" ?
        ["section", "article", "rule"].includes(provision.kind) &&
          /^\s*\d+\./u.test(String(provision.text ?? "")) :
        ["section", "article", "rule", "chapter", "schedule", "annex"].includes(provision.kind)) :
      (provisions.length <= 40 ? provisions : provisions.filter(provision => nearIds.has(provision.id))).slice(0, 40)).map(provision => ({ id: provision.id, kind: provision.kind,
      label: provision.label?.slice(0, 130), parentId: provision.parentId,
      parentLabel: provision.parentLabel?.slice(0, 130),
      textStart: provision.text?.slice(0, 80), boundaryStatus: provision.boundaryStatus,
      canonicalCitation: provision.canonicalCitation,
      sourceRanges: provision.sourceRanges?.slice(0, structuralOverview ? 2 : 8),
      status: provision.status })),
    detailedProvisions: (() => {
      let textBudget = 18_000;
      return detailed.map(provision => {
        const text = String(provision.text ?? "").slice(0, Math.min(textBudget,
          structuralOverview ? 2_000 : 8_000));
        textBudget -= text.length;
        return { ...provision, text, textTruncated: text.length < String(provision.text ?? "").length,
          label: provision.label?.slice(0, 160), sourceRanges: provision.sourceRanges?.slice(0, 4) };
      });
    })(),
    detailSelection: { policy: "named nodes and nearby lexical candidates",
      candidateCount: detailed.length, totalCount: provisions.length,
      fullTextOmittedForOtherNodes: true },
    relationships: structuralOverview ? [] : relationFacts,
    contextPaths: field.startsWith("path:") ? (artifact.contextPaths ?? [])
      .filter((path: RecordValue) => nearIds.has(path.targetId)).slice(0, 10)
      .map((path: RecordValue) => ({ target: path.target?.slice(0, 130), complete: path.complete,
        paths: path.paths?.slice(0, 5), unresolved: path.unresolved?.slice(0, 5),
        missing: path.missing?.slice(0, 12) })) : [],
    tables: includeTables ? (artifact.tables ?? []).map((table: RecordValue) => ({
      id: table.id, provisionId: table.provisionId, continuationStatus: table.continuationStatus,
      cells: field.startsWith("schedule-row:") ? (() => {
        const rowNum = Number(field.slice("schedule-row:".length));
        if (!table.cells?.length || !Number.isFinite(rowNum)) return table.cells;
        const matchingSerialRows = new Set(table.cells.filter((c: RecordValue) =>
          !c.isHeader && new RegExp(`^\\s*\\(?\\s*${rowNum}\\s*\\)?\\.?\\s*$`, "u").test(String(c.text ?? ""))
        ).map((c: RecordValue) => c.row));
        const headerRowIndices = new Set(table.cells.filter((c: RecordValue) => c.isHeader).map((c: RecordValue) => c.row));
        const allRowIndices = [...new Set(table.cells.map((c: RecordValue) => c.row))].sort((a: any, b: any) => a - b);
        const dataRowIndices = allRowIndices.filter((r: any) => !headerRowIndices.has(r));
        const offsetRow = dataRowIndices[rowNum - 1];
        return table.cells.filter((cell: RecordValue) =>
          cell.isHeader ||
          matchingSerialRows.has(cell.row) ||
          cell.row === offsetRow ||
          cell.row === rowNum
        );
      })() : table.cells,
    })) : [],
  };
  const focused: JudgeInput = { ...input, expected: field ? { [field]: expected } : {}, forbidden,
    source: sourceForField(input, expected ?? forbidden.join(" ")),
    evidence: [{ ref: input.evidence[0]!.ref, value: evidence }] };
  if (!structuralOverview && !detailed.length && !(forbidden.length && provisions.length <= 80))
    throw new Error(`Graph evidence missing for ${input.caseId}/${field}: no relevant provision selected`);
  if (JSON.stringify(focused).length > 140_000)
    throw new Error(`Focused graph evidence remains too large for ${input.caseId}/${field}`);
  return focused;
}

const unionBy = <T>(lists: T[][], key: (value: T) => string) =>
  [...new Map(lists.flat().map(value => [key(value), value])).values()];

/**
 * One packet for several checks: the union of what each check's focused selection chose, so every check
 * still sees its own evidence while shared provisions and source text are sent once.
 */
export function mergeFocusedInputs(input: JudgeInput, parts: JudgeInput[], expected: Record<string, unknown>,
  forbidden: string[]): JudgeInput {
  const values = parts.map(part => part.evidence[0]!.value as RecordValue);
  const first = values[0]!;
  const tables = new Map<string, RecordValue>();
  for (const table of values.flatMap(value => value.tables as RecordValue[])) {
    const seen = tables.get(String(table.id));
    tables.set(String(table.id), seen ? { ...seen, cells: unionBy([seen.cells ?? [], table.cells ?? []],
      (cell: RecordValue) => JSON.stringify([cell.row, cell.column, cell.text])) } : table);
  }
  const evidence = { ...first,
    graphFacts: { ...first.graphFacts,
      requestedNodes: unionBy(values.map(value => value.graphFacts.requestedNodes), (node: RecordValue) => node.label),
      omittedRelevantRelationships: Math.max(...values.map(value => value.graphFacts.omittedRelevantRelationships)) },
    inventory: unionBy(values.map(value => value.inventory), (p: RecordValue) => String(p.id)),
    // The same provision can arrive budget-truncated from one check and complete from another: keep the fullest copy.
    detailedProvisions: unionBy(values.map(value => [...value.detailedProvisions]
      .sort((a: RecordValue, b: RecordValue) => String(a.text ?? "").length - String(b.text ?? "").length)),
    (p: RecordValue) => String(p.id)),
    relationships: unionBy(values.map(value => value.relationships),
      (r: RecordValue) => JSON.stringify([r.sourceId, r.targetIds, r.exactMention])),
    contextPaths: unionBy(values.map(value => value.contextPaths), (path: RecordValue) => JSON.stringify(path)),
    tables: [...tables.values()],
  };
  return { ...input, expected, forbidden, source: unionBy(parts.map(part => part.source), item => item.ref),
    evidence: [{ ref: input.evidence[0]!.ref, value: evidence }] };
}

const JUDGE_BATCH_SIZE = 8;
const MAX_BATCH_CHARACTERS = 110_000;
type Check = { field: string; expected?: unknown; claim?: string };
type Verdict = { verdict: "pass" | "fail" | "needs_review"; reason: string; found?: boolean; attempts: number; size: number };
const checkKey = (value: string) =>
  value.replace(/^(node|edge|path|chapter|section-start|schedule-row|inherited-condition|forbidden):\s*/i, "").trim().toLowerCase();

/**
 * Checks that code can decide never reach a model. The rest are judged in batches that share one evidence
 * packet, each check keeping its own verdict. A failed batch is split so one bad check cannot sink the others.
 */
export class FocusedGraphJudge implements EvaluationJudge {
  readonly model: string;
  readonly calls: FocusedJudgeCall[];
  private completedCalls = 0;
  private readonly maxAttempts: number;
  private readonly onProgress?: FocusedGraphJudgeOptions["onProgress"];
  private readonly freeOnly: boolean;
  private inputHash = "";

  constructor(private readonly delegate: EvaluationJudge, options: FocusedGraphJudgeOptions = {}) {
    this.model = delegate.model;
    this.maxAttempts = Math.max(1, Math.min(3, options.maxAttempts ?? 1));
    this.calls = [...(options.previousCalls ?? [])];
    this.onProgress = options.onProgress;
    this.freeOnly = options.freeOnly ?? false;
  }

  private reusable(caseId: string, field: string) {
    return this.calls.find(call => call.caseId === caseId && call.field === field && call.inputHash === this.inputHash &&
      (call.verdict === "pass" || call.verdict === "fail"));
  }

  private async save(call: FocusedJudgeCall) {
    call.inputHash = this.inputHash;
    this.calls.push(call);
    await this.onProgress?.(this.calls);
  }

  private async callJudge(input: JudgeInput, field: string, focused: JudgeInput):
    Promise<{ decision: JudgeDecision; attempts: number }> {
    const number = ++this.completedCalls;
    const size = JSON.stringify(focused).length;
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const started = Date.now();
      process.stdout.write(`[judge ${input.caseId} #${number}] ${field} · ${size.toLocaleString()} chars · attempt ${attempt}/${this.maxAttempts} · sending...\n`);
      const timer = setInterval(() => {
        process.stdout.write(`[judge ${input.caseId} #${number}] attempt ${attempt}/${this.maxAttempts} · still waiting · ${Math.round((Date.now() - started) / 1000)}s\n`);
      }, 15_000);
      try {
        const decision = await this.delegate.judge(focused);
        process.stdout.write(`[judge ${input.caseId} #${number}] response received in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
        return { decision, attempts: attempt };
      } catch (error) {
        lastError = error;
        process.stdout.write(`[judge ${input.caseId} #${number}] attempt ${attempt}/${this.maxAttempts} failed after ${((Date.now() - started) / 1000).toFixed(1)}s: ${error instanceof Error ? error.message : String(error)}\n`);
      } finally { clearInterval(timer); }
    }
    throw lastError;
  }

  async judge(input: JudgeInput): Promise<JudgeDecision> {
    this.inputHash = hashRevision({ evaluator: "focused-graph-v7", model: this.model, input });
    this.completedCalls = 0;
    const results = new Map<string, Verdict>();
    const pending: Check[] = [];
    for (const [field, expected] of Object.entries(input.expected)) {
      const decided = deterministicGraphCheck(input, field, expected);
      if (!decided) { pending.push({ field, expected }); continue; }
      results.set(field, { ...decided, attempts: 0, size: 0 });
      await this.save({ caseId: input.caseId, field, kind: "expected", inputCharacters: 0,
        verdict: decided.verdict, reason: decided.reason, attempts: 0 });
    }
    pending.push(...input.forbidden.map(claim => ({ field: `forbidden:${claim}`, claim })));
    const toJudge = pending.filter(check => {
      const cached = this.reusable(input.caseId, check.field);
      if (cached) results.set(check.field, { verdict: cached.verdict, reason: cached.reason,
        found: cached.found ?? (check.claim ? cached.verdict === "fail" : undefined), attempts: 0, size: 0 });
      return !cached;
    });
    process.stdout.write(`Scoring ${input.caseId}: ${results.size} checks decided without a model, ` +
      (this.freeOnly ? `${toJudge.length} left for review (free-only).\n` :
        `${toJudge.length} judged in batches of up to ${JUDGE_BATCH_SIZE}.\n`));
    if (this.freeOnly) for (const check of toJudge)
      results.set(check.field, { verdict: "needs_review", reason: "not judged: free-only scoring", attempts: 0, size: 0 });
    for (let i = 0; !this.freeOnly && i < toJudge.length; i += JUDGE_BATCH_SIZE)
      for (const [field, verdict] of await this.judgeBatch(input, toJudge.slice(i, i + JUDGE_BATCH_SIZE))) {
        results.set(field, verdict);
        const check = toJudge.find(item => item.field === field)!;
        await this.save({ caseId: input.caseId, field, kind: check.claim ? "forbidden" : "expected",
          inputCharacters: verdict.size, verdict: verdict.verdict, reason: verdict.reason,
          ...(check.claim ? { found: verdict.found ?? false } : {}), attempts: verdict.attempts,
          ...(verdict.verdict === "needs_review" && !verdict.attempts ? { failureCategory: failureCategory(verdict.reason) } : {}) });
      }
    return {
      fields: Object.keys(input.expected).map(field => ({ field, verdict: results.get(field)!.verdict, reason: results.get(field)!.reason })),
      forbidden: input.forbidden.map(claim => {
        const verdict = results.get(`forbidden:${claim}`)!;
        return { claim, found: verdict.found ?? false, verdict: verdict.verdict, reason: verdict.reason };
      }),
    };
  }

  private async judgeBatch(input: JudgeInput, checks: Check[]): Promise<Map<string, Verdict>> {
    const results = new Map<string, Verdict>();
    const parts: Array<{ check: Check; focused: JudgeInput }> = [];
    for (const check of checks) {
      try {
        parts.push({ check, focused: check.claim
          ? focusGraphJudgeInput(input, "", { text_hint: check.claim }, [check.claim])
          : focusGraphJudgeInput(input, check.field, check.expected) });
      } catch (error) {
        results.set(check.field, { verdict: "needs_review", attempts: 0, size: 0,
          reason: short(`${failureCategory(error)}: ${error instanceof Error ? error.message : String(error)}`) });
      }
    }
    if (!parts.length) return results;
    const merged = mergeFocusedInputs(input,
      parts.map(part => part.focused),
      Object.fromEntries(parts.filter(part => !part.check.claim).map(part => [part.check.field, part.check.expected])),
      parts.flatMap(part => part.check.claim ? [part.check.claim] : []));
    const size = JSON.stringify(merged).length;
    const split = async () => {
      const half = Math.ceil(parts.length / 2);
      for (const group of [parts.slice(0, half), parts.slice(half)])
        for (const [field, verdict] of await this.judgeBatch(input, group.map(part => part.check))) results.set(field, verdict);
      return results;
    };
    if (size > MAX_BATCH_CHARACTERS && parts.length > 1) return split();
    try {
      const { decision, attempts } = await this.callJudge(input, `${parts.length} check(s)`, merged);
      const omitted: Check[] = [];
      for (const { check } of parts) {
        const single = parts.length === 1;
        const answer = check.claim
          ? decision.forbidden.find(item => checkKey(item.claim) === checkKey(check.claim!)) ??
            (single && decision.forbidden.length === 1 ? decision.forbidden[0] : undefined)
          : decision.fields.find(item => checkKey(item.field) === checkKey(check.field)) ??
            (single && decision.fields.length === 1 ? decision.fields[0] : undefined);
        if (!answer) { omitted.push(check); continue; }
        const found = "found" in answer ? Boolean(answer.found) : undefined;
        results.set(check.field, { verdict: found ? "fail" : answer.verdict ?? "needs_review", reason: answer.reason, found, attempts, size });
      }
      // A judge that skips or renames checks in a batch gets those checks again on their own.
      if (omitted.length && parts.length > 1) {
        // Re-asked in halves of the original batch at most, so retries always shrink and terminate.
        const half = Math.ceil(parts.length / 2);
        for (const group of [omitted.slice(0, half), omitted.slice(half)]) if (group.length)
          for (const [field, verdict] of await this.judgeBatch(input, group)) results.set(field, verdict);
      } else for (const check of omitted) results.set(check.field, { verdict: "needs_review", attempts, size,
        reason: `invalid_judge_response: Judge omitted or renamed "${check.field}"` });
      return results;
    } catch (error) {
      if (parts.length > 1) return split();
      results.set(parts[0]!.check.field, { verdict: "needs_review", attempts: this.maxAttempts, size,
        reason: short(`${failureCategory(error)}: ${error instanceof Error ? error.message : String(error)}`) });
      return results;
    }
  }
}

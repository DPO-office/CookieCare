import type { AnalysisDocument, Section } from "../schemas/document.js";
import { checkQuote } from "./quote.js";
import type { LedgerEntry, LinkedDocument } from "../schemas/ledger.js";
import type { ConversationMessage } from "../storage.js";
import type { FactFinding, FactLaw, FactQuote, MarkerFacts } from "./markers.js";
import { emptyFacts, isReviewStandard, POSITION_LABEL, STANDARD_SOURCE_LABEL, VERDICT_LABEL, verdictLabel } from "./markers.js";
import { sectionLabel } from "./render.js";
import { estimateTokens } from "./tokens.js";

/**
 * Everything the writer may present, as data: the request, the analyst's notes, and the facts with marker ids. It is
 * deliberately not a formatted report, so the writer decides the shape of every answer itself.
 */
export interface PacketInput {
  userMessage: string;
  history: ConversationMessage[];
  /** Facts the app set (e.g. the format the user picked in the interface, a document marked as playbook). */
  appNotes: string[];
  documents: AnalysisDocument[];
  /** The lead agent's final message: what is true and what matters, not a layout. */
  analystNotes: string;
  /** Quotes the lead agent verified this turn (verify_quote results). */
  verifiedQuotes: { docId: string; text: string; page: number | null; section: string | null; start?: number; end?: number }[];
  /** Recorded results this answer is about. */
  ledger: LedgerEntry[];
  /** Law and playbook text the lead agent read this turn (lookup_provision). */
  lawTexts: { citation: string; text: string }[];
  links: LinkedDocument[];
  /** What the user asked for that was not done (open or blocked parts, rule sets or rules a check did not reach). */
  notDone?: string[];
  /** What the answer rests on, built by code (utils/coverage.ts): what was read, searched and checked. */
  coverage?: string;
  /** Soft token budget for the rendered packet (default 28,000); condenses passing items when large runs exceed it. */
  maxPacketTokens?: number;
}

export interface FactsPacket { text: string; facts: MarkerFacts }

const SOURCE: Record<LedgerEntry["ruleSource"], string> = { law: "law (knowledge base)", playbook: "company playbook",
  custom: "requirement from the request", unverified_law: "UNVERIFIED: law not in the knowledge base (general knowledge)", issue: "issue found outside the standard (quoted from the document, one reading)" };
const ORDER = ["not_met", "partial", "needs_review", "met", "not_applicable"];
const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ").replace(/[ \t]{2,}/g, " ").trim();
/** Block ids ("(b23)", "[b12, b14]") are how the checker cites text internally; the reader needs clauses and pages. */
const withoutBlockIds = (s: string) => s.replace(/\s*[([](?:[\w-]+:)?b\d+(?:\s*[,–-]\s*(?:[\w-]+:)?b\d+)*[)\]]/g, "");

/**
 * Where a quote is, as a reader cites it: the clause number when the document numbers its clauses ("2.4", "Annex 2"),
 * otherwise the start of the heading. A heading that is really the clause's first sentence is not repeated.
 */
function shortPlace(section: Section): string {
  if (section.ref) return section.ref.trim();
  const label = sectionLabel(section);
  return label.length <= 48 ? label : `${label.slice(0, 45).replace(/\s+\S*$/, "")}…`;
}

const DEFAULT_MAX_PACKET_TOKENS = 28_000;
const WANTS_ALL_CLAUSES = /\b(all clauses|every clause|every rule|clause[- ]by[- ]clause|full table|including (?:met|present)|passing)\b/i;

export function buildFactsPacket(input: PacketInput): FactsPacket {
  const maxTokens = input.maxPacketTokens ?? DEFAULT_MAX_PACKET_TOKENS;
  const full = renderFactsPacket(input, false);
  if (estimateTokens(full.text) <= maxTokens || input.ledger.length <= 25 || WANTS_ALL_CLAUSES.test(input.userMessage))
    return full;
  return renderFactsPacket(input, true);
}

function renderFactsPacket(input: PacketInput, condensePassing: boolean): FactsPacket {
  const facts = emptyFacts();
  const docs = new Map(input.documents.map(d => [d.id, d]));
  const several = new Set([...input.verifiedQuotes.map(q => q.docId), ...input.ledger.flatMap(e => e.documentIds)]).size > 1;
  const nameOf = (id: string) => docs.get(id)?.name ?? "a document";

  const quoteIds = new Map<string, string>();
  const addQuote = (docId: string, text: string, where: string, start?: number, end?: number): string => {
    const key = `${docId}\u0000${start ?? where}\u0000${squash(text)}`;
    const known = quoteIds.get(key);
    if (known) return known;
    const id = `Q${facts.quotes.size + 1}`;
    const place = [several ? nameOf(docId) : null, where].filter(Boolean).join(", ") || nameOf(docId);
    // Line breaks from the page layout are not part of the wording; they would also break a table cell.
    const q: FactQuote = { id, docName: nameOf(docId), where: place, text: oneLine(text) };
    const doc = docs.get(docId);
    if (doc && start !== undefined && end !== undefined && start >= 0 && end > start && end <= doc.text.length) {
      const block = doc.blocks.find(b => b.start <= start && start < b.end);
      q.citation = { id, docId, docName: doc.name, page: block?.page ?? null, start, end,
        text: doc.text.slice(start, end), where: place };
    }
    facts.quotes.set(id, q);
    quoteIds.set(key, id);
    return id;
  };
  const whereOf = (doc: AnalysisDocument | undefined, start: number): string => {
    const block = doc?.blocks.find(b => b.start <= start && start < b.end);
    const section = block ? doc!.sections.find(s => s.id === block.sectionId) : undefined;
    return [section ? shortPlace(section) : null, block?.page ? `p. ${block.page}` : null].filter(Boolean).join(", ");
  };

  for (const q of input.verifiedQuotes) {
    const doc = docs.get(q.docId);
    const found = doc && q.start === undefined ? checkQuote(doc, { blockId: "", text: q.text }) : null;
    const located = found && found.status !== "missing" ? found.quote : null;
    const start = q.start ?? located?.start;
    addQuote(q.docId, q.text, start !== undefined ? whereOf(doc, start)
      : [q.section, q.page ? `p. ${q.page}` : null].filter(Boolean).join(", "), start, q.end ?? located?.end);
  }

  const findingLines: string[] = [];
  const entries = [...input.ledger].sort((a, b) => ORDER.indexOf(a.verdict) - ORDER.indexOf(b.verdict));
  for (const e of entries) {
    const id = `F${facts.findings.size + 1}`;
    const standard = isReviewStandard(e.regimeId);
    const f: FactFinding = { id, citation: e.citationLabel, verdict: e.verdict, source: e.ruleSource, disputed: e.status === "disputed",
      position: e.position, standard };
    facts.findings.set(id, f);
    if (condensePassing && (e.verdict === "met" || e.verdict === "not_applicable") && e.status !== "disputed") {
      findingLines.push(`${id}: ${e.citationLabel} | result: ${verdictLabel(f)} | document: ${nameOf(e.documentIds[0]!)} (condensed)`);
      continue;
    }
    const doc = docs.get(e.documentIds[0]!);
    const lines = [`${id}: ${e.citationLabel} | result: ${verdictLabel(f)} | source: ${standard ? STANDARD_SOURCE_LABEL : SOURCE[e.ruleSource]} | document: ${nameOf(e.documentIds[0]!)}` +
      `${e.hypothetical ? " (WHAT-IF version, not the signed text)" : ""}${e.position ? ` | standard position matched: ${POSITION_LABEL[e.position] ?? e.position.replace("_", " ")}` : ""}`];
    if (e.perspective) lines.push(`  read from the side of: ${e.perspective}`);
    lines.push(`  why: ${withoutBlockIds(e.reasoning)}`);
    for (const el of e.elements) {
      const ids = el.quotes.map(q => addQuote(q.docId, q.text, whereOf(docs.get(q.docId) ?? doc, q.start), q.start, q.end));
      lines.push(`  - ${el.description}: ${VERDICT_LABEL[el.status].toLowerCase()}${ids.length ? ` [${ids.join(", ")}]` : ""}${el.note ? ` (${el.note})` : ""}`);
    }
    if (e.suggestedFix) lines.push(`  suggested fix: ${withoutBlockIds(e.suggestedFix)}`);
    if (e.conflicts.length) lines.push(`  conflicts with what the user said: ${e.conflicts.join(" ")}`);
    if (e.assumptions.length) lines.push(`  assumptions: ${e.assumptions.join("; ")}`);
    if (e.externalDependencies.length) lines.push(`  depends on linked material: ${e.externalDependencies.join("; ")}`);
    if (e.verification.note) lines.push(`  note: ${e.verification.note}`);
    findingLines.push(lines.join("\n"));
  }

  const lawKeys = new Set<string>();
  for (const l of input.lawTexts) {
    const key = squash(l.text);
    if (!key || lawKeys.has(key)) continue;
    lawKeys.add(key);
    const id = `L${facts.laws.size + 1}`;
    const law: FactLaw = { id, citation: l.citation, text: oneLine(l.text) };
    facts.laws.set(id, law);
  }

  const limits = [
    ...input.documents.flatMap(d => d.warnings.map(w => `${d.name}: ${w}`)),
    ...input.links.filter(l => l.status === "failed").map(l => `A linked page could not be read (${l.url})${l.reason ? `: ${l.reason}` : ""}`),
  ];
  const docLines = input.documents.filter(d => !d.derivedFrom).map(d => `- ${d.name}${d.profile ? ` (${d.profile.documentType})` : ""}` +
    (d.sourceUrl ? ` — link (use for clickable references to it and its sections): ${d.sourceUrl}` : ""));
  if (input.documents.some(d => d.derivedFrom)) docLines.push("- (what-if copies of a document also exist in this conversation)");
  const earlier = input.history.slice(-4).map(m => `${m.role === "user" ? "User" : "Assistant"}: ${m.text.slice(0, 600)}`);

  const parts = [
    "## The request",
    `The user's message, exactly as written:\n"""\n${input.userMessage}\n"""`,
    ...(input.appNotes.length ? [`Notes from the app (settings the user chose, parts of a document the user named):\n${input.appNotes.map(n => `- ${n}`).join("\n")}`] : []),
    ...(earlier.length ? [`Earlier in the conversation (for context only):\n${earlier.join("\n")}`] : []),
    "## Documents",
    docLines.join("\n") || "(none)",
    "## Analyst notes (what is true and what matters; content only, not a layout to copy)",
    withoutBlockIds(input.analystNotes).trim() || "(none)",
  ];
  if (facts.quotes.size) parts.push("## Quotes (place with {{Qn}}, {{Qn|text}} or {{Qn|where}})",
    [...facts.quotes.values()].map(q => `${q.id} (${q.where}): “${q.text}”`).join("\n"));
  if (findingLines.length) parts.push("## Recorded results (place with {{Fn}}, {{Fn|verdict}}, {{Fn|cite}} or {{Fn|source}}; most serious first)",
    findingLines.join("\n"));
  const lawCap = condensePassing ? 1_500 : 3_000;
  if (facts.laws.size) parts.push("## Law and playbook text read (place with {{Ln}}, {{Ln|text}} or {{Ln|cite}})",
    [...facts.laws.values()].map(l => `${l.id} (${l.citation}): “${l.text.slice(0, lawCap)}”`).join("\n"));
  if (limits.length) parts.push("## Limits the reader must know", limits.map(l => `- ${l}`).join("\n"));
  if (input.notDone?.length) parts.push("## Not done (the reader must be told, with the reason)", input.notDone.map(l => `- ${l}`).join("\n"));
  if (input.coverage?.trim()) parts.push("## What this answer rests on (recorded by the system; never claim more was read or checked " +
    "than this, and say plainly what was not, when it matters to the reader)", input.coverage.trim());
  return { text: parts.join("\n\n"), facts };
}

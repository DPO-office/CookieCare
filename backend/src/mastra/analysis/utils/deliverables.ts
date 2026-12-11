import type { AnalysisDocument } from "../schemas/document.js";
import type { LedgerEntry, LinkedDocument } from "../schemas/ledger.js";
import type { PresentationSkill } from "../skills/presentation/index.js";
import type { OutcomeLabels } from "../skills/user/rulebook.js";
import type { SkillVersion } from "../skills/user/types.js";
import type { Redline } from "./redline.js";
import type { ExtractedItem } from "../specialists/skill/run-skill.js";

/**
 * Deliverables a skill asks for that code can build exactly from what was recorded: the audit trail (every result,
 * most serious first, with its quotes and the changes resting on it) and the list of sources used. Nothing here is
 * written by a model, so neither can contain a result or a source that does not exist.
 */
export interface AuditTrailEntry {
  rank: number;
  severity: "critical" | "high" | "medium" | "low" | "info";
  escalationRequired: boolean;
  requirement: string;
  source: string;
  verdict: LedgerEntry["verdict"];
  position: LedgerEntry["position"];
  /** The position in the skill's own words, when the rule came from a playbook or the skill's rulebook. */
  outcome: string | null;
  status: LedgerEntry["status"];
  reasoning: string;
  quotes: { document: string; text: string }[];
  changes: AuditTrailChange[];
  secondCheck: "agree" | "disagree" | "skipped";
}

/** One proposed change as the audit trail lists it. label and internalNote only when the skill gave them. */
export interface AuditTrailChange { id: string; clause: string; delete: string; insert: string; reason: string; label?: string; internalNote?: string }

export interface AuditTrail {
  generatedAt: string;
  skill: { name: string; version: number } | null;
  summary: { totalFindings: number; totalChanges: number; escalations: number; bySeverity: Record<AuditTrailEntry["severity"], number> };
  entries: AuditTrailEntry[];
  /** Proposed changes not tied to a recorded ledger entry (e.g. drafting-only edits), kept so counts always reconcile. */
  unlinkedChanges: AuditTrailChange[];
  /** Items the skill run extracted (obligations, terms, matrix cells, escalations), quotes checked by code. */
  extractions?: ExtractedItem[];
}

const SEVERITY = (e: LedgerEntry): AuditTrailEntry["severity"] =>
  e.position === "unacceptable" || e.verdict === "not_met" ? "critical"
  : e.status === "disputed" || e.verdict === "needs_review" ? "high"
  : e.verdict === "partial" || e.position === "fallback" ? "medium"
  : e.verdict === "not_applicable" ? "info" : "low";
const ORDER = ["critical", "high", "medium", "low", "info"] as const;

const changeOf = (r: Redline): AuditTrailChange => ({ id: r.id, clause: r.clauseRef, delete: r.deleteText, insert: r.insertText, reason: r.reason,
  ...(r.label ? { label: r.label } : {}), ...(r.internalNote ? { internalNote: r.internalNote } : {}) });

export function buildAuditTrail(ledger: LedgerEntry[], redlines: Redline[], documents: AnalysisDocument[],
  options: { skill?: { name: string; version: number }; outcomes?: OutcomeLabels | null; extractions?: ExtractedItem[] } = {}): AuditTrail {
  const name = (docId: string) => documents.find(d => d.id === docId)?.name ?? docId;
  const live = ledger.filter(e => e.status !== "superseded");
  const proposed = redlines.filter(r => r.status === "proposed");
  const linkedIds = new Set<string>();
  const entries = live.map(e => {
    const severity = SEVERITY(e);
    const changes = proposed.filter(r => r.ledgerEntryIds.includes(e.id)).map(r => {
      linkedIds.add(r.id);
      return changeOf(r);
    });
    return {
      severity,
      escalationRequired: severity === "critical" || severity === "high",
      requirement: e.citationLabel,
      source: e.ruleSource === "law" ? "law" : e.ruleSource === "playbook" ? "playbook or skill rules" : e.ruleSource === "unverified_law" ? "law (unverified)" : "requirement from the request",
      verdict: e.verdict, position: e.position, outcome: e.position && options.outcomes ? options.outcomes[e.position] : null, status: e.status,
      reasoning: e.reasoning,
      quotes: e.elements.flatMap(el => el.quotes.map(q => ({ document: name(q.docId), text: q.text }))).slice(0, 6),
      changes,
      secondCheck: e.verification.independent,
    };
  }).sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  const ranked = entries.map((e, i) => ({ rank: i + 1, ...e }));
  const unlinkedChanges = proposed
    .filter(r => !linkedIds.has(r.id))
    .map(changeOf);
  const bySeverity: Record<AuditTrailEntry["severity"], number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const e of ranked) bySeverity[e.severity]++;
  return {
    generatedAt: new Date().toISOString(),
    skill: options.skill ?? null,
    summary: {
      totalFindings: ranked.length,
      totalChanges: proposed.length,
      escalations: ranked.filter(e => e.escalationRequired).length,
      bySeverity,
    },
    entries: ranked,
    unlinkedChanges,
    ...(options.extractions?.length ? { extractions: options.extractions } : {}),
  };
}

/** The sources actually used, as a short list for the end of the answer (no internal file names or ids). */
export function sourcesSection(input: { checked: AnalysisDocument[]; rulebooks: AnalysisDocument[]; ledger: LedgerEntry[]; links: LinkedDocument[] }): string {
  const lines: string[] = [];
  // A document the user can open (e.g. its Google Drive link) is listed as a clickable link.
  const named = (d: AnalysisDocument) => d.sourceUrl ? `[${d.name.replace(/[[\]]/g, "")}](${d.sourceUrl})` : d.name;
  for (const d of input.checked) lines.push(`- ${named(d)} (the document reviewed)`);
  for (const d of input.rulebooks) lines.push(`- ${named(d)}`);
  const laws = new Map<string, Set<string>>();
  for (const e of input.ledger.filter(x => x.status !== "superseded" && (x.ruleSource === "law" || x.ruleSource === "unverified_law")))
    laws.set(e.regimeId, (laws.get(e.regimeId) ?? new Set()).add(e.citationLabel));
  for (const [, cites] of laws) lines.push(`- ${[...cites].slice(0, 12).join("; ")}${cites.size > 12 ? ` and ${cites.size - 12} more` : ""}`);
  for (const l of input.links.filter(x => x.status === "fetched")) lines.push(`- [${l.url}](${l.url}) (linked from the document, read on ${l.fetchedAt.slice(0, 10)})`);
  return lines.length ? `**Sources used**\n${lines.join("\n")}` : "";
}

/**
 * The picked skill for the writer: its instructions as the user's chosen format (only what they say about the
 * deliverables, their format and tone; the work itself is done), and each reference file as something it can load.
 */
export function skillForWriter(skill: SkillVersion): PresentationSkill[] {
  const id = `picked-skill-${skill.name}`;
  const refs = skill.files.filter(f => f.role === "reference").map(f => ({
    id: `${skill.name}/${f.path.replace(/^references\//, "")}`,
    custom: true,
    whenToUse: `Reference file of the picked skill "${skill.name}"; load it if it describes deliverables, checklists, or reporting schemas.`,
    body: f.content,
  }));
  const refNote = refs.length
    ? `\nReference files available via load_skill: ${refs.map(r => r.id).join(", ")}. Load any file that defines reporting format, required checklists, or output schemas before writing.`
    : "";
  return [
    { id, custom: true, whenToUse: "The skill the user picked for this request.",
      body: `The user picked the skill "${skill.name}". Its analysis and redline work is already done. From its instructions below, follow what they say ` +
        "about the deliverables (required sections, checklists, schema fields, order, format, and tone). Reconcile every reported change count and summary " +
        "strictly with the exact proposed changes listed in the packet (never contradict the actual deleted/inserted wording). Ignore working steps and " +
        "any script/drive export instructions: the marked-up Word/HTML document and audit trail download are delivered separately by the system." +
        refNote + "\n\n" +
        skill.instructions },
    ...refs,
  ];
}

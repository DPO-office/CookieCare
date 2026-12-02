import type { AnalysisDocument } from "../schemas/document.js";
import type { LedgerEntry, LinkedDocument } from "../schemas/ledger.js";
import type { PresentationSkill } from "../skills/presentation/index.js";
import type { OutcomeLabels } from "../skills/user/rulebook.js";
import type { SkillVersion } from "../skills/user/types.js";
import type { Redline } from "./redline.js";

/**
 * Deliverables a skill asks for that code can build exactly from what was recorded: the audit trail (every result,
 * most serious first, with its quotes and the changes resting on it) and the list of sources used. Nothing here is
 * written by a model, so neither can contain a result or a source that does not exist.
 */
export interface AuditTrailEntry {
  rank: number;
  severity: "critical" | "high" | "medium" | "low" | "info";
  requirement: string;
  source: string;
  verdict: LedgerEntry["verdict"];
  position: LedgerEntry["position"];
  /** The position in the skill's own words, when the rule came from a playbook or the skill's rulebook. */
  outcome: string | null;
  status: LedgerEntry["status"];
  reasoning: string;
  quotes: { document: string; text: string }[];
  changes: { id: string; clause: string; delete: string; insert: string; reason: string }[];
  secondCheck: "agree" | "disagree" | "skipped";
}

export interface AuditTrail { generatedAt: string; skill: { name: string; version: number } | null; entries: AuditTrailEntry[] }

const SEVERITY = (e: LedgerEntry): AuditTrailEntry["severity"] =>
  e.position === "unacceptable" || e.verdict === "not_met" ? "critical"
  : e.status === "disputed" || e.verdict === "needs_review" ? "high"
  : e.verdict === "partial" || e.position === "fallback" ? "medium"
  : e.verdict === "not_applicable" ? "info" : "low";
const ORDER = ["critical", "high", "medium", "low", "info"] as const;

export function buildAuditTrail(ledger: LedgerEntry[], redlines: Redline[], documents: AnalysisDocument[],
  options: { skill?: { name: string; version: number }; outcomes?: OutcomeLabels | null } = {}): AuditTrail {
  const name = (docId: string) => documents.find(d => d.id === docId)?.name ?? docId;
  const live = ledger.filter(e => e.status !== "superseded");
  const entries = live.map(e => ({
    severity: SEVERITY(e), requirement: e.citationLabel,
    source: e.ruleSource === "law" ? "law" : e.ruleSource === "playbook" ? "playbook or skill rules" : e.ruleSource === "unverified_law" ? "law (unverified)" : "requirement from the request",
    verdict: e.verdict, position: e.position, outcome: e.position && options.outcomes ? options.outcomes[e.position] : null, status: e.status,
    reasoning: e.reasoning,
    quotes: e.elements.flatMap(el => el.quotes.map(q => ({ document: name(q.docId), text: q.text }))).slice(0, 6),
    changes: redlines.filter(r => r.status === "proposed" && r.ledgerEntryIds.includes(e.id))
      .map(r => ({ id: r.id, clause: r.clauseRef, delete: r.deleteText, insert: r.insertText, reason: r.reason })),
    secondCheck: e.verification.independent,
  })).sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  return { generatedAt: new Date().toISOString(), skill: options.skill ?? null, entries: entries.map((e, i) => ({ rank: i + 1, ...e })) };
}

/** The sources actually used, as a short list for the end of the answer (no internal file names or ids). */
export function sourcesSection(input: { checked: AnalysisDocument[]; rulebooks: AnalysisDocument[]; ledger: LedgerEntry[]; links: LinkedDocument[] }): string {
  const lines: string[] = [];
  for (const d of input.checked) lines.push(`- ${d.name} (the document reviewed)`);
  for (const d of input.rulebooks) lines.push(`- ${d.name}`);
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
  return [
    { id, custom: true, whenToUse: "The skill the user picked for this request.",
      body: `The user picked the skill "${skill.name}". Its work is already done. From its instructions below, follow only what they say ` +
        "about the deliverables (which parts, their order, format and tone). Ignore its working steps and any step about scripts, " +
        "files, drives or exports: the marked-up document, the audit trail and downloads are delivered separately by the system.\n\n" +
        skill.instructions },
    ...skill.files.filter(f => f.role === "reference").map(f => ({ id: `${skill.name}/${f.path.replace(/^references\//, "")}`,
      whenToUse: `A file of the skill the user picked; load it if it describes the deliverables or the report format.`, body: f.content })),
  ];
}

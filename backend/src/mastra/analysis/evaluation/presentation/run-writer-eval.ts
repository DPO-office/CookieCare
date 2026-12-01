/**
 * G4 (paid; needs approval): the writer alone on the presentation cases. No lead agent or checks are re-run: each
 * case is one writer turn on a facts packet built from saved runs, so the cost is the writer's only.
 *   npx tsx src/mastra/analysis/evaluation/presentation/run-writer-eval.ts --doc "<Bitrix DPA pdf>" [--budget 0.5]
 *     [--only full-auto,memo] [--model glm-5.3] [--dry]
 * --dry builds every packet and prints its size without calling a model (free); --show <case id> also prints that packet.
 * Writes evaluation-runs/presentation/<timestamp>/review.md (for the user to judge) and outputs.json.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { ANALYSIS_MODELS, doAgentModel } from "../../agents/model/index.js";
import { runWriter } from "../../lead/run-writer.js";
import type { AnalysisDocument } from "../../schemas/document.js";
import type { LedgerEntry } from "../../schemas/ledger.js";
import { PRESENTATION_SKILLS } from "../../skills/presentation/index.js";
import { buildDocument } from "../../utils/build-document.js";
import { buildFactsPacket } from "../../utils/facts-packet.js";
import type { PacketInput } from "../../utils/facts-packet.js";
import { checkQuote } from "../../utils/quote.js";
import { sectionLabel } from "../../utils/render.js";
import { quotedPassages, validateAnswer } from "../../utils/validate-answer.js";
import { gdprArticle28Groups } from "../gdpr-art28-cards.js";
import type { PresentationCase } from "./cases.js";
import { PRESENTATION_CASES } from "./cases.js";
import { runChecks } from "./checks.js";

loadEnv({ path: fileURLToPath(new URL("../../../../../../.env", import.meta.url)), quiet: true });
const root = fileURLToPath(new URL("../../../../../", import.meta.url));

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const docPath = arg("--doc");
if (!docPath) throw new Error("--doc <Bitrix DPA pdf> is required");
const budget = Number(arg("--budget") ?? 0.5);
const dry = args.includes("--dry");
const only = arg("--only")?.split(",");
const modelId = arg("--model") ?? ANALYSIS_MODELS.writer;
const G1 = arg("--g1") ?? `${root}evaluation-runs/analysis-smoke/2026-11-30T14-13-00-400Z/trace.json`;
const G2 = arg("--g2") ?? `${root}evaluation-runs/analysis-lead/2026-11-30T14-34-38-623Z/trace.json`;

const PRICES: Record<string, { input: number; output: number }> = { "glm-5.3": { input: 1.40, output: 4.40 } };
const price = PRICES[modelId];
if (!price && !dry) throw new Error(`No price for ${modelId}: add it before a paid run`);
const RESERVE = 0.04;

const extractorPath = "../../../../utils/extractText.js";
const { extractText } = await import(extractorPath) as { extractText: (b: Buffer, mime: string) => Promise<{ text: string; pageBreaks?: number[]; links?: { url: string; page: number; anchorText: string }[] }> };
const extracted = await extractText(readFileSync(docPath), "application/pdf");
const dpa = buildDocument({ id: "dpa1", sessionId: "eval", name: "DPA - 1.pdf", order: 1, text: extracted.text,
  ...(extracted.pageBreaks ? { pageBreaks: extracted.pageBreaks } : {}), ...(extracted.links ? { links: extracted.links } : {}) });
const g1Ledger = (JSON.parse(readFileSync(G1, "utf8")) as { ledger: LedgerEntry[] }).ledger;
const g2Rows = (JSON.parse(readFileSync(G2, "utf8")) as { rows: { id: number; text: string }[] }).rows;
const lawCards = gdprArticle28Groups().flatMap(g => g.cards);

/** What verify_quote would have returned for words the notes or the case quote. */
function verified(docs: AnalysisDocument[], quotes: { docId: string; text: string }[]): PacketInput["verifiedQuotes"] {
  const out: PacketInput["verifiedQuotes"] = [];
  for (const q of quotes) {
    const doc = docs.find(d => d.id === q.docId);
    const r = doc ? checkQuote(doc, { blockId: "", text: q.text }) : null;
    if (!doc || !r || r.status === "missing") { console.warn(`  quote not found in ${q.docId}: ${q.text.slice(0, 60)}`); continue; }
    const block = doc.blocks.find(b => b.start <= r.quote.start && r.quote.start < b.end);
    const section = block ? doc.sections.find(s => s.id === block.sectionId) : null;
    out.push({ docId: doc.id, text: r.quote.text, page: block?.page ?? null, section: section ? sectionLabel(section) : null });
  }
  return out;
}

function g1Ledger_(transform?: "hypothetical" | "unverified"): LedgerEntry[] {
  return g1Ledger.map(e => {
    if (transform === "unverified") return { ...e, ruleSource: "unverified_law" as const, citationLabel: `${e.citationLabel} (unverified)` };
    if (transform === "hypothetical") return e.citationLabel === "Article 28(3)(g)"
      ? { ...e, hypothetical: true, verdict: "met" as const, reasoning: "With the proposed clause the controller chooses between return and deletion at the end of the services, which is what Article 28(3)(g) requires." }
      : { ...e, hypothetical: true };
    return e;
  });
}

/** Analyst notes as the lead agent writes them after a check: the content, most important first, no layout. */
function g1Notes(ledger: LedgerEntry[]): string {
  const gaps = ledger.filter(e => e.verdict !== "met" && e.verdict !== "not_applicable");
  return `Scope checked: GDPR Article 28 only (nothing outside Article 28 was reviewed). ` +
    `${ledger.length - gaps.length} of ${ledger.length} Article 28 requirements checked were met, ${gaps.length} partly met. ` +
    `The gaps, most important first: ${gaps.map(g => `${g.citationLabel} — ${g.reasoning}`).join(" ")} ` +
    `The other ${ledger.length - gaps.length} Article 28 requirements checked were met with clear wording. The user is the controller.`;
}

function packetFor(c: PresentationCase): { input: PacketInput; ledger: LedgerEntry[] } {
  const base = { userMessage: c.ask, history: [], appNotes: c.appNotes ?? [], links: [] as PacketInput["links"] };
  if (c.source.kind === "g1") {
    const ledger = g1Ledger_(c.source.transform);
    const cites = new Set(ledger.map(e => e.citationLabel.replace(/ \(unverified\)$/, "")));
    const lawTexts = c.source.transform === "unverified" ? [] : lawCards.filter(k => cites.has(k.citation.label)).map(k => ({ citation: k.citation.label, text: k.text }));
    return { ledger, input: { ...base, documents: [dpa], analystNotes: c.notes ?? g1Notes(ledger), verifiedQuotes: [], ledger, lawTexts } };
  }
  if (c.source.kind === "g2") {
    const row = g2Rows.find(r => r.id === (c.source as { row: number }).row);
    if (!row) throw new Error(`G2 row ${c.source.row} not in ${G2}`);
    const notes = c.notes ?? row.text;
    return { ledger: [], input: { ...base, documents: [dpa], analystNotes: notes, ledger: [], lawTexts: [],
      verifiedQuotes: verified([dpa], quotedPassages(notes).map(text => ({ docId: dpa.id, text }))) } };
  }
  const docs = c.source.docs.map((d, i) => buildDocument({ id: d.id, sessionId: "eval", name: d.name, order: i + 1, text: d.text }));
  return { ledger: [], input: { ...base, documents: docs, analystNotes: c.notes ?? "", ledger: [], lawTexts: [],
    verifiedQuotes: verified(docs, c.source.quotes) } };
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = `${root}evaluation-runs/presentation/${stamp}`;
let spent = 0;
const stop = new AbortController();
const results: { id: string; what: string; ask: string; text: string; skills: string[]; revisions: number; usd: number; seconds: number;
  checks: ReturnType<typeof runChecks>; truth: string[]; sentBack?: string[][]; error?: string }[] = [];

// Smallest packets first, so a budget cap never skips the cheap cases.
const planned = PRESENTATION_CASES.filter(x => !only || only.includes(x.id)).map(c => {
  const { input, ledger } = packetFor(c);
  return { c, input, ledger, packet: buildFactsPacket(input) };
}).sort((a, b) => a.packet.text.length - b.packet.text.length);

for (const { c, input, ledger, packet } of planned) {
  if (dry && arg("--show") === c.id) console.log(`\n${packet.text}\n`);
  if (dry) { console.log(`${c.id.padEnd(18)} packet ${packet.text.length} chars (~${Math.round(packet.text.length / 4)} tokens), ${packet.facts.quotes.size} quotes, ${packet.facts.findings.size} results, ${packet.facts.laws.size} law texts`); continue; }
  if (stop.signal.aborted || spent + RESERVE >= budget) { console.log(`Skipping ${c.id}: budget reached.`); continue; }
  console.log(`\n${c.id}: ${c.ask}`);
  const started = Date.now();
  let usd = 0;
  try {
    const written = await runWriter({ model: doAgentModel(modelId), skills: PRESENTATION_SKILLS, abortSignal: stop.signal,
      onAgentStep: u => {
        const cost = (u.inputTokens * price!.input + u.outputTokens * price!.output) / 1e6;
        usd += cost; spent += cost;
        console.log(`  writer step $${cost.toFixed(3)} (total $${spent.toFixed(3)})`);
        if (spent + RESERVE >= budget) stop.abort();
      } },
    packet, async text => validateAnswer(text, { documents: input.documents, lawTexts: input.lawTexts.map(l => l.text),
      userTexts: [c.ask], ledger, runsThisTurn: [...new Set(ledger.map(e => e.runId))] }));
    results.push({ id: c.id, what: c.what, ask: c.ask, text: written.text, skills: written.skills, revisions: written.revisions, usd,
      seconds: Math.round((Date.now() - started) / 1000), checks: runChecks(written.text, c.checks, ledger), truth: written.problems.map(p => p.detail),
      sentBack: written.sentBack.map(ps => ps.map(p => `${p.kind}: ${p.detail}`)) });
  } catch (error) {
    results.push({ id: c.id, what: c.what, ask: c.ask, text: "", skills: [], revisions: 0, usd, seconds: Math.round((Date.now() - started) / 1000),
      checks: [], truth: [], error: error instanceof Error ? error.message : String(error) });
  }
}

if (!dry) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(`${outDir}/outputs.json`, JSON.stringify({ model: modelId, spent, budget, results }, null, 2));
  const md = [`# Presentation eval (G4) — ${modelId}`, "",
    `Spent $${spent.toFixed(3)} of $${budget}. ${results.length} case(s). Code checks test only what code can judge; whether each answer is ` +
    "well presented is for the reviewer: mark each case good / bad and say why.", ""];
  for (const r of results) {
    md.push(`---`, "", `## ${r.id}`, "", `**Tests:** ${r.what}`, "", `**Request:** ${r.ask}`, "",
      `**Skills loaded:** ${r.skills.join(", ") || "none"} · **revisions:** ${r.revisions} · $${r.usd.toFixed(3)} · ${r.seconds}s`, "");
    if (r.error) md.push(`**ERROR:** ${r.error}`, "");
    for (const k of r.checks) md.push(`- ${k.ok ? "✅" : "❌"} ${k.check} (${k.detail})`);
    for (const t of r.truth) md.push(`- ⚠️ truth check: ${t}`);
    for (const [i, ps] of (r.sentBack ?? []).entries()) md.push(`- ↩️ draft ${i + 1} sent back for: ${ps.join(" | ")}`);
    md.push("", "**Answer:**", "", r.text, "", "**Your verdict:** good / bad — why:", "");
  }
  writeFileSync(`${outDir}/review.md`, md.join("\n"));
  console.log(`\nSpent $${spent.toFixed(3)}. Review: ${outDir}/review.md`);
}

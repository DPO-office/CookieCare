/**
 * G2 live gate: does the real lead agent pick the right route for real questions? A sample of the R0 scenarios that
 * are servable now, each in a fresh conversation on the Bitrix DPA (GDPR Art 28 test fixture as the only law). Paid;
 * hard cap in USD, scenarios run in priority order and the run stops cleanly at the cap.
 *   npx tsx src/mastra/analysis/evaluation/route-lead.ts --doc "<pdf>" [--budget 0.5] [--only 21,1,4]
 * Writes evaluation-runs/analysis-lead/<timestamp>/ (report.md, trace.json).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { InMemoryRuleCatalog } from "../catalog.js";
import { ANALYSIS_MODELS, doAgentModel, doAssessorCall } from "../agents/model/index.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { PROFILER_PROMPT } from "../prompts/profiler.js";
import { LOCATOR_PROMPT } from "../prompts/locator.js";
import { VERIFIER_PROMPT } from "../prompts/assessor.js";
import type { AnalysisDocument, DocumentProfile } from "../schemas/document.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { gdprArticle28Groups } from "./gdpr-art28-cards.js";
import type { Route } from "./scenarios.js";
import { SCENARIOS } from "./scenarios.js";

loadEnv({ path: fileURLToPath(new URL("../../../../../.env", import.meta.url)), quiet: true });

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const docPath = arg("--doc");
if (!docPath) throw new Error("--doc <pdf> is required");
const budget = Number(arg("--budget") ?? 0.5);

/** Scenarios servable today, adapted to this one DPA where the wording names something it does not have. Priority order. */
const PLAN: { id: number; ask?: string; doc?: "invoice" }[] = [
  { id: 21 }, { id: 1, ask: "What is the term of this agreement and how can it be terminated?" }, { id: 4 }, { id: 20 }, { id: 50 },
  { id: 48, doc: "invoice" }, { id: 3 }, { id: 5 }, { id: 37, ask: "This DPA links to a list of sub-processors. Who are they?" },
  { id: 2, ask: "Summarize page 3 in 3 bullet points." }, { id: 8, ask: "Is the liability clause in this DPA reasonable or one-sided for the customer?" },
];
const only = arg("--only")?.split(",").map(Number);

const INVOICE = `INVOICE No. 2026-114\nBill to: Northwind Traders\nItem 1: Office chairs x 12 — EUR 1,440.00\nItem 2: Delivery — EUR 60.00\n` +
  `Total due: EUR 1,500.00\nPayment within 30 days to IBAN DE00 0000 0000 0000 0000 00.\n`;

const PRICES: Record<string, { input: number; output: number }> = { "glm-5.3": { input: 1.40, output: 4.40 } };
const cost = (model: string, i: number, o: number) => {
  const p = PRICES[model];
  if (!p) throw new Error(`No price for ${model}: add it before a paid run`);
  return (i * p.input + o * p.output) / 1e6;
};
const CALL_RESERVE = 0.03;

let spent = 0;
const stop = new AbortController();
type Kind = "lead/specialist step" | "assessor" | "locator" | "verifier" | "profiler";
let current: { kind: Kind; usd: number }[] = [];
const realCall = doAssessorCall();
const call: ModelCall = async input => {
  if (spent + CALL_RESERVE >= budget) throw new Error(`Budget $${budget} reached`);
  const out = await realCall(input);
  const usd = cost(ANALYSIS_MODELS.assessor, out.inputTokens, out.outputTokens);
  const kind: Kind = input.system === PROFILER_PROMPT ? "profiler" : input.system === LOCATOR_PROMPT ? "locator"
    : input.system === VERIFIER_PROMPT ? "verifier" : "assessor";
  spent += usd; current.push({ kind, usd });
  console.log(`    ${kind.padEnd(20)} $${usd.toFixed(3)}  (total $${spent.toFixed(3)})`);
  return out;
};
const onAgentStep = (u: { inputTokens: number; outputTokens: number }) => {
  const usd = cost(ANALYSIS_MODELS.specialist, u.inputTokens, u.outputTokens);
  spent += usd; current.push({ kind: "lead/specialist step", usd });
  console.log(`    agent step           $${usd.toFixed(3)}  (total $${spent.toFixed(3)})`);
  if (spent + CALL_RESERVE >= budget) { console.log(`  Budget $${budget} reached: stopping.`); stop.abort(); }
};

const extractorPath = "../../../utils/extractText.js";
const { extractText } = await import(extractorPath) as { extractText: (b: Buffer, mime: string) => Promise<unknown> };
const extracted = await extractText(readFileSync(docPath), "application/pdf") as
  { text: string; pageBreaks?: number[]; links?: { url: string; page: number; anchorText: string }[] };

const cards = gdprArticle28Groups().flatMap(g => g.cards);
const catalog = new InMemoryRuleCatalog([{ id: "gdpr-test-fixture", name: "GDPR (Regulation (EU) 2016/679) — Article 28 test fixture",
  shortName: "GDPR", jurisdiction: "EU", publicationId: null, ruleCount: cards.length, taggedRuleCount: cards.length,
  checklistRuleCount: cards.length }], { "gdpr-test-fixture": cards });
const store = new InMemoryAnalysisStore();
/** Profiled once, then copied into each fresh conversation, so the profiler is paid for once. */
let dpaProfile: DocumentProfile | null = null;

/** What the route looked like from the outside: which tools were used and whether a check ran. */
function observedRoute(tools: string[], text: string): Route | "unclear" {
  if (tools.includes("run_compliance_check") || tools.includes("continue_compliance_check")) return "compliance";
  if (!tools.length) return /\?\s*$/.test(text.trim()) || /\?/.test(text.split("\n").slice(-3).join(" ")) ? "ask" : "refuse";
  return "answer";
}
const routeOk = (expected: Route, seen: Route | "unclear", tools: string[], text: string) =>
  expected === seen || (expected === "ask" && /\?/.test(text) && !tools.includes("run_compliance_check")) ||
  (expected === "refuse" && !tools.includes("run_compliance_check") && seen !== "compliance");

const rows: { id: number; ask: string; expected: Route; seen: string; ok: boolean; tools: string[]; usd: number; seconds: number; text: string; error?: string }[] = [];
const started = Date.now();
for (const item of PLAN.filter(p => !only || only.includes(p.id))) {
  if (stop.signal.aborted || spent + CALL_RESERVE >= budget) { console.log(`Skipping scenario ${item.id}: budget reached.`); continue; }
  const scenario = SCENARIOS.find(s => s.id === item.id)!;
  const ask = item.ask ?? scenario.ask;
  console.log(`\n[${item.id}] ${ask}`);
  const sessionId = await store.createSession("g2-user");
  const doc: AnalysisDocument = item.doc === "invoice"
    ? buildDocument({ id: "doc1", sessionId, name: "upload.pdf", order: 1, text: INVOICE })
    : buildDocument({ id: "dpa1", sessionId, name: "DPA - 1", order: 1, text: extracted.text, pageBreaks: extracted.pageBreaks, links: extracted.links });
  if (!item.doc && dpaProfile) doc.profile = dpaProfile;
  await store.saveDocument(doc);
  current = [];
  const t0 = Date.now();
  try {
    const result = await runLeadAgent({ store, catalog, assessor: call, leadModel: doAgentModel(), specialistModel: doAgentModel(),
      maxSteps: 8, onAgentStep, abortSignal: stop.signal }, { actorId: "g2-user", sessionId, message: ask });
    if (!item.doc && !dpaProfile) dpaProfile = (await store.getDocument(sessionId, "dpa1"))?.profile ?? null;
    const seen = observedRoute(result.toolsCalled, result.text);
    rows.push({ id: item.id, ask, expected: scenario.route, seen, ok: routeOk(scenario.route, seen, result.toolsCalled, result.text),
      tools: result.toolsCalled, usd: current.reduce((n, c) => n + c.usd, 0), seconds: (Date.now() - t0) / 1000, text: result.text });
    console.log(`  → ${seen} via [${result.toolsCalled.join(", ")}]`);
  } catch (error) {
    rows.push({ id: item.id, ask, expected: scenario.route, seen: "error", ok: false, tools: [], usd: current.reduce((n, c) => n + c.usd, 0),
      seconds: (Date.now() - t0) / 1000, text: "", error: String(error).slice(0, 300) });
    console.log(`  → error: ${String(error).slice(0, 200)}`);
  }
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n+/g, " ");
const lines = ["# G2 — lead agent routing on the Bitrix DPA", "",
  `${rows.length} scenarios, $${spent.toFixed(3)} (cap $${budget}), ${((Date.now() - started) / 1000).toFixed(0)}s. ` +
  `Route right: ${rows.filter(r => r.ok).length}/${rows.length}. Quotes verified (verify_quote used) on answer routes: ` +
  `${rows.filter(r => r.seen === "answer" && r.tools.includes("verify_quote")).length}/${rows.filter(r => r.seen === "answer").length}.`, "",
  "| # | Expected | Seen | OK | Tools | $ | s |", "|---|---|---|---|---|---|---|",
  ...rows.map(r => `| ${r.id} | ${r.expected} | ${r.seen} | ${r.ok ? "yes" : "**no**"} | ${r.tools.join(", ")} | ${r.usd.toFixed(3)} | ${r.seconds.toFixed(0)} |`),
  "", "## Answers", ...rows.flatMap(r => [`### ${r.id}. ${r.ask}`, "", `Must hold: ${SCENARIOS.find(s => s.id === r.id)!.mustHold.join("; ")}`, "",
    r.error ? `ERROR: ${r.error}` : cell(r.text).slice(0, 3_000), ""])];
const out = fileURLToPath(new URL(`../../../../evaluation-runs/analysis-lead/${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
mkdirSync(out, { recursive: true });
writeFileSync(`${out}trace.json`, JSON.stringify({ doc: docPath, rows, spent, budget }, null, 2));
writeFileSync(`${out}report.md`, lines.join("\n"));
console.log(`\n${lines.slice(0, 6 + rows.length).join("\n")}\n\nSaved to ${out}`);

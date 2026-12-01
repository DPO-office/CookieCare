/**
 * Step 3 live smoke: the real Compliance specialist (GLM) plans and uses its tools on one DPA, with the GDPR Art 28
 * test fixture as its only law (GDPR is not in the KB yet). Paid; hard cap in USD.
 *   npx tsx src/mastra/analysis/evaluation/smoke-specialist.ts --doc "<pdf>" [--budget 0.5] [--max-steps 20]
 * Writes evaluation-runs/analysis-smoke/<timestamp>/ (trace.json, report.md).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { InMemoryRuleCatalog } from "../catalog.js";
import { ANALYSIS_MODELS, doAgentModel, doAssessorCall } from "../agents/model/index.js";
import { InMemoryAnalysisStore } from "../storage.js";
import { buildDocument } from "../utils/build-document.js";
import type { ModelCall } from "../utils/assess.js";
import { runComplianceCheck } from "../specialists/compliance/run-compliance-check.js";
import { gdprArticle28Groups } from "./gdpr-art28-cards.js";
import { LOCATOR_PROMPT } from "../prompts/locator.js";

loadEnv({ path: fileURLToPath(new URL("../../../../../.env", import.meta.url)), quiet: true });

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const docPath = arg("--doc");
if (!docPath) throw new Error("--doc <pdf> is required");
const budget = Number(arg("--budget") ?? 0.5);
const maxSteps = Number(arg("--max-steps") ?? 20);
/** --full-reading-tokens 4000 forces the long-document route on a short file, to measure what windowing loses. */
const limits = { ...(arg("--full-reading-tokens") ? { fullReadingTokens: Number(arg("--full-reading-tokens")) } : {}),
  ...(arg("--window-tokens") ? { windowTokens: Number(arg("--window-tokens")) } : {}) };
/** --pack-characters 14000 shrinks the evidence pack, so a short file is really read as excerpts. */
if (arg("--pack-characters")) process.env.ANALYSIS_PACK_CHARACTERS = arg("--pack-characters");

/** USD per 1M tokens (DigitalOcean, Standard tier, checked 2026-11-30). */
const PRICES: Record<string, { input: number; output: number }> = { "glm-5.3": { input: 1.40, output: 4.40 } };
const price = (model: string) => PRICES[model] ?? (() => { throw new Error(`No price for ${model}: add it before a paid run`); })();
const cost = (model: string, i: number, o: number) => (i * price(model).input + o * price(model).output) / 1e6;
/** One Assessor call costs about this much (step 2 average); reserved before a call starts so the cap is never crossed. */
const ASSESSOR_RESERVE = 0.03, AGENT_STEP_RESERVE = 0.03;

let spent = 0;
const trace: { kind: "agent" | "assessor" | "locator"; inputTokens: number; outputTokens: number; usd: number }[] = [];
const stop = new AbortController();
const capReached = () => spent + AGENT_STEP_RESERVE >= budget;

const realAssessor = doAssessorCall();
const assessor: ModelCall = async input => {
  if (spent + ASSESSOR_RESERVE >= budget) throw new Error(`Budget $${budget} reached`);
  const out = await realAssessor(input);
  const usd = cost(ANALYSIS_MODELS.assessor, out.inputTokens, out.outputTokens);
  const kind = input.system === LOCATOR_PROMPT ? "locator" as const : "assessor" as const;
  spent += usd; trace.push({ kind, inputTokens: out.inputTokens, outputTokens: out.outputTokens, usd });
  console.log(`  ${kind.padEnd(13)}  in ${out.inputTokens} out ${out.outputTokens}  $${usd.toFixed(3)}  (total $${spent.toFixed(3)})`);
  return out;
};

// Loaded by path so the Mastra typecheck does not pull in the untyped PDF library behind it.
const extractorPath = "../../../utils/extractText.js";
const { extractText } = await import(extractorPath) as { extractText: (b: Buffer, mime: string) => Promise<unknown> };
const { text, pageBreaks, links } = await extractText(readFileSync(docPath), "application/pdf") as
  { text: string; pageBreaks?: number[]; links?: { url: string; page: number; anchorText: string }[] };

const store = new InMemoryAnalysisStore();
const sessionId = await store.createSession("smoke-user");
const subject = buildDocument({ id: "dpa1", sessionId, name: "DPA - 1", order: 1, text, pageBreaks, links, limits });
await store.saveDocument(subject);
console.log(`Document: ${subject.tokenEstimate} tokens, reading ${subject.readingMode}${subject.windows.length ? `, ${subject.windows.length} windows` : ""}, ` +
  `${(subject.links ?? []).length} links`);
if (args.includes("--dry-run")) process.exit(0);
const cards = gdprArticle28Groups().flatMap(g => g.cards);
const catalog = new InMemoryRuleCatalog([{ id: "gdpr-test-fixture", name: "GDPR (Regulation (EU) 2016/679) — Article 28 test fixture",
  shortName: "GDPR", jurisdiction: "EU", publicationId: null, ruleCount: cards.length, taggedRuleCount: cards.length,
  checklistRuleCount: cards.length }], { "gdpr-test-fixture": cards });

const started = Date.now();
const result = await runComplianceCheck({ store, catalog, assessor, specialistModel: doAgentModel(), maxSteps, abortSignal: stop.signal,
  onAgentStep: u => {
    const usd = cost(ANALYSIS_MODELS.specialist, u.inputTokens, u.outputTokens);
    spent += usd; trace.push({ kind: "agent", ...u, usd });
    console.log(`  agent step     in ${u.inputTokens} out ${u.outputTokens}  $${usd.toFixed(3)}  (total $${spent.toFixed(3)})`);
    if (capReached()) { console.log(`Budget $${budget} reached: stopping the agent.`); stop.abort(); }
  } }, {
  actorId: "smoke-user", sessionId,
  brief: { task: "compliance", documents: [{ docId: "dpa1" }], regimes: [{ id: "gdpr-test-fixture" }], confirmScope: false,
    facts: { ourRole: "controller", statements: [] }, verbatim: "Check this DPA against GDPR Article 28." },
});

const gold = JSON.parse(readFileSync(fileURLToPath(new URL("./gold/bitrix-dpa1-gdpr-art28.json", import.meta.url)), "utf8")) as {
  elements: { id: string; expected: string; debatable: boolean }[] };
const key = new Map(gold.elements.map(e => [e.id, e]));
const items = result.ledger.flatMap(e => e.elements.map(el => ({ rule: e.citationLabel, ...el })));
const scored = items.filter(i => key.has(i.elementId));
const right = scored.filter(i => key.get(i.elementId)!.expected === i.status);
const firm = scored.filter(i => !key.get(i.elementId)!.debatable);

const lines = ["# Step 3 live smoke — Compliance specialist on the Bitrix DPA (GDPR Art 28 test fixture)", "",
  `Status **${result.run.status}**, reading ${subject.readingMode}${subject.windows.length ? ` (${subject.windows.length} windows, pack ${process.env.ANALYSIS_PACK_CHARACTERS ?? "60000"} chars)` : ""}, ${trace.filter(t => t.kind === "agent").length} agent steps, ${trace.filter(t => t.kind === "locator").length} Locator + ${trace.filter(t => t.kind === "assessor").length} Assessor calls, ` +
  `$${spent.toFixed(3)} (cap $${budget}), ${((Date.now() - started) / 1000).toFixed(0)}s.`, "",
  `Answer-key match (draft key): ${right.length}/${scored.length} all, ${firm.filter(i => key.get(i.elementId)!.expected === i.status).length}/${firm.length} firm.`, "",
  "## Linked documents", ...((result.run.linked ?? []).length ? result.run.linked!.map(l => `- ${l.url}: ${l.status}${l.reason ? ` (${l.reason})` : ""}${l.sha256 ? ` sha256 ${l.sha256.slice(0, 16)}` : ""}`) : ["- none fetched"]), "",
  "## Scope", ...result.run.scope.flatMap(s => [
    ...s.items.map(i => `- ${i.citationLabel} — batch ${i.batchKey}`),
    ...(s.unmatched.length ? [`- not found in the catalog: ${s.unmatched.join("; ")}`] : []),
    ...s.dropped.map(d => `- dropped ${d.citationLabel}: ${d.reason}`), ...s.notes.map(n => `- note: ${n}`)]),
  "", "## Verdicts", "", "| Rule | Item | Status | Key |", "|---|---|---|---|",
  ...items.map(i => `| ${i.rule} | ${i.elementId} | ${i.status} | ${key.get(i.elementId)?.expected ?? "–"} |`),
  "", "## Agent's summary", "", result.agentText || "(none)"];
const out = fileURLToPath(new URL(`../../../../evaluation-runs/analysis-smoke/${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
mkdirSync(out, { recursive: true });
writeFileSync(`${out}trace.json`, JSON.stringify({ doc: docPath, run: result.run, ledger: result.ledger, trace, spent }, null, 2));
writeFileSync(`${out}report.md`, lines.join("\n"));
console.log(`\n${lines.join("\n")}\n\nSaved to ${out}`);

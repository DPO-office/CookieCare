/**
 * Step 2: Assessor A/B on one real DPA against GDPR Article 28.
 *   npx tsx src/mastra/analysis/evaluation/ab-assessor.ts --doc "<pdf>" --dry-run     (free: sizes and exact cost)
 *   npx tsx src/mastra/analysis/evaluation/ab-assessor.ts --doc "<pdf>" --run         (paid)
 * Results go to evaluation-runs/analysis-ab/<timestamp>/ (raw.json, report.md).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { DigitalOceanInferenceClient } from "../../../llm/provider/digitalocean-client.js";
import { buildDocument } from "../utils/build-document.js";
import { assessGroup, assessorPrompt, verifyGroup, verifierPrompt } from "../utils/assess.js";
import type { CheckedElement, ModelCall } from "../utils/assess.js";
import { ASSESSOR_PROMPT, VERIFIER_PROMPT } from "../prompts/assessor.js";
import { gdprArticle28Groups } from "./gdpr-art28-cards.js";

loadEnv({ path: fileURLToPath(new URL("../../../../../.env", import.meta.url)), quiet: true });

/** USD per 1M tokens, DigitalOcean Inference pricing page (Standard tier), checked 2026-11-30. */
const PRICES: Record<string, { input: number; output: number }> = {
  "glm-5.3": { input: 1.40, output: 4.40 },
  "deepseek-v4-pro-0813": { input: 1.32, output: 3.96 },
  "kimi-k3.1-pro": { input: 2.00, output: 10.00 },
  "anthropic-claude-sonnet-5.5": { input: 2.00, output: 10.00 },
};
/** Each Assessor is checked by a model from another family. */
const ALL_ARMS = [
  { name: "GLM-5.3", assessor: "glm-5.3", verifier: "deepseek-v4-pro-0813" },
  { name: "DeepSeek V4 Pro", assessor: "deepseek-v4-pro-0813", verifier: "glm-5.3" },
  { name: "Kimi K3.1 Pro", assessor: "kimi-k3.1-pro", verifier: "deepseek-v4-pro-0813" },
  { name: "Claude Sonnet 5.5 (reference)", assessor: "anthropic-claude-sonnet-5.5", verifier: "deepseek-v4-pro-0813" },
];
/** --arms glm,deepseek picks arms by a word in their name; the default is the two open models only. */
const armWords = process.argv.includes("--arms") ? process.argv[process.argv.indexOf("--arms") + 1]!.split(",") : ["glm", "deepseek"];
const ARMS = ALL_ARMS.filter(a => armWords.some(w => a.name.toLowerCase().includes(w.toLowerCase())));
/** Output allowance for the estimate, including hidden reasoning tokens. */
const EST_OUTPUT = { assessor: 10_000, verifier: 8_000 };

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const docPath = arg("--doc");
const repeats = Number(arg("--repeats") ?? 2);
/** Hard spending cap in USD: no new call starts once actual spend reaches it. */
const budget = Number(arg("--budget") ?? 2);
/** --no-verifier skips the second opinion; --reasoning low|high sets how much the model thinks (thinking is most of the cost). */
const withVerifier = !args.includes("--no-verifier");
const reasoning = arg("--reasoning") as "low" | "high" | undefined;
const concurrency = Number(arg("--concurrency") ?? 6);
if (!docPath) throw new Error("--doc <pdf> is required");

const gold = JSON.parse(readFileSync(fileURLToPath(new URL("./gold/bitrix-dpa1-gdpr-art28.json", import.meta.url)), "utf8")) as {
  elements: { id: string; expected: string; debatable: boolean }[] };
const tokens = (s: string) => Math.ceil(s.length / 4);
const cost = (model: string, input: number, output: number) =>
  (input * PRICES[model]!.input + output * PRICES[model]!.output) / 1_000_000;

// Loaded by path so the Mastra typecheck does not pull in the untyped PDF library behind it.
const extractorPath = "../../../utils/extractText.js";
const { extractText } = await import(extractorPath) as { extractText: (b: Buffer, mime: string) => Promise<unknown> };
const { text, pageBreaks } = await extractText(readFileSync(docPath), "application/pdf") as { text: string; pageBreaks?: number[] };
const doc = buildDocument({ id: "dpa1", sessionId: "ab", name: "DPA - 1", order: 1, text, pageBreaks });
const groups = gdprArticle28Groups();

if (!args.includes("--run")) {
  let total = 0, calls = 0;
  console.log(`Document: ${doc.tokenEstimate} tokens, ${doc.blocks.length} blocks, mode ${doc.readingMode}`);
  for (const arm of ARMS) {
    let armCost = 0, inA = 0, inV = 0;
    for (const g of groups) {
      const a = tokens(ASSESSOR_PROMPT) + tokens(assessorPrompt(g.cards, doc));
      const v = tokens(VERIFIER_PROMPT) + a + 1_500;
      inA += a * repeats; inV += v * repeats;
      armCost += repeats * (cost(arm.assessor, a, EST_OUTPUT.assessor) + (withVerifier ? cost(arm.verifier, v, EST_OUTPUT.verifier) : 0));
    }
    calls += groups.length * repeats * (withVerifier ? 2 : 1); total += armCost;
    console.log(`${arm.name.padEnd(32)} ${groups.length * repeats * 2} calls, input ~${((inA + inV) / 1e6).toFixed(2)}M, est $${armCost.toFixed(2)}`);
  }
  console.log(`TOTAL ${calls} calls, est $${total.toFixed(2)} hard cap $${budget} (dry run: no model was called)`);
  process.exit(0);
}

const client = new DigitalOceanInferenceClient();
const callFor = (model: string): ModelCall => async ({ system, prompt, schema }) => {
  const base = { model, systemInstruction: system, prompt, maxCompletionTokens: 16_000, timeoutMs: 300_000,
    ...(reasoning ? { reasoningEffort: reasoning } : {}) };
  let result;
  try { result = await client.chat({ ...base, temperature: 0, responseSchema: schema }); }
  catch (error) {
    // Some models reject json_schema or temperature; the prompt still demands JSON and code validates it.
    if (!/HTTP 400|HTTP 422/.test(String(error))) throw error;
    result = await client.chat(base);
  }
  return { text: result.text, inputTokens: result.usage?.inputTokens ?? 0, outputTokens: result.usage?.outputTokens ?? 0 };
};

interface Run { arm: string; repeat: number; group: string; assessor: CheckedElement[] | null; verifier: (CheckedElement & { agree: boolean })[] | null;
  error: string | null; usage: { model: string; input: number; output: number }[]; ms: number }
const jobs = ARMS.flatMap(arm => Array.from({ length: repeats }, (_, r) => groups.map(g => ({ arm, repeat: r + 1, g })))).flat();
const runs: Run[] = [];
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const spent = runs.flatMap(r => r.usage).reduce((n, u) => n + cost(u.model, u.input, u.output), 0);
    // Leave room for the calls already in flight (about $0.04 each), so the cap is never crossed.
    // Leave room for the calls in flight, priced at the real average so far (thinking tokens make calls ~$0.05–0.10).
    const done = runs.flatMap(r => r.usage);
    const perCall = done.length ? spent / done.length : 0.06;
    const inFlight = Math.min(concurrency, jobs.length - next) * perCall * (withVerifier ? 2 : 1);
    if (spent + inFlight >= budget) { console.log(`Budget $${budget} reached ($${spent.toFixed(2)} spent): stopping.`); return; }
    const { arm, repeat, g } = jobs[next++]!;
    const started = Date.now();
    const run: Run = { arm: arm.name, repeat, group: g.id, assessor: null, verifier: null, error: null, usage: [], ms: 0 };
    try {
      const a = await assessGroup(callFor(arm.assessor), g.cards, doc);
      run.assessor = a.elements; run.usage.push({ model: arm.assessor, input: a.usage.inputTokens, output: a.usage.outputTokens });
      if (withVerifier) {
        const v = await verifyGroup(callFor(arm.verifier), g.cards, doc, a.elements);
        run.verifier = v.elements; run.usage.push({ model: arm.verifier, input: v.usage.inputTokens, output: v.usage.outputTokens });
      }
    } catch (error) { run.error = String(error).slice(0, 500); }
    run.ms = Date.now() - started;
    runs.push(run);
    console.log(`${String(runs.length).padStart(3)}/${jobs.length} ${arm.name} r${repeat} ${g.id} ${run.error ? `ERROR ${run.error.slice(0, 80)}` : "ok"} ${(run.ms / 1000).toFixed(0)}s`);
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));

// ---- scoring ----
const out = fileURLToPath(new URL(`../../../../evaluation-runs/analysis-ab/${new Date().toISOString().replace(/[:.]/g, "-")}/`, import.meta.url));
mkdirSync(out, { recursive: true });
writeFileSync(`${out}raw.json`, JSON.stringify({ doc: docPath, repeats, arms: ARMS, runs }, null, 2));

const expected = new Map(gold.elements.map(e => [e.id, e]));
const lines: string[] = ["# Step 2 — Assessor A/B: Bitrix DPA vs GDPR Art 28", "",
  `Answer key: DRAFT (needs lawyer review). ${gold.elements.length} items, ${gold.elements.filter(e => e.debatable).length} marked debatable. ${repeats} repeats.`, "",
  "| Assessor | Accuracy (all) | Accuracy (firm items) | Over-claims | Quotes rejected | Consistent across repeats | Verifier caught | Verifier false alarms | Failed calls | Cost |",
  "|---|---|---|---|---|---|---|---|---|---|"];
const rank = (s: string) => ({ met: 3, partial: 2, needs_review: 1, not_met: 0, not_applicable: 1 } as Record<string, number>)[s] ?? 1;
for (const arm of ARMS) {
  const mine = runs.filter(r => r.arm === arm.name);
  const answers = mine.flatMap(r => (r.assessor ?? []).map(e => ({ ...e, repeat: r.repeat, verifier: r.verifier?.find(v => v.elementId === e.elementId) })));
  const right = (e: { elementId: string; status: string }) => expected.get(e.elementId)?.expected === e.status;
  const firm = answers.filter(e => !expected.get(e.elementId)?.debatable);
  const over = answers.filter(e => rank(e.status) > rank(expected.get(e.elementId)?.expected ?? "needs_review"));
  const quotes = answers.reduce((n, e) => n + e.quotes.length + e.rejectedQuotes.length, 0);
  const rejected = answers.reduce((n, e) => n + e.rejectedQuotes.length, 0);
  const byItem = new Map<string, Set<string>>();
  answers.forEach(e => byItem.set(e.elementId, (byItem.get(e.elementId) ?? new Set()).add(e.status)));
  const consistent = [...byItem.values()].filter(s => s.size === 1).length;
  const wrong = answers.filter(e => !right(e)), correct = answers.filter(right);
  const caught = wrong.filter(e => e.verifier && !e.verifier.agree).length;
  const falseAlarm = correct.filter(e => e.verifier && !e.verifier.agree).length;
  const spend = mine.flatMap(r => r.usage).reduce((n, u) => n + cost(u.model, u.input, u.output), 0);
  const pct = (a: number, b: number) => b ? `${Math.round(100 * a / b)}%` : "–";
  lines.push(`| ${arm.name} | ${pct(correct.length, answers.length)} | ${pct(firm.filter(right).length, firm.length)} | ${over.length} | ` +
    `${rejected}/${quotes} | ${consistent}/${byItem.size} | ${caught}/${wrong.length} | ${falseAlarm}/${correct.length} | ` +
    `${mine.filter(r => r.error).length}/${mine.length} | $${spend.toFixed(2)} |`);
}
lines.push("", "Over-claims = the Assessor gave a stronger status than the key (e.g. met where the key says partial) — the most harmful error.",
  "Verifier caught = of the Assessor's wrong answers, how many the Verifier disagreed with.", "", "## Per item (status per repeat)", "",
  `| Item | Key | ${ARMS.map(a => a.name).join(" | ")} |`, `|---|---|${ARMS.map(() => "---").join("|")}|`);
for (const g of gold.elements) {
  const cells = ARMS.map(arm => Array.from({ length: repeats }, (_, i) => runs.filter(r => r.arm === arm.name && r.repeat === i + 1)
    .flatMap(r => r.assessor ?? []).find(e => e.elementId === g.id)?.status ?? "failed").join(", "));
  lines.push(`| ${g.id}${g.debatable ? "*" : ""} | ${g.expected} | ${cells.join(" | ")} |`);
}
const totalSpend = runs.flatMap(r => r.usage).reduce((n, u) => n + cost(u.model, u.input, u.output), 0);
lines.push("", `\\* debatable item. Total spend: $${totalSpend.toFixed(2)}.`);
writeFileSync(`${out}report.md`, lines.join("\n"));
console.log(`\n${lines.join("\n")}\n\nSaved to ${out}`);

/**
 * Live end-to-end run (paid): lead agent + compliance specialist + writer on a real PDF, with the REAL knowledge
 * base (KbRuleCatalog on the database) as the law source. Messages run in order in one conversation.
 *   npx tsx src/mastra/analysis/evaluation/live-lead.ts --doc "<pdf>" --ask "first message" [--ask "follow-up"] [--budget 0.6] [--label g3]
 * Writes evaluation-runs/analysis-live/<timestamp>-<label>/ (report.md, trace.json).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pool } from "../../../config/database.js";
import { ANALYSIS_MODELS, doAgentModel, doAssessorCall, doFastCall, priceFor } from "../agents/model/index.js";
import { KbRuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const asks = args.flatMap((a, i) => a === "--ask" ? [args[i + 1]!] : []);
const docPath = arg("--doc");
if (!docPath || !asks.length) throw new Error("--doc <pdf> and at least one --ask are required");
const budget = Number(arg("--budget") ?? 0.6);
const label = arg("--label") ?? "live";

const usd = (modelId: string, i: number, o: number) => {
  const p = priceFor(modelId);
  return (i * p.input + o * p.output) / 1e6;
};
const MODEL_BY_AGENT: Record<string, string> = {
  lead: ANALYSIS_MODELS.lead,
  compliance: ANALYSIS_MODELS.specialist,
  skill: ANALYSIS_MODELS.skill,
  writer: ANALYSIS_MODELS.writer,
  compactor: ANALYSIS_MODELS.fast,
};
const RESERVE = 0.04;
let spent = 0;
/** Input tokens the provider reported as served from its prompt cache (still billed above at the full price). */
let inputTotal = 0, cachedTotal = 0;
const cachedNote = (c?: number) => c ? `  cached ${c}` : "";
const stop = new AbortController();
const wrapCall = (role: string, modelId: string, real: ModelCall): ModelCall => async input => {
  if (spent + RESERVE >= budget) throw new Error(`Budget $${budget} reached`);
  const out = await real(input);
  spent += usd(modelId, out.inputTokens, out.outputTokens);
  inputTotal += out.inputTokens; cachedTotal += out.cachedInputTokens ?? 0;
  console.log(`    ${role.padEnd(10)} (${modelId}) in ${out.inputTokens} out ${out.outputTokens}${cachedNote(out.cachedInputTokens)}  total $${spent.toFixed(3)}`);
  return out;
};
const assessor = wrapCall("assessor", ANALYSIS_MODELS.assessor, doAssessorCall());
const profiler = wrapCall("profiler", ANALYSIS_MODELS.fast, doFastCall());

const extractorPath = "../../../utils/extractText.js";
const { extractText } = await import(extractorPath) as { extractText: (b: Buffer, m: string) => Promise<{ text: string; pageBreaks?: number[]; links?: { url: string; page: number; anchorText: string }[] }> };
const extracted = await extractText(readFileSync(docPath), "application/pdf");
const store = new InMemoryAnalysisStore();
const actor = "live-eval";
const sessionId = await store.createSession(actor);
await store.saveDocument(buildDocument({ id: "dpa1", sessionId, name: "DPA - 1.pdf", order: 1, text: extracted.text,
  ...(extracted.pageBreaks ? { pageBreaks: extracted.pageBreaks } : {}), ...(extracted.links ? { links: extracted.links } : {}) }));
const catalog = new KbRuleCatalog(pool);
console.log("Laws in the KB:", (await catalog.listRegimes(actor)).map(r => `${r.id} (${r.ruleCount})`).join(", "));

const rows: unknown[] = [];
const md = [`# Live run (${label})`, ""];
for (const ask of asks) {
  if (spent + RESERVE >= budget) { md.push(`Skipped (budget): ${ask}`); continue; }
  console.log(`\n> ${ask}`);
  const started = Date.now();
  const before = spent;
  try {
    const result = await runLeadAgent({ store, catalog, assessor, profiler,
      leadModel: doAgentModel(ANALYSIS_MODELS.lead),
      specialistModel: doAgentModel(ANALYSIS_MODELS.specialist),
      skillModel: doAgentModel(ANALYSIS_MODELS.skill),
      writerModel: doAgentModel(ANALYSIS_MODELS.writer), abortSignal: stop.signal,
      onAgentStep: u => {
        const modelId = MODEL_BY_AGENT[u.agent ?? ""] ?? ANALYSIS_MODELS.lead;
        spent += usd(modelId, u.inputTokens, u.outputTokens);
        inputTotal += u.inputTokens; cachedTotal += u.cachedInputTokens ?? 0;
        console.log(`    ${(u.agent ?? "agent").padEnd(10)} (${modelId}) in ${String(u.inputTokens).padStart(6)} out ${String(u.outputTokens).padStart(5)}${cachedNote(u.cachedInputTokens)}  ` +
          `${(u.tools ?? []).join(",") || "(text)"}  total $${spent.toFixed(3)}`);
        if (spent + RESERVE >= budget) { console.log("  Budget reached: stopping."); stop.abort(); }
      } }, { actorId: actor, sessionId, message: ask });
    const ledger = (await store.listLedger(sessionId)).filter(e => result.runIds.includes(e.runId));
    const counts: Record<string, number> = {};
    for (const e of ledger) counts[e.verdict] = (counts[e.verdict] ?? 0) + 1;
    // The brief and scope decisions show why each provision was checked (requested, proposed by the specialist, partner rule).
    const runs = (await Promise.all(result.runIds.map(id => store.getRun(sessionId, id)))).filter(Boolean)
      .map(r => ({ id: r!.id, status: r!.status, brief: r!.brief, scope: r!.scope }));
    rows.push({ ask, result, ledger, runs });
    md.push("---", "", `## ${ask}`, "", `$${(spent - before).toFixed(3)} · ${Math.round((Date.now() - started) / 1000)}s · tools: ${result.toolsCalled.join(", ")}`,
      `writer: ${result.writer ? `skills ${result.writer.skills.join(", ") || "none"}, revisions ${result.writer.revisions}${result.writer.failed ? ", FAILED" : ""}` : "not used"}`,
      `stopped: lead ${result.stops.lead}; writer ${result.stops.writer ?? "-"}` +
        (await Promise.all(result.runIds.map(id => store.getRun(sessionId, id)))).map(r => r ? `; check ${r.status} (${r.stopReason ?? "?"})` +
          `${r.openWork?.length ? ` not done: ${r.openWork.join(" | ")}` : ""}` : "").join(""),
      `recorded results: ${ledger.length ? Object.entries(counts).map(([v, n]) => `${n} ${v}`).join(", ") : "none"}`,
      ...(ledger.length ? ["", ...ledger.map(e => `- ${e.citationLabel}: ${e.verdict}${e.status !== "verified" ? ` (${e.status})` : ""}`)] : []),
      ...(result.check.problems.length ? ["", `Truth check left: ${result.check.problems.map(p => p.detail).join(" | ")}`] : []),
      "", "**Answer:**", "", result.text, "");
  } catch (error) {
    md.push("---", "", `## ${ask}`, "", `ERROR after $${(spent - before).toFixed(3)}: ${error instanceof Error ? error.message : String(error)}`, "");
    rows.push({ ask, error: String(error) });
  }
}
md.splice(1, 0, `Spent $${spent.toFixed(3)} of $${budget} (full price). Input tokens ${inputTotal}, of which the provider ` +
  `reported ${cachedTotal} as cached (${inputTotal ? Math.round(100 * cachedTotal / inputTotal) : 0}%).`);
const out = `${root}evaluation-runs/analysis-live/${new Date().toISOString().replace(/[:.]/g, "-")}-${label}`;
mkdirSync(out, { recursive: true });
writeFileSync(`${out}/report.md`, md.join("\n"));
writeFileSync(`${out}/trace.json`, JSON.stringify(rows, null, 2));
console.log(`\nSpent $${spent.toFixed(3)}. Report: ${out}/report.md`);
await pool.end();
process.exit(0);

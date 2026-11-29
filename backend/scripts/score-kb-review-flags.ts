/**
 * Free: no model calls. Measures whether review flags mark what an evaluation found wrong.
 *   npx tsx scripts/score-kb-review-flags.ts --run <run dir> [--draft <reconstruction.json>] [--judge <checkpoint.json>]
 */
import { readdirSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { scoreReviewFlags, type JudgedCheck } from "../src/mastra/knowledge-base/ingestion/evaluation/review-flag-score.js";

const { values } = parseArgs({ options: { run: { type: "string" }, draft: { type: "string" }, judge: { type: "string" } }, strict: true });
if (!values.run) throw new Error("--run is required");
const run = values.run;
const latestJudge = () => readdirSync(run).filter(file => file.startsWith("evaluation-judge-checkpoint"))
  .map(file => path.join(run, file)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
const judgePath = values.judge ?? latestJudge();
if (!judgePath) throw new Error("No evaluation-judge-checkpoint in the run; score the run first");
const draft = JSON.parse(await readFile(values.draft ?? path.join(run, "reconstruction.json"), "utf8"));
const checks = (JSON.parse(await readFile(judgePath, "utf8")).calls as JudgedCheck[]);
const score = scoreReviewFlags(draft, checks);

const percent = (value: number | null) => value === null ? "n/a" : `${(value * 100).toFixed(0)}%`;
console.log(`Judge results: ${path.basename(judgePath)}`);
console.log(`Failures: ${score.failures}, pointing at an existing item: ${score.mappedFailures}`);
console.log(`Flag recall: ${percent(score.recall)} (${score.flaggedFailures}/${score.mappedFailures}); ` +
  `blocking: ${percent(score.blockingRecall)} (${score.blockingFlaggedFailures}/${score.mappedFailures})`);
console.log(`Caught by a blocking flag, of all failures: ${percent(score.blockingRecallOfAll)} ` +
  `(${score.blockingFlaggedFailures}/${score.failures}); unmapped failures count as not caught`);
console.log(`Flag precision on checked items: ${percent(score.precision)}; blocking: ${percent(score.blockingPrecision)}`);
console.log("Flags:", score.flagCounts);
for (const outcome of score.outcomes.filter(o => o.verdict === "fail"))
  console.log(`  ${outcome.flags.length ? "flagged  " : outcome.item ? "MISSED   " : "unmapped "} ${outcome.caseId} ${outcome.field}` +
    (outcome.flags.length ? ` <- ${[...new Set(outcome.flags.map(f => `${f.severity}:${f.code}`))].join(", ")}` : ""));
const output = path.join(run, `review-flag-score${values.draft ? `.${path.basename(values.draft, ".json")}` : ""}.json`);
await writeFile(output, JSON.stringify(score, null, 2));
console.log(`Wrote ${output}`);

/**
 * Free check (no model calls, no database): scores the recorded verdicts of one or more live runs against a gold file.
 *   npx tsx src/mastra/analysis/evaluation/score-gold.ts <gold.json> <run folder> [<run folder> ...]
 * A verdict counts as right when it equals "expected" or is listed in "accept". Debatable provisions are scored apart.
 * With several runs it also shows, per provision, whether the runs agree with each other (consistency).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface GoldProvision { citation: string; expected: string; accept?: string[]; debatable?: boolean; why?: string }
const [goldPath, ...runDirs] = process.argv.slice(2);
if (!goldPath || !runDirs.length) throw new Error("usage: score-gold.ts <gold.json> <run folder> [...]");
const gold = JSON.parse(readFileSync(goldPath, "utf8")) as { provisions: GoldProvision[] };

/** The last recorded, not superseded verdict per citation in a run's trace. */
function verdicts(dir: string): Map<string, string> {
  const rows = JSON.parse(readFileSync(join(dir, "trace.json"), "utf8")) as { ledger?: Record<string, unknown>[] }[];
  const out = new Map<string, string>();
  for (const row of rows) for (const e of row.ledger ?? []) {
    if (e.supersededBy || e.status === "superseded") continue;
    out.set(String(e.citationLabel), String(e.verdict));
  }
  return out;
}

const runs = runDirs.map(dir => ({ name: dir.replace(/[\\/]+$/, "").split(/[\\/]/).pop()!.slice(0, 24), got: verdicts(dir) }));
const pad = (s: string, n: number) => s.padEnd(n).slice(0, n);
console.log(`${pad("Provision", 20)}${pad("expected", 16)}${runs.map(r => pad(r.name, 26)).join("")}`);
const score = runs.map(() => ({ right: 0, total: 0, rightFirm: 0, firm: 0, missing: 0 }));
let consistent = 0;
for (const p of gold.provisions) {
  const ok = new Set([p.expected, ...(p.accept ?? [])]);
  const cells = runs.map((r, i) => {
    const v = r.got.get(p.citation);
    const s = score[i]!;
    if (!v) { s.missing++; return "-"; }
    s.total++; if (!p.debatable) s.firm++;
    if (ok.has(v)) { s.right++; if (!p.debatable) s.rightFirm++; return v; }
    return `${v} ✗`;
  });
  const seen = new Set(runs.map(r => r.got.get(p.citation)).filter(Boolean));
  if (seen.size <= 1) consistent++;
  console.log(`${pad(p.citation, 20)}${pad(p.expected + (p.debatable ? "*" : ""), 16)}${cells.map(c => pad(c, 26)).join("")}`);
}
console.log("\n* debatable. ✗ = outside the expected or accepted verdicts.");
runs.forEach((r, i) => {
  const s = score[i]!;
  console.log(`${r.name}: ${s.right}/${s.total} right (${s.rightFirm}/${s.firm} on firm provisions)${s.missing ? `, ${s.missing} not recorded` : ""}`);
});
if (runs.length > 1) console.log(`Same verdict in every run: ${consistent}/${gold.provisions.length} provisions`);

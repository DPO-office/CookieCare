/**
 * Free check (database reads only, no model calls): every provision of every published law is cited back the way a
 * model writes it, and must select only itself and what lies inside it.
 *   1. by its own KB label ("Article 28, 1.", "Section 1798.145(n)(2)(D)", "THE SCHEDULE, Row 5");
 *   2. by grammar alone, with the label match switched off (the path a rewritten citation takes).
 * Run: npx tsx src/mastra/analysis/evaluation/citation-audit.ts
 */
import { pool } from "../../../config/database.js";
import { KbRuleCatalog } from "../catalog.js";
import { citationCovers, matchCitation, parseCitation } from "../utils/citation.js";

const within = (inner: string[], outer: string[]) => outer.length <= inner.length && outer.every((e, i) => inner[i] === e);
const catalog = new KbRuleCatalog(pool);
const actor = "live-eval";
let failures = 0;
for (const law of await catalog.listRegimes(actor)) {
  const cards = await catalog.cards(actor, law.id);
  const labelled = cards.filter(c => c.citation.label);
  let wrongByLabel = 0, wrongByGrammar = 0, missedByGrammar = 0, unparsed = 0;
  const examples: string[] = [];
  for (const card of labelled) {
    const byLabel = matchCitation(card.citation.label, cards);
    if (!byLabel.includes(card) || byLabel.some(c => !within(c.citation.path, card.citation.path))) {
      wrongByLabel++;
      if (examples.length < 5) examples.push(`label  ${card.citation.label} -> ${byLabel.slice(0, 4).map(c => c.citation.label).join(" | ")}`);
    }
    const parsed = parseCitation(card.citation.label);
    if (!parsed.length) { unparsed++; continue; }
    const byGrammar = cards.filter(c => parsed.some(p => citationCovers(p, c.citation.path)));
    if (!byGrammar.includes(card)) missedByGrammar++;
    // Wrong = selects a card from a different top-level provision than the one cited.
    const top = (path: string[]) => path.find(e => /\d/.test(e)) ?? path[0];
    const stray = byGrammar.filter(c => top(c.citation.path) !== top(card.citation.path));
    if (stray.length) {
      wrongByGrammar++;
      if (examples.length < 5) examples.push(`grammar ${card.citation.label} -> also ${stray.slice(0, 3).map(c => c.citation.label).join(" | ")}`);
    }
  }
  failures += wrongByLabel + wrongByGrammar;
  console.log(`${law.id}: ${labelled.length} provisions | wrong by label ${wrongByLabel} | wrong by grammar ${wrongByGrammar} | ` +
    `grammar misses ${missedByGrammar} | not parseable ${unparsed}`);
  for (const e of examples) console.log(`    ${e}`);
}
await pool.end();
process.exit(failures ? 1 : 0);

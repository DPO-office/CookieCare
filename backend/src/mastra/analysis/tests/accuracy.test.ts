import assert from "node:assert/strict";
import { test } from "node:test";
import { ASSESSOR_PROMPT, VERIFIER_PROMPT } from "../prompts/assessor.js";
import { BriefSchema } from "../schemas/brief.js";
import type { RuleCard } from "../schemas/rule-card.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { assessWithReading } from "../utils/reading.js";
import { checklistOf, decideScope, MAX_BATCH_CHARS } from "../utils/scope.js";

const doc = buildDocument({ id: "d1", sessionId: "s", name: "agreement.pdf", order: 1,
  text: "1. Services\nThe supplier hosts the platform.\n2. Staff\nAll staff are bound by a commitment of confidentiality.\n" });

function card(id: string, label: string, text: string): RuleCard {
  return { id, regimeId: "law", regimeName: "A Law", source: "law", title: label, text, parentText: null,
    citation: { label, path: [label.split("(")[0]!, ...[...label.matchAll(/\(([^)]+)\)/g)].map(m => `(${m[1]})`)] },
    definitions: [], linked: [], relations: [], checklist: [], traps: [], positions: null,
    tags: { addressees: [], documentTypes: [], checkable: null, triggers: null } } as unknown as RuleCard;
}
const ids = (prompt: string) => [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);
const staffBlock = (prompt: string) => /\[(b\d+)[^\]]*\] All staff/.exec(prompt)?.[1] ?? "b1";

test("an item answered with no reasoning is asked again in a smaller batch before it can become needs review", async () => {
  const rules = [card("r1", "Rule 1", "Staff must be bound to confidentiality."), card("r2", "Rule 2", "Staff must be trained.")];
  const prompts: string[] = [];
  const call: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: [] }) };
    prompts.push(prompt);
    const first = prompts.length === 1;
    return { inputTokens: 10, outputTokens: 5, text: JSON.stringify({ elements: ids(prompt).map(id => first
      ? { elementId: id, status: "met", quotes: [], reasoning: "" }
      : { elementId: id, status: "met", reasoning: "Clause 2 binds all staff.", asks: "content",
        quotes: [{ blockId: staffBlock(prompt), text: "All staff are bound by a commitment of confidentiality." }] }) }) };
  };
  const result = await assessWithReading({ call, cards: rules, subject: doc, references: [], unavailable: [], evidence: new Map() });
  assert.equal(prompts.length, 3, "one first call, then the two rules again in halves");
  assert.deepEqual(prompts.slice(1).map(p => ids(p).length), [1, 1]);
  assert.ok(result.elements.every(e => e.status === "met" && !e.blank), "the retried answers replace the empty ones");
  assert.equal(result.usage.calls, 3);
});

test("a shortfall on a requirement that asks nothing of the document goes to the second check", async () => {
  const rules = [card("opt", "Rule 5", "A party may adhere to an approved code of conduct."), card("c", "Rule 6", "Staff must be bound to confidentiality.")];
  const verified: string[][] = [];
  const call: ModelCall = async ({ system, prompt }) => {
    if (system === VERIFIER_PROMPT) {
      const inFindings = ids(prompt.slice(prompt.indexOf("# First lawyer's findings")));
      verified.push([...prompt.matchAll(/^- \[([^\]]+)\] status/gm)].map(m => m[1]!));
      return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: inFindings.length ? [] : verified.at(-1)!.map(id =>
        ({ elementId: id, agree: false, status: "not_applicable", quotes: [], note: "An option not taken is not a shortfall." })) }) };
    }
    return { inputTokens: 10, outputTokens: 5, text: JSON.stringify({ elements: ids(prompt).map(id => id.startsWith("opt")
      ? { elementId: id, status: "partial", asks: "option", reasoning: "No code of conduct is mentioned.",
        quotes: [{ blockId: staffBlock(prompt), text: "All staff are bound" }] }
      : { elementId: id, status: "met", asks: "content", reasoning: "Clause 2.",
        quotes: [{ blockId: staffBlock(prompt), text: "All staff are bound by a commitment of confidentiality." }] }) }) };
  };
  const result = await assessWithReading({ call, cards: rules, subject: doc, references: [], unavailable: [], evidence: new Map(), verify: true });
  assert.deepEqual(verified, [[checklistOf(rules[0]!)[0]!.id]], "only the option item is second-checked; the met content item is not");
  const option = result.elements.find(e => e.elementId.startsWith("opt"))!;
  assert.equal(option.status, "needs_review", "the two readings disagree, so it is shown as needs review, never as a shortfall");
  assert.equal(option.asks, "option");
});

test("batches close on length as well as count, so long provisions are not packed eight to a call", () => {
  const long = "x".repeat(Math.ceil(MAX_BATCH_CHARS / 3));
  const rules = Array.from({ length: 8 }, (_, i) => card(`p${i + 1}`, `Article 9(${i + 1})`, long));
  const brief = BriefSchema.parse({ verbatim: "x", documents: [{ docId: "d1" }], regimes: [{ id: "law" }], scope: { mode: "explicit", include: ["Article 9"] } });
  const d = decideScope({ regimeId: "law", cards: rules, proposed: [], brief, documentTypes: [] });
  const sizes = [...d.items.reduce((m, i) => m.set(i.batchKey, (m.get(i.batchKey) ?? 0) + 1), new Map<string, number>()).values()];
  assert.equal(d.items.length, 8);
  assert.ok(sizes.every(n => n <= 3), `batches of at most 3 long rules, got ${sizes.join(", ")}`);
  const short = Array.from({ length: 8 }, (_, i) => card(`s${i + 1}`, `Article 9(${i + 1})`, "short"));
  const e = decideScope({ regimeId: "law", cards: short, proposed: [], brief, documentTypes: [] });
  assert.equal(new Set(e.items.map(i => i.batchKey)).size, 1, "short rules still share one batch");
});

test("the assessor is told what a requirement can ask of a document, in words tied to no law", () => {
  for (const kind of ["content", "option", "by_law", "authority", "party_duty"]) assert.match(ASSESSOR_PROMPT, new RegExp(`- ${kind}:`));
  assert.match(VERIFIER_PROMPT, /only something the\s+document itself must contain can be not_met/);
});

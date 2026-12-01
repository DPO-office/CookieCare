import assert from "node:assert/strict";
import { test } from "node:test";
import { gdprArticle28Groups } from "../evaluation/gdpr-art28-cards.js";
import { LOCATOR_PROMPT } from "../prompts/locator.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { assessWithReading, locate, locatorItems, missedBlocks } from "../utils/reading.js";
import type { LocatedEvidence } from "../utils/reading.js";

// Rules 28(3)(a) (items B1–B3) and 28(3)(b) (item C1).
const cards = gdprArticle28Groups().flatMap(g => g.cards).filter(c => ["Article 28(3)(a)", "Article 28(3)(b)"].includes(c.citation.label));
const LIMITS = { fullReadingTokens: 300, windowTokens: 250 };

function longDpa(confidentiality: string | null): string {
  const clauses = Array.from({ length: 24 }, (_, i) => `${i + 1}. Clause ${i + 1}\nThe supplier delivers the hosting service in line ` +
    `with the service levels and the support hours agreed for module ${i + 1}, and reports on uptime each month.`);
  clauses[2] = "3. Instructions\nThe Processor processes Personal Data only on documented instructions from the Customer.";
  if (confidentiality) clauses[19] = `20. Staff\n${confidentiality}`;
  return clauses.join("\n");
}

/** Blocks as rendered: "[id pN] text", possibly over several lines, until the next block or the end of the document. */
function blockLines(prompt: string) {
  const out: { id: string; text: string }[] = [];
  for (const line of prompt.split("\n")) {
    const start = /^\[([^\]\s]+)[^\]]*\] (.*)$/.exec(line);
    if (start) out.push({ id: start[1]!, text: start[2]! });
    else if (out.length && !line.startsWith("</document>") && !line.startsWith("#")) out.at(-1)!.text += `\n${line}`;
  }
  return out;
}
const itemIds = (prompt: string) => [...prompt.matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]!);

/** Fake models. Locator: points B1 at the instructions block. Assessor: B1 met; C1 met only if the staff clause is shown. */
function fakes(options: { failWindow?: number } = {}) {
  const calls = { locator: 0, assessor: [] as string[] };
  const call: ModelCall = async ({ system, prompt }) => {
    if (system === LOCATOR_PROMPT) {
      calls.locator++;
      const window = Number(/# Excerpt (\d+) of/.exec(prompt)![1]) - 1;
      if (window === options.failWindow) throw new Error("model timeout");
      const hit = blockLines(prompt).find(b => b.text.includes("documented instructions"));
      return { inputTokens: 50, outputTokens: 10, text: JSON.stringify({ items: itemIds(prompt).map(id =>
        ({ itemId: id, blockIds: id === "B1" && hit ? [hit.id] : [] })) }) };
    }
    calls.assessor.push(prompt);
    const blocks = blockLines(prompt);
    const instr = blocks.find(b => b.text.includes("documented instructions"));
    const staff = blocks.find(b => b.text.includes("commitment of confidentiality"));
    return { inputTokens: 100, outputTokens: 20, text: JSON.stringify({ elements: itemIds(prompt).map(id =>
      id === "B1" && instr ? { elementId: id, status: "met", reasoning: "Stated.", quotes: [{ blockId: instr.id, text: "only on documented instructions" }] }
      : id === "C1" && staff ? { elementId: id, status: "met", reasoning: "Stated.", quotes: [{ blockId: staff.id, text: "bound by a commitment of confidentiality" }] }
      : { elementId: id, status: "not_met", reasoning: "Not found.", quotes: [] }) }) };
  };
  return { call, calls };
}

async function located(doc: ReturnType<typeof buildDocument>, call: ModelCall) {
  const evidence: LocatedEvidence = { items: new Map(), failedWindows: new Map() };
  const usage = await locate(call, doc, locatorItems(cards), evidence);
  return { evidence: new Map([[doc.id, evidence]]), usage };
}

test("long documents: one Locator call per window for all items; the Assessor reads an excerpt, not the whole text", async () => {
  const doc = buildDocument({ id: "d1", sessionId: "s", name: "long.pdf", order: 1, text: longDpa(null), limits: LIMITS });
  assert.equal(doc.readingMode, "windowed");
  assert.ok(doc.windows.length >= 3);
  const { call, calls } = fakes();
  const { evidence, usage } = await located(doc, call);
  assert.equal(calls.locator, doc.windows.length, "one call per window, whatever the number of rules");
  assert.equal(usage.calls, doc.windows.length);
  // Locating again for the same items costs nothing.
  await locate(call, doc, locatorItems(cards), evidence.get("d1")!);
  assert.equal(calls.locator, doc.windows.length);

  const result = await assessWithReading({ call, cards, subject: doc, references: [], unavailable: [], evidence });
  const prompt = calls.assessor[0]!;
  assert.match(prompt, /# Document \(excerpts\)/);
  assert.match(prompt, /documented instructions/);
  assert.doesNotMatch(prompt, /module 12,/, "far-away clauses are not sent");
  assert.equal(result.elements.find(e => e.elementId === "B1")!.status, "met");
});

test("guard: a not_met in a long document gets a second look at word-search hits the Locator missed", async () => {
  const doc = buildDocument({ id: "d1", sessionId: "s", name: "long.pdf", order: 1, limits: LIMITS,
    text: longDpa("Everyone given access is bound by a commitment of confidentiality.") });
  const { call, calls } = fakes();
  const { evidence } = await located(doc, call);
  assert.ok(!calls.assessor.length);
  const result = await assessWithReading({ call, cards, subject: doc, references: [], unavailable: [], evidence });
  assert.equal(result.secondLook, true);
  assert.equal(calls.assessor.length, 2);
  assert.doesNotMatch(calls.assessor[0]!, /commitment of confidentiality/, "the Locator missed the staff clause");
  assert.match(calls.assessor[1]!, /commitment of confidentiality/, "the second look shows it");
  assert.equal(result.elements.find(e => e.elementId === "C1")!.status, "met");
  assert.equal(result.elements.find(e => e.elementId === "B1")!.status, "met", "items that were not gaps keep their first answer");
});

test("guard: when part of a long document could not be searched, not_met becomes needs_review", async () => {
  const doc = buildDocument({ id: "d1", sessionId: "s", name: "long.pdf", order: 1, text: longDpa(null), limits: LIMITS });
  const { call } = fakes({ failWindow: doc.windows.length - 1 });
  const { evidence } = await located(doc, call);
  assert.deepEqual(evidence.get("d1")!.failedWindows.get("C1"), [doc.windows.length - 1]);
  const result = await assessWithReading({ call, cards, subject: doc, references: [], unavailable: [], evidence });
  const c1 = result.elements.find(e => e.elementId === "C1")!;
  assert.equal(c1.status, "needs_review");
  assert.match(c1.reasoning, /could not be searched/);
});

test("word search counts only distinctive words: common contract words never pull in blocks", () => {
  const doc = buildDocument({ id: "d1", sessionId: "s", name: "long.pdf", order: 1, limits: LIMITS,
    text: longDpa("Everyone given access is bound by a commitment of confidentiality.") });
  const hits = missedBlocks(doc, "Persons authorised to process the data are committed to confidentiality", new Set());
  const texts = hits.map(id => doc.text.slice(doc.blocks.find(b => b.id === id)!.start, doc.blocks.find(b => b.id === id)!.end));
  assert.ok(texts.some(t => t.includes("commitment of confidentiality")), "the staff clause is found");
  assert.ok(texts.every(t => !t.includes("hosting service")), "no filler clause is pulled in");
  assert.deepEqual(missedBlocks(doc, "The supplier delivers the hosting service", new Set()), [], "words in most blocks are not distinctive");
});

test("reference documents: quotes from them are checked against their own text, and unavailable links are disclosed", async () => {
  const doc = buildDocument({ id: "d1", sessionId: "s", name: "dpa.pdf", order: 1,
    text: "1. Processing\nThe Processor processes Personal Data only on documented instructions from the Customer." });
  const ref = buildDocument({ id: "link-abc", sessionId: "s", name: "Linked: vendor.example.com/staff", order: 2,
    text: "1. Staff\nEveryone given access is bound by a commitment of confidentiality.",
    fetched: { url: "https://vendor.example.com/staff", finalUrl: "https://vendor.example.com/staff", fetchedAt: "2026-11-30T10:00:00Z",
      sha256: "a".repeat(64), contentType: "text/html", linkedFrom: "d1" } });
  const prompts: string[] = [];
  const call: ModelCall = async ({ prompt }) => {
    prompts.push(prompt);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: itemIds(prompt).map(id => id === "C1"
      ? { elementId: id, status: "met", reasoning: "In the linked policy.", quotes: [{ blockId: "link-abc:b1", text: "bound by a commitment of confidentiality" }] }
      : id === "B1" ? { elementId: id, status: "met", reasoning: "x", quotes: [{ blockId: "link-abc:b1", text: "words that are nowhere at all in any doc" }] }
      : { elementId: id, status: "not_met", reasoning: "x", quotes: [] }) }) };
  };
  const result = await assessWithReading({ call, cards, subject: doc, references: [ref], evidence: new Map(),
    unavailable: [{ url: "https://vendor.example.com/subprocessors", reason: "the server answered HTTP 404" }] });
  assert.match(prompts[0]!, /\[link-abc:b1\] 1\. Staff\nEveryone given access/);
  assert.match(prompts[0]!, /Fetched from https:\/\/vendor\.example\.com\/staff on 2026-11-30/);
  assert.match(prompts[0]!, /could not be retrieved[\s\S]*subprocessors \(the server answered HTTP 404\)/);
  const c1 = result.elements.find(e => e.elementId === "C1")!;
  assert.equal(c1.status, "met");
  assert.equal(c1.quotes[0]!.docId, "link-abc");
  assert.equal(result.elements.find(e => e.elementId === "B1")!.status, "needs_review", "an invented quote never stands");
});

test("a batch whose evidence does not fit one pack is split, so each part reads its clauses whole", async () => {
  const pad = (s: string) => `${s} ${"It applies to every environment and every copy, including backups, logs and test systems. ".repeat(6)}`;
  const text = longDpa(pad("Everyone given access is bound by a commitment of confidentiality."))
    .replace("only on documented instructions from the Customer.", pad("only on documented instructions from the Customer."));
  const doc = buildDocument({ id: "d1", sessionId: "s", name: "long.pdf", order: 1, text, limits: { fullReadingTokens: 300, windowTokens: 400 } });
  const prompts: string[] = [];
  const call: ModelCall = async ({ system, prompt }) => {
    const blocks = blockLines(prompt);
    const instr = blocks.find(b => b.text.includes("documented instructions"));
    const staff = blocks.find(b => b.text.includes("commitment of confidentiality"));
    if (system === LOCATOR_PROMPT) return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ items: itemIds(prompt).map(id =>
      ({ itemId: id, blockIds: id.startsWith("B") && instr ? [instr.id] : id === "C1" && staff ? [staff.id] : [] })) }) };
    prompts.push(prompt);
    return { inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: itemIds(prompt).map(id =>
      id === "B1" && instr ? { elementId: id, status: "met", reasoning: "x", quotes: [{ blockId: instr.id, text: "only on documented instructions" }] }
      : id === "C1" && staff ? { elementId: id, status: "met", reasoning: "x", quotes: [{ blockId: staff.id, text: "bound by a commitment of confidentiality" }] }
      : { elementId: id, status: /NOT shown/.test(prompt) ? "needs_review" : "not_met", reasoning: "x", quotes: [] }) }) };
  };
  const { evidence } = await located(doc, call);
  const previous = process.env.ANALYSIS_PACK_CHARACTERS;
  process.env.ANALYSIS_PACK_CHARACTERS = "900"; // room for one padded clause, not two
  try {
    const result = await assessWithReading({ call, cards, subject: doc, references: [], unavailable: [], evidence });
    assert.equal(result.parts, 2, "28(3)(a) and 28(3)(b) are assessed separately");
    assert.ok(prompts.every(p => !/NOT shown/.test(p)), "no part is told material is missing");
    assert.match(prompts[0]!, /documented instructions/);
    assert.doesNotMatch(prompts[0]!, /commitment of confidentiality/);
    assert.match(prompts[1]!, /commitment of confidentiality/);
    assert.deepEqual(result.elements.map(e => e.elementId), ["B1", "B2", "B3", "C1"], "answers keep the batch's item order");
    assert.equal(result.elements.find(e => e.elementId === "B1")!.status, "met");
    assert.equal(result.elements.find(e => e.elementId === "C1")!.status, "met");

    // One rule whose own evidence does not fit cannot be split: it is assessed once, told what is missing.
    prompts.length = 0;
    process.env.ANALYSIS_PACK_CHARACTERS = "300";
    const single = await assessWithReading({ call, cards: cards.slice(1), subject: doc, references: [], unavailable: [], evidence });
    assert.equal(single.parts, 1);
    assert.equal(prompts.length, 1);
  } finally {
    if (previous === undefined) delete process.env.ANALYSIS_PACK_CHARACTERS; else process.env.ANALYSIS_PACK_CHARACTERS = previous;
  }
});

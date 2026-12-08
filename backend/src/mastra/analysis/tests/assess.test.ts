import assert from "node:assert/strict";
import { test } from "node:test";
import { assessGroup, verifyGroup } from "../utils/assess.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import { gdprArticle28Groups } from "../evaluation/gdpr-art28-cards.js";

const doc = buildDocument({ id: "d", sessionId: "s", name: "dpa", order: 1, text: `1. Confidentiality
1.1 Processor shall ensure that its personnel are subject to obligations of confidentiality.
2. Security
2.1 Processor will implement technical and organisational measures as described in Appendix 2.
` });
const block = (prefix: string) => doc.blocks.find(b => doc.text.slice(b.start, b.end).startsWith(prefix))!.id;
const group = gdprArticle28Groups().find(g => g.id === "G3-confidentiality-security")!;

test("Article 28 groups are built from the official text with every checklist item", () => {
  const groups = gdprArticle28Groups();
  assert.equal(groups.length, 6);
  assert.equal(groups.flatMap(g => g.cards.flatMap(c => c.checklist)).length, 22);
  const a = groups[1]!.cards[0]!;
  assert.match(a.text, /^\(a\) processes the personal data only on documented instructions/);
  assert.match(a.parentText!, /That contract or other legal act shall stipulate/);
  assert.doesNotMatch(groups.map(g => g.cards.map(c => c.text).join(" ")).join(" "), /Official Journal/);
});

test("an invented quote is dropped and a 'met' with no real quote becomes needs_review", async () => {
  const fake: ModelCall = async () => ({ inputTokens: 100, outputTokens: 50, text: "```json\n" + JSON.stringify({ elements: [
    { elementId: "C1", status: "met", reasoning: "Personnel are bound.",
      quotes: [{ blockId: block("1.1"), text: "personnel are subject to obligations of confidentiality" }] },
    { elementId: "C2", status: "met", reasoning: "Security is promised.",
      quotes: [{ blockId: block("2.1"), text: "Processor shall encrypt all data with AES-256" }] },
  ] }) + "\n```" });
  const { elements } = await assessGroup(fake, group.cards, doc);
  assert.equal(elements.find(e => e.elementId === "C1")!.status, "met");
  const c2 = elements.find(e => e.elementId === "C2")!;
  assert.equal(c2.status, "needs_review");
  assert.deepEqual(c2.rejectedQuotes, ["Processor shall encrypt all data with AES-256"]);

  const verifier: ModelCall = async () => ({ inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: [
    { elementId: "C1", agree: true, status: "met", note: "ok", quotes: [{ blockId: block("1.1"), text: "obligations of confidentiality" }] },
    { elementId: "C2", agree: false, status: "partial", note: "Measures only by reference to an appendix not provided.",
      quotes: [{ blockId: block("2.1"), text: "technical and organisational measures as described in Appendix 2" }] },
  ] }) });
  const verified = await verifyGroup(verifier, group.cards, doc, elements);
  assert.deepEqual(verified.elements.map(e => [e.elementId, e.status, e.agree]), [["C1", "met", true], ["C2", "partial", false]]);
});

test("an item the model skips is needs_review, never silently met", async () => {
  const fake: ModelCall = async () => ({ inputTokens: 1, outputTokens: 1, text: JSON.stringify({ elements: [] }) });
  const { elements } = await assessGroup(fake, group.cards, doc);
  assert.deepEqual(elements.map(e => e.status), ["needs_review", "needs_review"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryRuleCatalog, SessionRuleCatalog } from "../catalog.js";
import { PlaybookExtractionSchema } from "../schemas/playbook.js";
import { buildDocument } from "../utils/build-document.js";
import { playbookToCards } from "../utils/playbook.js";

const PLAYBOOK = `DPA NEGOTIATION PLAYBOOK

1. Sub-processors
1.1 Preferred: the vendor must obtain our prior written approval for each new sub-processor.
1.2 Fallback: 30 days' prior notice with a right to object.
1.3 Never accept: general authorisation with no notice.

2. Audit
2.1 We require on-site audit rights at least once a year.
`;

test("playbook positions become rule cards only when their quotes are found in the playbook", () => {
  const doc = buildDocument({ id: "pb1", sessionId: "s1", name: "playbook.docx", order: 1, text: PLAYBOOK });
  const block = (prefix: string) => doc.blocks.find(b => doc.text.slice(b.start, b.end).startsWith(prefix))!.id;
  const extraction = PlaybookExtractionSchema.parse({
    title: "DPA Negotiation Playbook", appliesTo: ["DPA"],
    positions: [
      { topic: "Sub-processor approval", preferred: "Prior written approval for each new sub-processor",
        fallback: "30 days' notice with a right to object", unacceptable: "General authorisation with no notice",
        quotes: [{ blockId: block("1.1"), text: "must obtain our prior written approval for each new sub-processor" },
          { blockId: block("1.2"), text: "30 days' prior notice with a right to object" }],
        checklist: ["Approval is prior and written", "Applies to each new sub-processor"] },
      { topic: "Audit", preferred: "Annual on-site audit", fallback: null, unacceptable: null,
        quotes: [{ blockId: block("2.1"), text: "on-site audit rights at least once a year" }] },
      { topic: "Liability cap", preferred: "Unlimited liability for data breaches", fallback: null, unacceptable: null,
        quotes: [{ blockId: block("2.1"), text: "unlimited liability for any data breach" }] },
    ],
  });
  const { regime, cards, rejected } = playbookToCards(doc, extraction);
  assert.equal(regime.id, "playbook:pb1");
  assert.deepEqual(cards.map(c => c.id), ["playbook:pb1:sub-processor-approval", "playbook:pb1:audit"]);
  assert.deepEqual(rejected, [{ topic: "Liability cap", reason: "None of its quotes appear in the playbook" }]);
  const sub = cards[0]!;
  assert.equal(sub.citation.label, "DPA Negotiation Playbook 1.1");
  assert.equal(sub.positions?.fallback, "30 days' notice with a right to object");
  assert.equal(sub.checklist.length, 2);
  assert.match(sub.text, /prior written approval/);
  assert.equal(sub.reviewStatus, "playbook");
  assert.equal(doc.text.slice(sub.provenance.playbookQuote!.start, sub.provenance.playbookQuote!.end),
    "must obtain our prior written approval for each new sub-processor");
});

test("session catalog serves playbook cards beside the law", async () => {
  const law = new InMemoryRuleCatalog([{ id: "gdpr", name: "GDPR", shortName: "GDPR", jurisdiction: "EU", publicationId: "p",
    ruleCount: 0, taggedRuleCount: 0, checklistRuleCount: 0 }], { gdpr: [] });
  const session = new SessionRuleCatalog(law);
  const doc = buildDocument({ id: "pb2", sessionId: "s1", name: "pb", order: 1, text: PLAYBOOK });
  const { regime, cards } = playbookToCards(doc, { title: null, appliesTo: [], positions: [{ topic: "Audit",
    preferred: "Annual audit", fallback: null, unacceptable: null, checklist: [], relatedLaw: [],
    quotes: [{ blockId: "b1", text: "on-site audit rights at least once a year" }] }] });
  session.addPlaybook(regime, cards);
  assert.deepEqual((await session.listRegimes("alice")).map(r => r.id), ["gdpr", "playbook:pb2"]);
  assert.equal((await session.cards("alice", "playbook:pb2")).length, 1);
  assert.deepEqual(await session.cards("alice", "gdpr"), []);
});

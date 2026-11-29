import assert from "node:assert/strict";
import { test } from "node:test";
import { SharedKbRetriever, type PublishedEntry } from "../retrieval/shared-retriever.js";

test("shared retrieval combines searches while fencing every linked record", async () => {
  const entry = (id: string, sourceVersionId: string, dependencyEntryIds: string[] = []): PublishedEntry => ({
    id, indexVersion: "index-1", sourceVersionId, purpose: "legal_passage",
    recordKind: "provision", recordId: id, recordRevision: 1, text: id,
    citation: `Rule ${id}`, dependencyEntryIds,
  });
  const entries = [entry("rule", "allowed", ["schedule", "hidden"]),
    entry("schedule", "allowed", ["rule"]), entry("hidden", "private")];
  const retriever = new SharedKbRetriever({
    scope: async () => ({ publicationId: "pub", indexVersion: "index-1",
      allowedSourceVersionIds: ["allowed"], approvedRecordKeys: ["provision:rule:1", "provision:schedule:1"] }),
    exactCitation: async () => [{ entryId: "rule" }],
    lexical: async () => [{ entryId: "hidden" }, { entryId: "rule" }],
    dense: async () => [{ entryId: "schedule" }],
    loadEntries: async ids => entries.filter(entry => ids.includes(entry.id)),
  });
  const result = await retriever.retrieve("alice", "pub", "Rule 8", "legal_passage");
  assert.deepEqual(result.entries.map(item => item.id), ["rule", "schedule"]);
  assert.equal(result.incompleteContext, true);
  assert.equal(result.publicationId, "pub");
});

test("support search retrieves an incoming exception with no graph edge and respects budgets", async () => {
  const entries: PublishedEntry[] = ["rule", "exception", "private"].map(id => ({
    id, indexVersion: "v1", sourceVersionId: id === "private" ? "hidden" : "allowed",
    purpose: "legal_passage", recordKind: "provision", recordId: id, recordRevision: 1,
    text: id === "rule" ? "Article 6. General duty." : "Article 9. Article 6 does not apply in the stated circumstances.",
    citation: id === "rule" ? "Article 6" : "Article 9", dependencyEntryIds: [],
  }));
  const retriever = new SharedKbRetriever({
    scope: async () => ({ publicationId: "pub", indexVersion: "v1", allowedSourceVersionIds: ["allowed"],
      approvedRecordKeys: ["provision:rule:1", "provision:exception:1", "provision:private:1"] }),
    exactCitation: async () => [{ entryId: "rule" }],
    lexical: async query => query === "Article 6" ? [{ entryId: "exception" }, { entryId: "private" }] : [],
    dense: async () => [],
    loadEntries: async ids => entries.filter(e => ids.includes(e.id)),
  });
  const result = await retriever.retrieve("alice", "pub", "What is the general duty?", "legal_passage", 1);
  assert.deepEqual(result.entries.map(e => e.id), ["rule", "exception"]);
  assert.equal(result.incompleteContext, true);
  const limited = await retriever.retrieve("alice", "pub", "What is the general duty?", "legal_passage", 1,
    { maxEntries: 1, maxCharacters: 100 });
  assert.equal(limited.entries.length, 1);
  assert.equal(limited.incompleteContext, true);
});

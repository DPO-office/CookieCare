import assert from "node:assert/strict";
import { test } from "node:test";
import type { DraftProvision, ReconstructionDraft } from "../extraction/reconstruct.js";
import { flagReview } from "../extraction/review-flags.js";
import type { SourceMap } from "../extraction/source-map.js";

const text = "TITLE 1. Privacy\n100. Duties\n(a) One.\n(1) Sub.\n(Amended 2020.)";
const at = (part: string) => text.indexOf(part);
const span = (part: string, itemRef: string) => ({ start: at(part), end: at(part) + part.length, itemRef });
const map = { text, textHash: "h", spans: [span("TITLE 1. Privacy", "#/texts/0"), span("100. Duties", "#/texts/1"),
  span("(a) One.", "#/texts/2"), span("(1) Sub.", "#/texts/3"), span("(Amended 2020.)", "#/texts/4")] } as unknown as SourceMap;
const provision = (id: string, kind: string, address: string[], part: string, parentId: string | null = null) => ({
  id, kind, address, parentId, canonicalCitation: address.join(" "), label: null, text: part, start: at(part),
  end: at(part) + part.length, ownRanges: [{ start: at(part), end: at(part) + part.length }] }) as unknown as DraftProvision;
const draft = (warnings: string[] = []) => ({ status: "candidate_ready", relationships: [], unresolvedText: [], warnings,
  provisions: [provision("title", "title", ["Title 1"], "TITLE 1. Privacy"),
    provision("s100", "section", ["Section 100"], "100. Duties"),
    provision("a", "subdivision", ["Section 100", "(a)"], "(a) One.", "s100"),
    provision("a1", "paragraph", ["Section 100", "(a)", "(1)"], "(1) Sub.")] }) as unknown as ReconstructionDraft;
const codes = (result: ReconstructionDraft, id: string) =>
  result.provisions.find(p => p.id === id)!.reviewFlags!.map(flag => `${flag.severity}:${flag.code}`);

test("a provision outside the heading printed before it, or without its parent, blocks", () => {
  const result = flagReview(map, draft());
  assert.deepEqual(codes(result, "s100"), ["blocking:outside_heading"], "Section 100 is printed after Title 1 but sits at the top");
  assert.deepEqual(codes(result, "a1"), ["blocking:missing_parent", "blocking:outside_heading"]);
  assert.deepEqual(codes(result, "a"), [], "a placed sub-item is fine");
  assert.deepEqual(codes(result, "title"), []);
  assert.equal(result.status, "needs_review");
});

test("no warning is dropped: unknown units go to their ancestor, block notes to the block's neighbour, unknown checks block", () => {
  const result = flagReview(map, draft([
    `outline_review: out_of_order: ["Section 100","(b)"] starts at 2, not after the previous unit`,
    "Unreferenced Docling item retained: #/texts/4",
    "a_check_added_later: something looked wrong",
    "inferred_number: [\"Section 100\"] shows only \"100\"",
  ]));
  assert.ok(codes(result, "s100").includes("blocking:out_of_order"), "the missing (b) is reported on Section 100");
  assert.ok(codes(result, "s100").includes("advisory:inferred_number"));
  assert.ok(codes(result, "a1").includes("blocking:unclassified_warning"), "the unowned note block lands on the provision before it");
  assert.ok(codes(result, "title").includes("blocking:a_check_added_later"), "an unknown check blocks on the document start");
});

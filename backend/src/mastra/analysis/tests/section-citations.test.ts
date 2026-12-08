import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDocument } from "../utils/build-document.js";
import { attachCitedSectionPassages, resolveSectionCitation } from "../utils/section-citations.js";

describe("section citations", () => {
  const msaText = [
    "MASTER SERVICES AGREEMENT",
    "",
    "19.0 LIMITATION OF LIABILITY",
    "19.1 Neither party shall be liable for indirect or consequential damages.",
    "19.2 Total aggregate liability shall not exceed the fees paid in the prior twelve (12) months.",
    "",
    "21.0 INDEMNIFICATION",
    "21.1 Broadcore shall indemnify, defend, and hold harmless Customer from third-party IP claims.",
    "21.2 Customer shall promptly notify Broadcore in writing of any indemnified claim.",
    "",
    "23.0 CONFIDENTIALITY",
    "Each party shall maintain Confidential Information in strict confidence for five (5) years.",
    "",
    "APPENDIX A - DATA PROCESSING ADDENDUM",
    "3.4 Processor shall notify Controller within 48 hours of becoming aware of a Personal Data Breach.",
  ].join("\n");

  const playbookText = [
    "RDUK NEGOTIATION PLAYBOOK",
    "",
    "21.1 Fallback position: cap indemnity at 2x annual fees.",
  ].join("\n");

  const msaDoc = buildDocument({
    id: "doc_msa",
    sessionId: "sess_1",
    name: "MSA - 2.pdf",
    text: msaText,
    order: 1,
    pageBreaks: [0, msaText.indexOf("21.0"), msaText.indexOf("APPENDIX A")],
  });

  const playbookDoc = {
    ...buildDocument({
      id: "doc_pb",
      sessionId: "sess_1",
      name: "RDUK Playbook.pdf",
      text: playbookText,
      order: 0,
    }),
    profile: {
      documentType: "negotiation playbook",
      title: "RDUK Negotiation Playbook",
      summary: "Internal playbook positions.",
      parties: [],
      governingLaw: null,
      regimeSignals: [],
      activities: [],
      externalReferences: [],
      language: "en",
      isPlaybook: true,
    },
  };

  it("resolves §21.1, §23, and Appendix A, 3.4 with exact byte offsets from the subject contract before the playbook", () => {
    const c21 = resolveSectionCitation([playbookDoc, msaDoc], "§21.1", playbookDoc.id);
    assert.ok(c21, "expected §21.1 to resolve");
    assert.equal(c21.docId, "doc_msa");
    assert.equal(msaDoc.text.slice(c21.start, c21.end), c21.text);
    assert.match(c21.text, /Broadcore shall indemnify/);

    const c23 = resolveSectionCitation([playbookDoc, msaDoc], "§23", playbookDoc.id);
    assert.ok(c23, "expected §23 to resolve");
    assert.equal(c23.docId, "doc_msa");
    assert.equal(msaDoc.text.slice(c23.start, c23.end), c23.text);
    assert.match(c23.text, /CONFIDENTIALITY/);

    const cApp = resolveSectionCitation([playbookDoc, msaDoc], "Appendix A, 3.4, p. 3", playbookDoc.id);
    assert.ok(cApp, "expected Appendix A, 3.4 to resolve");
    assert.equal(cApp.docId, "doc_msa");
    assert.equal(msaDoc.text.slice(cApp.start, cApp.end), cApp.text);
    assert.match(cApp.text, /Personal Data Breach/);
    assert.match(cApp.where, /Appendix A/i);
  });

  it("attaches all cited clauses from a response while skipping fenced code blocks and deduplicating existing citations", () => {
    const response = [
      "Key risks:",
      "- Broad indemnity (§21.1) and notice (§21.2) — see also §§19.1–19.2.",
      "- Confidentiality (§23) and breach notice (Appendix A, 3.4).",
      "",
      "```json",
      '{ "ignored": "Section 99.9" }',
      "```",
    ].join("\n");

    const existing = resolveSectionCitation([msaDoc], "§21.1")!;
    const attached = attachCitedSectionPassages(response, [existing], [playbookDoc, msaDoc], playbookDoc.id);

    assert.ok(attached.length >= 5, `expected at least 5 attached citations, got ${attached.length}`);
    // Existing citation is preserved first without duplication
    assert.equal(attached[0]!.id, existing.id);
    const matching21 = attached.filter(c => c.start === existing.start && c.end === existing.end);
    assert.equal(matching21.length, 1);

    // Every attached citation is byte-exact against its document
    for (const c of attached) {
      assert.equal(msaDoc.text.slice(c.start, c.end), c.text);
    }
  });
});

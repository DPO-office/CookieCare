import assert from "node:assert/strict";
import { test } from "node:test";
import JSZip from "jszip";
import { InMemoryRuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { SkillService } from "../skills/user/service.js";
import { InMemorySkillStore } from "../skills/user/store.js";
import { InMemoryAnalysisStore } from "../storage.js";
import type { ModelCall } from "../utils/assess.js";
import { buildDocument } from "../utils/build-document.js";
import type { Redline } from "../utils/redline.js";
import { acceptRedlines, applyRedlines, editorSuggestion, renderDocx, renderHtml, renderMarkdown, verifyProposal } from "../utils/redline.js";
import { scriptedModel, textStep, toolStep } from "./helpers.js";

const TEXT = "1. Term\n1.1 Either party may end this agreement on 30 days' notice.\n2. Liability\n2.1 Liability is unlimited.\n" +
  "2.2 Each party may end this agreement on 30 days' notice if the other breaches.\n";
const doc = buildDocument({ id: "d1", sessionId: "s", name: "agreement.pdf", order: 1, text: TEXT });
const errorOf = (r: ReturnType<typeof verifyProposal>) => "error" in r ? r.error : "";
const make = (over: Partial<Redline>, change: Pick<Redline, "kind" | "deleteText" | "insertText" | "start" | "end" | "anchor" | "clauseRef">): Redline =>
  ({ id: "R1", sessionId: "s", docId: "d1", reason: "r", ledgerEntryIds: [], proposedBy: "t", createdAt: "x", status: "proposed", ...change, ...over });

test("a change is accepted only when its words are really in that clause, once, and it overlaps nothing", () => {
  const ok = verifyProposal(doc, { docId: "d1", clauseRef: "2.1", deleteText: "is unlimited", insertText: "is capped at the fees paid in 12 months", reason: "cap" }, [], new Set());
  assert.ok(ok.ok);
  if (!ok.ok) return;
  assert.equal(ok.change.kind, "replace");
  assert.equal(TEXT.slice(ok.change.start, ok.change.end), "is unlimited");

  const spaced = verifyProposal(doc, { docId: "d1", clauseRef: "2.1", deleteText: "is   unlimited", reason: "x" }, [], new Set());
  assert.ok(spaced.ok, "spacing differences do not matter");
  const missing = verifyProposal(doc, { docId: "d1", clauseRef: "1.1", deleteText: "is unlimited", reason: "x" }, [], new Set());
  assert.match(errorOf(missing), /not in clause 1\.1 word for word/, "words from another clause are refused");
  const noClause = verifyProposal(doc, { docId: "d1", clauseRef: "9.9", deleteText: "x", reason: "x" }, [], new Set());
  assert.ok(!noClause.ok);
  const badLedger = verifyProposal(doc, { docId: "d1", clauseRef: "2.1", deleteText: "is unlimited", reason: "x", ledgerEntryIds: ["L-nope"] }, [], new Set());
  assert.match(errorOf(badLedger), /do not exist/);
  const insert = verifyProposal(doc, { docId: "d1", clauseRef: "1.1", insertAfter: "30 days' notice", insertText: "in writing", reason: "form" }, [], new Set());
  assert.ok(insert.ok && insert.change.kind === "insert" && insert.change.start === insert.change.end);
  const earlier = make({}, ok.change);
  const clash = verifyProposal(doc, { docId: "d1", clauseRef: "2.1", deleteText: "unlimited", reason: "x" }, [earlier], new Set());
  assert.match(errorOf(clash), /overlaps/);
});

test("the marked-up document is the original text plus the changes: nothing is lost, and every format shows them", async () => {
  const a = verifyProposal(doc, { docId: "d1", clauseRef: "2.1", deleteText: "is unlimited", insertText: "is capped", reason: "cap" }, [], new Set());
  const b = verifyProposal(doc, { docId: "d1", clauseRef: "1.1", insertAfter: "30 days' notice", insertText: "in writing", reason: "form" }, [], new Set());
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  const segments = applyRedlines(TEXT, [make({ id: "R1" }, a.change), make({ id: "R2" }, b.change)]);
  assert.equal(segments.filter(s => s.kind !== "ins").map(s => s.text).join(""), TEXT, "the original text is all there");
  const md = renderMarkdown(segments);
  assert.match(md, /~~is unlimited~~\*\*is capped\*\*/);
  assert.match(md, /30 days' notice\*\* in writing\*\*/);
  assert.match(md, /2\.2 Each party may end this agreement/, "untouched clauses stay");
  const html = renderHtml("A <title>", segments);
  assert.match(html, /<del[^>]*>is unlimited<\/del>/);
  assert.match(html, /A &lt;title&gt;/, "text is escaped");
  const docx = await renderDocx("x", segments);
  assert.equal(docx.subarray(0, 2).toString(), "PK", "a Word file");
});

test("a suggestion for the editor is widened until its text is unique in the whole document, so accepting it always works", () => {
  // "may end this agreement on 30 days' notice" is in both 1.1 and 2.2.
  const p = verifyProposal(doc, { docId: "d1", clauseRef: "1.1", deleteText: "may end this agreement on 30 days' notice", insertText: "may end this agreement on 60 days' notice", reason: "longer" }, [], new Set());
  assert.ok(p.ok);
  if (!p.ok) return;
  const { originalText, proposedText } = editorSuggestion(TEXT, make({}, p.change));
  const occurrences = TEXT.split(originalText).length - 1;
  assert.equal(occurrences, 1, `unique: "${originalText}"`);
  // What the editor's accept does (exact, single match): the result is the intended change and nothing else.
  const accepted = TEXT.replace(originalText, proposedText);
  assert.equal(accepted, TEXT.replace("1.1 Either party may end this agreement on 30 days' notice.", "1.1 Either party may end this agreement on 60 days' notice."));
});

test("a skill run's changes are delivered: verified ones kept, a wrong one refused, a working copy made, the reader told", async () => {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  await store.saveDocument({ ...doc, sessionId });
  const service = new SkillService(new InMemorySkillStore());
  const { version } = await service.upload({ userId: "alice", isAdmin: false }, [{ path: "redline/SKILL.md",
    content: "---\nname: redline\ndescription: Marks up an agreement.\n---\n# Phases\n1. Draft surgical redlines.\n" }]);
  await service.approve({ userId: "alice", isAdmin: false }, version.skillId, 1);
  const loaded = await service.forRun({ userId: "alice", isAdmin: false }, version.skillId);
  const saved: { title: string; text: string; suggestions: { originalText: string; proposedText: string; comment: string }[] }[] = [];
  const runnerSeen: string[] = [];
  const assessor: ModelCall = async () => ({ inputTokens: 1, outputTokens: 1, text: JSON.stringify({ documentType: "agreement", title: null,
    summary: "An agreement.", parties: [], governingLaw: null, regimeSignals: [], activities: [], externalReferences: [], language: "en", isPlaybook: false }) });

  const result = await runLeadAgent({ store, catalog: new InMemoryRuleCatalog([], {}), assessor,
    leadModel: scriptedModel([() => toolStep([{ name: "run_skill", args: { task: "Mark it up." } }]), () => textStep("Two changes proposed; one was refused.")], []) as never,
    skillModel: scriptedModel([
      () => toolStep([{ name: "propose_redline", args: { docId: "d1", clauseRef: "2.1", deleteText: "is unlimited", insertText: "is capped at the fees paid in 12 months", reason: "Cap liability" } }]),
      () => toolStep([{ name: "propose_redline", args: { docId: "d1", clauseRef: "2.1", deleteText: "shall indemnify", insertText: "x", reason: "made up" } }]),
      () => textStep("Hand-over: one change to 2.1."),
    ], runnerSeen) as never,
    specialistModel: scriptedModel([], []) as never,
    saveWorkingCopy: async (_user, copy) => { saved.push(copy); return { fileId: "doc_1", title: copy.title }; },
  }, { actorId: "alice", sessionId, message: "Mark up this agreement with my skill.", skill: loaded });

  assert.ok(runnerSeen[2]!.includes("is not in clause 2.1 word for word"), "the made-up change was refused and the runner told why");
  assert.deepEqual(result.redlines, [{ docId: "d1", docName: "agreement.pdf", count: 1, workingCopy: { fileId: "doc_1", title: "agreement - suggested changes" } }]);
  assert.equal(saved[0]!.text, TEXT, "the working copy holds the exact analysed text");
  assert.deepEqual(saved[0]!.suggestions.map(s => [s.originalText, s.proposedText]), [["is unlimited", "is capped at the fees paid in 12 months"]]);
  assert.match(saved[0]!.suggestions[0]!.comment, /Clause 2\.1: Cap liability/);
  assert.match(result.text, /Suggested changes:\*\* 1 change to agreement\.pdf are ready to review and accept in "agreement - suggested changes"/);
  const meta = (await store.listMessages(sessionId, 5)).at(-1)!.meta!;
  assert.equal(meta.redlines?.[0]?.count, 1, "the answer record keeps the delivery");
  const stored = await store.listRedlines(sessionId);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.proposedBy, "skill:redline@1");
});

test("mid-word redlines are refused so accepting tracked changes never glues broken words together", () => {
  const clauseDoc = buildDocument({
    id: "d2",
    sessionId: "s",
    name: "msa.pdf",
    order: 1,
    text: "32.9 Any disputes arising out of this Agreement, including its validity, shall be resolved by arbitration.\n",
  });
  const midEnd = verifyProposal(clauseDoc, {
    docId: "d2",
    clauseRef: "32.9",
    deleteText: "this Agreement, including i",
    insertText: "this Agreement, including",
    reason: "trim",
  }, [], new Set());
  assert.match(errorOf(midEnd), /ends in the middle of the word "its"/);

  const midStart = verifyProposal(clauseDoc, {
    docId: "d2",
    clauseRef: "32.9",
    deleteText: "alidity",
    insertText: "alidity or scope",
    reason: "expand",
  }, [], new Set());
  assert.match(errorOf(midStart), /starts in the middle of the word "validity"/);

  const midAnchor = verifyProposal(clauseDoc, {
    docId: "d2",
    clauseRef: "32.9",
    insertAfter: "including i",
    insertText: "scope",
    reason: "expand",
  }, [], new Set());
  assert.match(errorOf(midAnchor), /ends in the middle of the word "its"/);

  const clean = verifyProposal(clauseDoc, {
    docId: "d2",
    clauseRef: "32.9",
    deleteText: "including its validity",
    insertText: "including its validity and scope",
    reason: "clarify arbitration scope",
  }, [], new Set());
  assert.ok(clean.ok);
  if (!clean.ok) return;
  const accepted = acceptRedlines(clauseDoc.text, [make({ id: "R1", docId: "d2", reason: "clarify arbitration scope" }, clean.change)]);
  assert.equal(accepted, "32.9 Any disputes arising out of this Agreement, including its validity and scope, shall be resolved by arbitration.\n");
});

test("renderDocx embeds real Word drafting comments once per redline and enables trackRevisions", async () => {
  const a = verifyProposal(doc, { docId: "d1", clauseRef: "2.1", deleteText: "is unlimited", insertText: "is capped at 12 months' fees", reason: "Cap liability to trailing fees" }, [], new Set());
  const b = verifyProposal(doc, { docId: "d1", clauseRef: "1.1", insertAfter: "30 days' notice", insertText: "in writing", reason: "Require written notice" }, [], new Set());
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  const segments = applyRedlines(TEXT, [
    make({ id: "R1-aaa111", reason: "Cap liability to trailing fees" }, a.change),
    make({ id: "R2-bbb222", reason: "Require written notice" }, b.change),
  ]);
  const buf = await renderDocx("Reviewed Agreement", segments);
  const zip = await JSZip.loadAsync(buf);
  const documentXml = await zip.file("word/document.xml")!.async("string");
  const commentsXml = await zip.file("word/comments.xml")!.async("string");
  const settingsXml = await zip.file("word/settings.xml")!.async("string");

  assert.match(settingsXml, /<w:trackRevisions\b/);
  assert.equal((documentXml.match(/<w:commentRangeStart\b/g) ?? []).length, 2, "one comment per redline (replace wraps del + ins together)");
  assert.equal((documentXml.match(/<w:commentRangeEnd\b/g) ?? []).length, 2);
  assert.equal((documentXml.match(/<w:commentReference\b/g) ?? []).length, 2);
  assert.match(commentsXml, /Clause 2\.1:/);
  assert.doesNotMatch(commentsXml, /R1-aaa111/, "the system's change id never reaches the reader");
  assert.match(commentsXml, /Cap liability to trailing fees/);
  assert.match(commentsXml, /Clause 1\.1:/);
  assert.doesNotMatch(commentsXml, /R2-bbb222/);
  assert.match(commentsXml, /Require written notice/);
});

test("renderDocx and renderHtml strip PDF page footers, reflow wrapped lines into paragraphs, and preserve hierarchy", async () => {
  const pdfText = [
    "MASTER SERVICE AGREEMENT",
    "1. Services, Equipment and Software",
    "1.1 Broadcore agrees to provide Services to Customer",
    "under the terms of this Agreement and any Sales",
    "Agreement executed by both parties.",
    "Page 1 of 27",
    "1.2 Liability is unlimited for all breaches.",
  ].join("\n");
  const pdfDoc = buildDocument({ id: "d3", sessionId: "s", name: "msa.pdf", order: 1, text: pdfText });
  const prop = verifyProposal(pdfDoc, {
    docId: "d3",
    clauseRef: "1.2",
    deleteText: "is unlimited",
    insertText: "is capped at 12 months' fees",
    reason: "Align with cap",
  }, [], new Set());
  assert.ok(prop.ok);
  if (!prop.ok) return;
  const segments = applyRedlines(pdfText, [make({ id: "R9-ccc333", docId: "d3", reason: "Align with cap" }, prop.change)]);

  const html = renderHtml("MSA", segments);
  assert.ok(!html.includes("Page 1 of 27"), "inline PDF page footer is stripped");
  assert.match(html, /<h1 class="doc-title">MASTER SERVICE AGREEMENT<\/h1>/);
  assert.match(html, /<h2 class="sec-h">1\. Services, Equipment and Software<\/h2>/);
  assert.match(html, /provide Services to Customer under the terms of this Agreement and any Sales Agreement executed by both parties\./,
    "wrapped PDF lines reflow into one continuous paragraph");

  const buf = await renderDocx("MSA", segments);
  const zip = await JSZip.loadAsync(buf);
  const documentXml = await zip.file("word/document.xml")!.async("string");
  assert.ok(!documentXml.includes("Page 1 of 27"), "DOCX body has no inline PDF page footer");
  assert.match(documentXml, /provide Services to Customer under the terms of this Agreement and any Sales Agreement/);
  assert.equal((documentXml.match(/<w:p\b/g) ?? []).length, 4, "4 structured paragraphs (title, heading, 1.1 reflowed, 1.2)");
  assert.ok(zip.file("word/footer1.xml"), "dynamic Word page footer added");
});

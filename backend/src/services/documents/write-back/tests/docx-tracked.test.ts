import assert from "node:assert/strict";
import test from "node:test";
import { Document, Packer, Paragraph, TextRun } from "docx";
import JSZip from "jszip";
import mammoth from "mammoth";
import { applyChangesToDocx, docxText } from "../docx-tracked.js";
import type { TextChange } from "../locate.js";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const DATE = new Date(Date.UTC(2026, 11, 10, 9, 30, 0));

async function makeDocx(body: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>`);
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}<w:sectPr/></w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

const HEADING = `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>9. Liability</w:t></w:r></w:p>`;
const BODY = HEADING
  + `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">9.2 </w:t></w:r><w:r><w:t xml:space="preserve">The Supplier&apos;s total liability shall not exceed </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>one hundred</w:t></w:r><w:r><w:t xml:space="preserve"> euros per claim.</w:t></w:r></w:p>`
  + `<w:p><w:r><w:t>Payment is due within 30 days. Late payment accrues interest.</w:t></w:r></w:p>`
  + `<w:p><w:hyperlink r:id="rId9"><w:r><w:t>See the policy</w:t></w:r></w:hyperlink><w:r><w:t xml:space="preserve"> at any time.</w:t></w:r></w:p>`
  + `<w:p><w:r><w:t>Within 30 days of notice, either party may terminate.</w:t></w:r></w:p>`;

const change = (id: string, over: Partial<TextChange>): TextChange => ({ id, kind: "replace", deleteText: "", insertText: "", anchor: null,
  before: "", after: "", clauseRef: "9.2", reason: `Reason ${id}`, ...over });

const CHANGES: TextChange[] = [
  change("c1", { deleteText: "one hundred euros", insertText: "one million euros" }),
  change("c2", { deleteText: "30 days", insertText: "45 days", before: "Payment is due within ", clauseRef: "10.1" }),
  change("c3", { kind: "insert", anchor: "See the policy", insertText: "published online" }),
  change("c4", { kind: "delete", deleteText: "Late payment accrues interest." }),
  change("c5", { deleteText: "words that are not there", insertText: "x" }),
];

async function part(bytes: Buffer, path: string): Promise<string> {
  return (await JSZip.loadAsync(bytes)).file(path)!.async("string");
}

/** The text a reader sees with every tracked change rejected. */
async function rejectedText(bytes: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(bytes);
  const xml = (await zip.file("word/document.xml")!.async("string"))
    .replace(/<w:ins\b[^>]*>[\s\S]*?<\/w:ins>/g, "")
    .replace(/<w:del\b[^>]*>/g, "").replace(/<\/w:del>/g, "")
    .replace(/<w:delText\b/g, "<w:t").replace(/<\/w:delText>/g, "</w:t>");
  zip.file("word/document.xml", xml);
  return docxText(await zip.generateAsync({ type: "nodebuffer" }));
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

test("edit mode writes LORA tracked changes into the original file and reports what it could not place", async () => {
  const original = await makeDocx(BODY);
  const before = await docxText(original);
  const result = await applyChangesToDocx(original, CHANGES, { author: "LORA", date: DATE, mode: "edit" });

  assert.deepEqual(result.applied.sort(), ["c1", "c2", "c3", "c4"]);
  assert.deepEqual(result.skipped.map(s => s.id), ["c5"]);

  const accepted = squash(await docxText(result.bytes));
  assert.equal(accepted, squash("9. Liability\n9.2 The Supplier's total liability shall not exceed one million euros per claim.\n"
    + "Payment is due within 45 days. \nSee the policy published online at any time.\nWithin 30 days of notice, either party may terminate."));
  assert.equal(squash(await rejectedText(result.bytes)), squash(before), "rejecting every change gives the original back");

  const xml = await part(result.bytes, "word/document.xml");
  assert.ok(xml.includes(HEADING), "untouched paragraphs keep their exact XML");
  assert.match(xml, /<w:del w:id="\d+" w:author="LORA" w:date="2026-12-10T09:30:00Z"><w:r><w:rPr><w:i\/><\/w:rPr><w:delText[^>]*>one hundred<\/w:delText><\/w:r><\/w:del>/,
    "the deleted words keep their own formatting");
  assert.match(xml, /<w:ins w:id="\d+" w:author="LORA"[^>]*><w:r><w:rPr><w:i\/><\/w:rPr><w:t xml:space="preserve">one million euros<\/w:t><\/w:r><\/w:ins>/);
  assert.match(xml, /<w:hyperlink r:id="rId9"><w:r><w:t>See the policy<\/w:t><\/w:r><w:commentRangeStart [^>]*\/><w:ins [^>]*w:author="LORA"[^>]*><w:r><w:t xml:space="preserve"> published online<\/w:t><\/w:r><\/w:ins>/,
    "an insertion after linked words stays inside the link");
  assert.ok(xml.includes("Within 30 days of notice"), "the other '30 days' is untouched");

  const comments = await part(result.bytes, "word/comments.xml");
  assert.equal((comments.match(/<w:comment /g) ?? []).length, 4);
  assert.ok(comments.includes(`w:author="LORA"`) && comments.includes("Clause 10.1: Reason c2"));
  assert.equal((xml.match(/<w:commentRangeStart /g) ?? []).length, 4);
  assert.match(await part(result.bytes, "[Content_Types].xml"), /PartName="\/word\/comments.xml"/);
  assert.match(await part(result.bytes, "word/_rels/document.xml.rels"), /relationships\/comments" Target="comments.xml"/);

  const ids = [...xml.matchAll(/<w:(?:ins|del) w:id="(\d+)"/g)].map(m => m[1]);
  const commentIds = [...comments.matchAll(/<w:comment w:id="(\d+)"/g)].map(m => m[1]);
  assert.equal(new Set([...ids, ...commentIds]).size, ids.length + commentIds.length, "every id is unique");

  const { value } = await mammoth.extractRawText({ buffer: result.bytes });
  assert.ok(squash(value).includes("one million euros per claim"), "an independent reader opens the file and sees the change");
});

test("a second round on an already-marked file keeps ids unique and earlier changes intact", async () => {
  const first = await applyChangesToDocx(await makeDocx(BODY), CHANGES.slice(0, 2), { author: "LORA", date: DATE, mode: "edit" });
  const second = await applyChangesToDocx(first.bytes, [change("d1", { deleteText: "either party", insertText: "each party" })],
    { author: "LORA", date: DATE, mode: "edit" });
  assert.deepEqual(second.applied, ["d1"]);
  const xml = await part(second.bytes, "word/document.xml");
  const comments = await part(second.bytes, "word/comments.xml");
  const ids = [...xml.matchAll(/<w:(?:ins|del) w:id="(\d+)"/g), ...comments.matchAll(/<w:comment w:id="(\d+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal((comments.match(/<w:comment /g) ?? []).length, 3);
  assert.ok(squash(await docxText(second.bytes)).includes("one million euros per claim. Payment is due within 45 days"));
});

test("comment mode adds LORA comments and leaves the text exactly as it was", async () => {
  const original = await makeDocx(BODY);
  const result = await applyChangesToDocx(original, CHANGES, { author: "LORA", date: DATE, mode: "comment" });
  assert.equal(result.applied.length, 4);
  assert.equal(await docxText(result.bytes), await docxText(original));
  const xml = await part(result.bytes, "word/document.xml");
  assert.ok(!/<w:(ins|del) /.test(xml));
  const comments = await part(result.bytes, "word/comments.xml");
  assert.ok(comments.includes("Suggest replacing &quot;one hundred euros&quot; with &quot;one million euros&quot;.")
    || comments.includes("Suggest replacing \"one hundred euros\" with \"one million euros\"."));
  assert.ok(comments.includes("Suggest inserting"));
});

test("repeated words without telling context are skipped, not guessed", async () => {
  const result = await applyChangesToDocx(await makeDocx(BODY), [change("x", { deleteText: "30 days", insertText: "60 days" })],
    { author: "LORA", date: DATE, mode: "edit" });
  assert.deepEqual(result.applied, []);
  assert.match(result.skipped[0]!.reason, /more than once/);
});

test("a change that crosses a paragraph break is skipped in Word files", async () => {
  const result = await applyChangesToDocx(await makeDocx(BODY), [change("x", { deleteText: "per claim. Payment is due", insertText: "y" })],
    { author: "LORA", date: DATE, mode: "edit" });
  assert.deepEqual(result.applied, []);
  assert.match(result.skipped[0]!.reason, /paragraph break/);
});

test("a Word file made by another tool (styles, namespaces, settings) is edited in place", async () => {
  const doc = new Document({ sections: [{ children: [
    new Paragraph({ children: [new TextRun({ text: "Governing law. ", bold: true }), new TextRun("This Agreement is governed by the laws of England.")] }),
    new Paragraph({ children: [new TextRun("Disputes go to the courts of London.")] }),
  ] }] });
  const original = Buffer.from(await Packer.toBuffer(doc));
  const result = await applyChangesToDocx(original, [
    change("g1", { deleteText: "England", insertText: "Ireland" }),
    change("g2", { deleteText: "London", insertText: "Dublin" }),
  ], { author: "LORA", date: DATE, mode: "edit" });
  assert.deepEqual(result.applied.sort(), ["g1", "g2"]);
  const text = squash(await docxText(result.bytes));
  assert.equal(text, "Governing law. This Agreement is governed by the laws of Ireland. Disputes go to the courts of Dublin.");
  const { value } = await mammoth.extractRawText({ buffer: result.bytes });
  assert.ok(squash(value).includes("laws of Ireland"));
  const before = await JSZip.loadAsync(original);
  const after = await JSZip.loadAsync(result.bytes);
  for (const name of Object.keys(before.files).filter(n => !n.endsWith("document.xml") && !n.endsWith(".rels") && !n.includes("Content_Types") && !n.includes("comments"))) {
    if (before.files[name]!.dir) continue;
    assert.equal(await after.file(name)!.async("string"), await before.file(name)!.async("string"), `${name} is unchanged`);
  }
});

test("a file that is not a Word document is refused with a clear error", async () => {
  await assert.rejects(applyChangesToDocx(Buffer.from("%PDF-1.7"), CHANGES, { author: "LORA", date: DATE, mode: "edit" }), /Word document/);
});

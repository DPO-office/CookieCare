import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import type { AgentDocumentEditor, DocumentEditor, EditableFileState, NativeDocText, NativeTextEdit } from "../../../../platform/connectors/index.js";
import { ConnectorError } from "../../../../platform/connectors/index.js";
import { docxText } from "../docx-tracked.js";
import type { TextChange } from "../locate.js";
import { MemoryWriteBackStore, WriteBackBusyError } from "../store.js";
import type { WriteBackDeps } from "../write-back.js";
import { applyToDrive, undoWriteBack, WriteBackError } from "../write-back.js";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const GOOGLE_DOC = "application/vnd.google-apps.document";
const actor = { userId: "usr_1", role: "USER" };

async function wordFile(paragraphs: string[]): Promise<Buffer> {
  const zip = new JSZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${
    paragraphs.map(p => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join("")}</w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer" });
}

/** A Drive file with revisions, as the user's own access sees it. */
class FakeDrive implements DocumentEditor {
  revisions: Array<{ id: string; bytes: Buffer }> = [];
  kept = new Set<string>();
  permissions = new Map<string, string>();
  calls: string[] = [];
  canEdit = true;
  canShare = true;
  constructor(public mimeType: string, initial?: Buffer) {
    if (initial) this.revisions.push({ id: "rev1", bytes: initial });
  }
  get head() { return this.revisions[this.revisions.length - 1]!; }
  async current(ref: string): Promise<EditableFileState> {
    this.calls.push("current");
    return { meta: { ref, name: "MSA.docx", mimeType: this.mimeType, sizeBytes: null, modifiedAt: null, revision: "v", webUrl: "https://drive/x" },
      headRevisionId: this.mimeType === DOCX ? this.head.id : null, canEdit: this.canEdit, canShare: this.canShare };
  }
  async download() { return this.head.bytes; }
  async replaceContent(_ref: string, input: { bytes: Buffer; expectedHeadRevisionId: string }) {
    this.calls.push("replace");
    if (this.head.id !== input.expectedHeadRevisionId) throw new ConnectorError("conflict", "changed");
    this.revisions.push({ id: `rev${this.revisions.length + 1}`, bytes: input.bytes });
    return this.current("f");
  }
  async keepRevision(_ref: string, id: string) { this.kept.add(id); }
  async readRevision(_ref: string, id: string) { return this.revisions.find(r => r.id === id)!.bytes; }
  async grantWriter(_ref: string, email: string) {
    this.calls.push(`grant:${email}`);
    if (this.permissions.has(email)) return { permissionId: this.permissions.get(email)!, created: false };
    this.permissions.set(email, "perm1");
    return { permissionId: "perm1", created: true };
  }
  async removePermission(_ref: string, id: string) {
    this.calls.push(`remove:${id}`);
    for (const [email, pid] of this.permissions) if (pid === id) this.permissions.delete(email);
  }
}

/** A Google Doc as LORA's account sees it (only while shared with it). */
class FakeAgent implements AgentDocumentEditor {
  readonly identityEmail = "lora@project.iam.gserviceaccount.com";
  text: string;
  revision = 1;
  comments = new Map<string, string>();
  constructor(private readonly drive: FakeDrive, text: string) { this.text = text; }
  private check() { if (!this.drive.permissions.has(this.identityEmail)) throw new ConnectorError("file_not_found", "not shared"); }
  async read(): Promise<NativeDocText> {
    this.check();
    return { revisionId: `r${this.revision}`, title: "Doc", text: this.text, indexOf: [...this.text].map((_, i) => i + 1) };
  }
  async apply(_ref: string, edits: NativeTextEdit[], required: string) {
    this.check();
    if (required !== `r${this.revision}`) throw new ConnectorError("conflict", "changed");
    const chars = ["<start>", ...this.text];
    for (const e of edits) {
      if (e.kind === "delete") chars.splice(e.startIndex, e.endIndex - e.startIndex); else chars.splice(e.index, 0, ...e.text);
    }
    this.text = chars.slice(1).join("");
    this.revision++;
    return { revisionId: `r${this.revision}` };
  }
  async comment(_ref: string, text: string) {
    this.check();
    const id = `c${this.comments.size + 1}`;
    this.comments.set(id, text);
    return { commentId: id };
  }
  async deleteComment(_ref: string, id: string) { this.check(); this.comments.delete(id); }
}

const CHANGES: TextChange[] = [
  { id: "R1", kind: "replace", deleteText: "30 days", insertText: "45 days", anchor: null, before: "", after: "", clauseRef: "4.1", reason: "Market standard." },
  { id: "R2", kind: "replace", deleteText: "not in the file", insertText: "x", anchor: null, before: "", after: "", clauseRef: "9", reason: "r" },
];

function deps(drive: FakeDrive, agent: AgentDocumentEditor | null, options: { source?: boolean } = {}): WriteBackDeps & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    warnings,
    store: new MemoryWriteBackStore(),
    loadChanges: async () => ({ docName: "MSA", changes: CHANGES }),
    loadSource: async () => options.source === false ? null : { connectorId: "google-drive", connectionId: "conn1", ref: "file_abc123" },
    editors: async () => ({ editor: drive, agent }),
    logger: { warn: (_details, message) => { warnings.push(message); } },
    now: () => new Date(Date.UTC(2026, 11, 10)),
  };
}

test("Word file: tracked changes saved as a new revision, the old one kept forever, and undo restores it", async () => {
  const original = await wordFile(["Payment within 30 days of invoice."]);
  const drive = new FakeDrive(DOCX, original);
  const d = deps(drive, null);
  const record = await applyToDrive(d, actor, { sessionId: "s1", docId: "doc1", mode: "edit" });

  assert.equal(record.status, "applied");
  assert.deepEqual(record.applied, ["R1"]);
  assert.deepEqual(record.skipped.map(s => s.id), ["R2"]);
  assert.ok(drive.kept.has("rev1"), "the version before LORA's edit is pinned");
  assert.equal(drive.revisions.length, 2);
  assert.match(await docxText(drive.head.bytes), /within 45 days/);
  assert.match(await (await JSZip.loadAsync(drive.head.bytes)).file("word/document.xml")!.async("string"), /<w:del [^>]*w:author="LORA"/);

  const undone = await undoWriteBack(d, actor, record.id);
  assert.equal(undone.status, "undone");
  assert.equal(drive.revisions.length, 3);
  assert.deepEqual(drive.head.bytes, original, "undo uploads the pinned original");
  await assert.rejects(undoWriteBack(d, actor, record.id), (e: unknown) => e instanceof WriteBackError && e.code === "not_undoable");
});

test("Word file: undo is refused when someone edited the file after LORA", async () => {
  const drive = new FakeDrive(DOCX, await wordFile(["Payment within 30 days of invoice."]));
  const d = deps(drive, null);
  const record = await applyToDrive(d, actor, { sessionId: "s1", docId: "doc1", mode: "edit" });
  drive.revisions.push({ id: "rev-someone", bytes: await wordFile(["Edited by a colleague."]) });
  await assert.rejects(undoWriteBack(d, actor, record.id), (e: unknown) => e instanceof WriteBackError && e.code === "changed_since");
  assert.equal((await d.store.get(actor, record.id))!.status, "applied", "still undoable state is kept, with the reason");
});

test("Google Doc: LORA's account is let in only for the edit, edits and comments are LORA's, undo puts the text back", async () => {
  const drive = new FakeDrive(GOOGLE_DOC);
  const agent = new FakeAgent(drive, "Payment within 30 days of invoice.\nEnd.\n");
  const d = deps(drive, agent);
  const record = await applyToDrive(d, actor, { sessionId: "s1", docId: "doc1", mode: "edit" });

  assert.equal(record.status, "applied");
  assert.equal(agent.text, "Payment within 45 days of invoice.\nEnd.\n");
  assert.equal(agent.comments.size, 1);
  assert.match([...agent.comments.values()][0]!, /Clause 4.1: Market standard/);
  assert.equal(drive.permissions.size, 0, "LORA's access is removed after the edit");
  assert.deepEqual(drive.calls.filter(c => c.startsWith("grant") || c.startsWith("remove")),
    ["grant:lora@project.iam.gserviceaccount.com", "remove:perm1"]);

  agent.revision++; // a comment or view bumps the revision; the text is unchanged
  const undone = await undoWriteBack(d, actor, record.id);
  assert.equal(undone.status, "undone");
  assert.equal(agent.text, "Payment within 30 days of invoice.\nEnd.\n");
  assert.equal(agent.comments.size, 0, "LORA's comments are removed on undo");
  assert.equal(drive.permissions.size, 0);
});

test("Google Doc: undo is refused once the text changed, and access is still removed", async () => {
  const drive = new FakeDrive(GOOGLE_DOC);
  const agent = new FakeAgent(drive, "Payment within 30 days of invoice.\nEnd.\n");
  const d = deps(drive, agent);
  const record = await applyToDrive(d, actor, { sessionId: "s1", docId: "doc1", mode: "edit" });
  agent.text = agent.text.replace("invoice", "the invoice");
  await assert.rejects(undoWriteBack(d, actor, record.id), (e: unknown) => e instanceof WriteBackError && e.code === "changed_since");
  assert.equal(drive.permissions.size, 0);
});

test("Google Doc already shared with LORA keeps that access afterwards", async () => {
  const drive = new FakeDrive(GOOGLE_DOC);
  drive.permissions.set("lora@project.iam.gserviceaccount.com", "existing");
  const agent = new FakeAgent(drive, "Payment within 30 days of invoice.\nEnd.\n");
  await applyToDrive(deps(drive, agent), actor, { sessionId: "s1", docId: "doc1", mode: "comment" });
  assert.equal(drive.permissions.get("lora@project.iam.gserviceaccount.com"), "existing");
  assert.equal(agent.text, "Payment within 30 days of invoice.\nEnd.\n", "comment mode does not change the text");
  assert.match([...agent.comments.values()][0]!, /Suggest replacing "30 days" with "45 days"/);
});

test("refusals: not from Drive, not a Word/Docs file, view-only, Docs without LORA's account, busy file", async () => {
  const reject = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof WriteBackError && e.code === code);
  const input = { sessionId: "s1", docId: "doc1", mode: "edit" as const };
  await reject(applyToDrive(deps(new FakeDrive(DOCX, await wordFile(["x"])), null, { source: false }), actor, input), "not_from_drive");
  await reject(applyToDrive(deps(new FakeDrive("application/pdf", Buffer.from("x")), null), actor, input), "unsupported_file");
  const viewOnly = new FakeDrive(DOCX, await wordFile(["x"]));
  viewOnly.canEdit = false;
  await reject(applyToDrive(deps(viewOnly, null), actor, input), "not_editable");
  await reject(applyToDrive(deps(new FakeDrive(GOOGLE_DOC), null), actor, input), "agent_unavailable");

  const drive = new FakeDrive(DOCX, await wordFile(["Payment within 30 days of invoice."]));
  const d = deps(drive, null);
  await d.store.begin(actor, { sessionId: "s0", docId: "doc1", connectionId: "conn1", connectorId: "google-drive", fileRef: "file_abc123",
    fileName: "MSA.docx", fileKind: "docx", mode: "edit" });
  await assert.rejects(applyToDrive(d, actor, input), WriteBackBusyError);
});

test("a write conflict is recorded as failed and nothing is overwritten", async () => {
  const drive = new FakeDrive(DOCX, await wordFile(["Payment within 30 days of invoice."]));
  const d = deps(drive, null);
  const realDownload = drive.download.bind(drive);
  drive.download = async () => {
    const bytes = await realDownload();
    drive.revisions.push({ id: "rev-race", bytes: await wordFile(["A colleague saved meanwhile."]) });
    return bytes;
  };
  await assert.rejects(applyToDrive(d, actor, { sessionId: "s1", docId: "doc1", mode: "edit" }),
    (e: unknown) => e instanceof ConnectorError && e.code === "conflict");
  assert.equal(drive.head.id, "rev-race", "the colleague's version is still the latest");
  const latest = await d.store.latestForDoc(actor, "s1", "doc1");
  assert.equal(latest!.status, "failed");
});

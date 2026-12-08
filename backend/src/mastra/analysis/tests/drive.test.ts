import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { InMemoryRuleCatalog } from "../catalog.js";
import { runLeadAgent } from "../lead/run-lead-agent.js";
import { InMemoryAnalysisStore } from "../storage.js";
import { createDriveTools, driveNote } from "../tools/drive-tools.js";
import type { DriveFiles, DriveTurn, ReadUpload } from "../tools/drive-tools.js";
import type { LeadContext } from "../tools/lead-tools.js";
import { scriptedModel, textStep, toolStep } from "./helpers.js";

const TEXT = "1. Term\n1.1 This agreement runs for two years.\n2. Fees\n2.1 Fees are due within 30 days.";

/** A fake Drive: two files the app may read; records what was asked. */
function fakeDrive(options: { connected?: boolean; available?: boolean } = {}) {
  const calls = { searches: [] as string[], imports: [] as string[] };
  const files: DriveFiles = {
    status: async () => ({ available: options.available ?? true, connected: options.connected ?? true, account: "ana@example.com" }),
    search: async (_user, query) => {
      calls.searches.push(query);
      if (/vendor/i.test(query)) return [{ ref: "drive-vendor-1", name: "Vendor Terms 2026", modifiedAt: "2026-12-01T10:00:00Z" }];
      if (/terms/i.test(query)) return [
        { ref: "drive-terms-a", name: "Terms A", modifiedAt: "2026-11-01T10:00:00Z" },
        { ref: "drive-terms-b", name: "Terms B", modifiedAt: "2026-10-01T10:00:00Z" },
      ];
      return [];
    },
    importFile: async (_user, ref) => {
      calls.imports.push(ref);
      return { fileId: `doc_${ref}`, title: "Vendor Terms 2026.docx" };
    },
  };
  const read: ReadUpload = async () => ({ name: "Vendor Terms 2026.docx", mimeType: "application/msword", text: TEXT });
  return { files, read, calls };
}

async function setup(drive = fakeDrive()) {
  const store = new InMemoryAnalysisStore();
  const sessionId = await store.createSession("alice");
  const catalog = new InMemoryRuleCatalog([], {});
  const turn = async (message: string, lead: (() => ReturnType<typeof textStep>)[], seen: string[] = [], offered: string[][] = []) =>
    runLeadAgent({ store, catalog, assessor: async () => ({ inputTokens: 1, outputTokens: 1, text: "{}" }),
      leadModel: scriptedModel(lead, seen, offered) as never, specialistModel: scriptedModel([], []) as never,
      driveFiles: drive.files, readUpload: drive.read }, { actorId: "alice", sessionId, message });
  return { store, sessionId, turn, drive };
}

test("drive: a file named in the message is found, added as a session document and can then be read", async () => {
  const { turn, store, sessionId, drive } = await setup();
  const seen: string[] = [];
  const offered: string[][] = [];
  const result = await turn("What are the fees in the Vendor Terms?", [
    () => toolStep([{ name: "find_drive_files", args: { query: "Vendor Terms" } }]),
    () => toolStep([{ name: "add_drive_file", args: { ref: "drive-vendor-1" } }]),
    () => toolStep([{ name: "search_document", args: { docId: "doc_drive-vendor-1", query: "fees" } }]),
    () => textStep("Fees are due within 30 days."),
  ], seen, offered);
  assert.deepEqual(result.toolsCalled, ["find_drive_files", "add_drive_file", "search_document"]);
  assert.ok(offered[0]!.includes("find_drive_files") && offered[0]!.includes("add_drive_file"));
  assert.match(seen[0]!, /Google Drive is connected \(ana@example\.com\)/);
  assert.deepEqual(drive.calls.imports, ["drive-vendor-1"]);
  const doc = await store.getDocument(sessionId, "doc_drive-vendor-1");
  assert.equal(doc!.text, TEXT);
  assert.ok(result.intake.some(d => (d as { docId?: string; id?: string }).docId === "doc_drive-vendor-1" || JSON.stringify(d).includes("doc_drive-vendor-1")));
  assert.equal(result.drivePick, undefined);
  assert.ok(result.traceSteps.some(s => s.label.includes("Imported from Google Drive")));
});

test("drive: only a ref returned by a search can be added (the agent cannot invent file ids)", async () => {
  const { turn, drive } = await setup();
  const seen: string[] = [];
  await turn("Open my Vendor Terms", [
    () => toolStep([{ name: "add_drive_file", args: { ref: "made-up-ref-123" } }]),
    () => textStep("I could not add it."),
  ], seen);
  assert.ok(seen.some(p => p.includes("Use a ref returned by find_drive_files")));
  assert.deepEqual(drive.calls.imports, []);
});

test("drive: several matches are listed for the user to choose; nothing is added", async () => {
  const { turn, drive } = await setup();
  const seen: string[] = [];
  await turn("Check the Terms", [
    () => toolStep([{ name: "find_drive_files", args: { query: "Terms" } }]),
    () => textStep("I found Terms A and Terms B. Which one?"),
  ], seen);
  assert.ok(seen.some(p => p.includes("Terms A") && p.includes("Terms B") && p.includes("ask the user which one")));
  assert.deepEqual(drive.calls.imports, []);
});

test("drive: no match offers the Drive picker with the user's search", async () => {
  const { turn } = await setup();
  const result = await turn("Review the Supply Schedule", [
    () => toolStep([{ name: "find_drive_files", args: { query: "Supply Schedule" } }]),
    () => textStep("I can't see that file yet. Use the 'Pick from Google Drive' button."),
  ]);
  assert.deepEqual(result.drivePick, { query: "Supply Schedule" });
});

test("drive: without a connection the tools are not offered and the agent is told how to connect", async () => {
  const { turn } = await setup(fakeDrive({ connected: false }));
  const seen: string[] = [];
  const offered: string[][] = [];
  await turn("Open the Vendor Terms from my Drive", [() => textStep("Please connect Google Drive first.")], seen, offered);
  assert.ok(!offered[0]!.includes("find_drive_files"));
  assert.match(seen[0]!, /Google Drive is not connected/);

  const off = await setup(fakeDrive({ available: false, connected: false }));
  const seenOff: string[] = [];
  await off.turn("hello", [() => textStep("Hi.")], seenOff);
  assert.ok(!seenOff[0]!.includes("Google Drive"), "no Drive talk when the server has no Drive connector");
});

test("drive: a failed import is reported to the agent, not thrown", async () => {
  const drive = fakeDrive();
  drive.files.importFile = async () => { throw Object.assign(new Error("expired"), { code: "reauth_required" }); };
  const ctx = { actorId: "alice", sessionId: "s", documents: [], store: new InMemoryAnalysisStore(),
    drive: { files: drive.files, read: drive.read, account: null, seen: new Map([["r1", "File"]]), added: [], pick: null } as DriveTurn } as unknown as
    LeadContext & { drive: DriveTurn };
  const tools = createDriveTools(ctx);
  const out = await (tools.add_drive_file as unknown as { execute: (input: unknown, context: unknown) => Promise<{ error?: string }> })
    .execute({ ref: "r1" }, {});
  assert.match(out.error ?? "", /reconnect it in Settings/);
});

const DOMAIN_WORDS = /\b(GDPR|CCPA|CPRA|DPDPA|HIPAA|SCCs?|DPAs?|NDAs?|MSAs?|BAAs?)\b|data[- ]protection|personal data|data subjects?|sub-?processors?|\bprocessors?\b|\bcontrollers?\b/i;

test("drive: tool descriptions and notes name no particular law or document type (R1)", () => {
  const ctx = { drive: { seen: new Map(), added: [], pick: null } } as unknown as LeadContext & { drive: DriveTurn };
  const texts = [driveNote({ available: true, connected: true, account: "a@b.c" }), driveNote({ available: true, connected: false, account: null }),
    ...Object.values(createDriveTools(ctx)).flatMap(t => [t.description ?? "", JSON.stringify(z.toJSONSchema(t.inputSchema as z.ZodType))])];
  for (const text of texts) assert.equal(DOMAIN_WORDS.exec(text ?? ""), null, text ?? "");
});

import assert from "node:assert/strict";
import test from "node:test";
import { createAppTools } from "../tools/app-tools.js";
import { createDriveTools } from "../tools/drive-tools.js";
import {
  classifyToolOperation,
  finishLockedAction,
  getResolvedAction,
  tryLockAction,
} from "../tools/pending-actions.js";
import { connectorSkillNotes } from "../skills/connectors/index.js";
import type { LeadContext } from "../tools/lead-tools.js";

function fakeCtx(overrides: Partial<LeadContext> = {}): LeadContext {
  return {
    actorId: "u1",
    sessionId: "sess_1",
    userMessage: "test",
    runsTouched: [],
    documents: [],
    cards: new Map(),
    links: { list: [], save: async () => undefined },
    fetcher: async () => { throw new Error("unused"); },
    catalog: {} as never,
    store: {} as never,
    ...overrides,
  };
}

test("classifyToolOperation allows strictly read-only tools and classifies create/edit/delete writes", () => {
  assert.equal(classifyToolOperation("search_pages", true, false), null);
  assert.equal(classifyToolOperation("create_page", false, false), "create");
  assert.equal(classifyToolOperation("update_issue", false, false), "edit");
  assert.equal(classifyToolOperation("delete_page", false, true), "delete");
  assert.equal(classifyToolOperation("remove_record", true, false), "delete", "destructive verb overrides readOnly hint");
});

test("MCP write/delete tools are intercepted for user approval while read-only tools run immediately", async () => {
  const executed: string[] = [];
  const ctx = fakeCtx({
    apps: {
      apps: {
        list: async () => [],
        call: async (_u, _c, tool) => {
          executed.push(tool);
          return { text: `ok:${tool}`, isError: false, truncated: false };
        },
      },
      list: [{
        connectionId: "conn_notion",
        name: "Notion",
        tools: [
          { name: "search_pages", description: "Search pages", inputSchema: { type: "object", properties: { query: { type: "string" } } }, readOnly: true, destructive: false },
          { name: "create_page", description: "Create a page", inputSchema: { type: "object", properties: { title: { type: "string" } } }, readOnly: false, destructive: false },
          { name: "delete_page", description: "Delete a page", inputSchema: { type: "object", properties: { pageId: { type: "string" } } }, readOnly: false, destructive: true },
        ],
      }],
      calls: 0,
      results: [],
    },
  });

  const tools = createAppTools(ctx as LeadContext & { apps: NonNullable<LeadContext["apps"]> });
  const notionTool = tools.app_notion!;
  assert.ok(notionTool, "expected app_notion tool");

  // 1. Read-only executes immediately
  const readRes = await notionTool.execute!({ tool: "search_pages", arguments: { query: "MSA" } }, {} as never) as any;
  assert.deepEqual(executed, ["search_pages"]);
  assert.match(readRes.result, /ok:search_pages/);

  // 2. Create is intercepted and NEVER executed
  const createRes = await notionTool.execute!({ tool: "create_page", arguments: { title: "Review Notes" } }, {} as never) as any;
  assert.equal(createRes.status, "awaiting_user_approval");
  assert.equal(createRes.operation, "create");
  assert.equal(createRes.destructive, false);
  assert.deepEqual(executed, ["search_pages"]);
  assert.equal(ctx.pendingActions?.length, 1);

  // 3. Delete is intercepted and marked destructive; 3rd delete in same turn is blocked
  const del1 = await notionTool.execute!({ tool: "delete_page", arguments: { pageId: "p1" } }, {} as never) as any;
  const del2 = await notionTool.execute!({ tool: "delete_page", arguments: { pageId: "p2" } }, {} as never) as any;
  const del3 = await notionTool.execute!({ tool: "delete_page", arguments: { pageId: "p3" } }, {} as never) as any;
  assert.equal(del1.status, "awaiting_user_approval");
  assert.equal(del1.destructive, true);
  assert.equal(del2.status, "awaiting_user_approval");
  assert.match(del3.error, /Bulk deletions are blocked/);
  assert.deepEqual(executed, ["search_pages"]);
});

test("save_to_google_docs queues a pending approval action instead of writing directly", async () => {
  const ctx = fakeCtx({
    drive: {
      files: {
        status: async () => ({ available: true, connected: true, account: "ana@example.com" }),
        search: async () => [],
        importFile: async () => { throw new Error("unused"); },
      },
      read: async () => null,
      account: "ana@example.com",
      seen: new Map(),
      added: [],
      pick: null,
    },
  });
  const tools = createDriveTools(ctx as LeadContext & { drive: NonNullable<LeadContext["drive"]> });
  const res = await tools.save_to_google_docs.execute!(
    { title: "Redline Summary", content: "Summary body", convertToGoogleDoc: true },
    {} as never,
  ) as any;
  assert.equal(res.status, "awaiting_user_approval");
  assert.equal(ctx.pendingActions?.length, 1);
  assert.equal(ctx.pendingActions![0]!.kind, "google-drive");
  assert.equal(ctx.pendingActions![0]!.operation, "create");
  assert.equal(ctx.pendingActions![0]!.appName, "Google Docs");
});

test("connectorSkillNotes loads skills only for active connectors", () => {
  assert.deepEqual(connectorSkillNotes({ driveConnected: false, apps: [] }), []);
  const driveOnly = connectorSkillNotes({ driveConnected: true, apps: [] });
  assert.equal(driveOnly.length, 1);
  assert.match(driveOnly[0]!, /Google Drive & Google Docs/);

  const mcpOnly = connectorSkillNotes({
    driveConnected: false,
    apps: [{ connectionId: "c1", name: "Notion", tools: [] }],
  });
  assert.equal(mcpOnly.length, 1);
  assert.match(mcpOnly[0]!, /Connected Apps \(MCP\)/);
});

test("action lock prevents double execution or replay", () => {
  const id = "act_test_lock_1";
  assert.equal(tryLockAction(id), true);
  assert.equal(tryLockAction(id), false, "concurrent lock rejected");
  finishLockedAction({
    id,
    sessionId: "s1",
    kind: "mcp",
    connectionId: "c1",
    appName: "Notion",
    toolName: "create_page",
    operation: "create",
    destructive: false,
    summary: "Create",
    args: {},
    status: "executed",
    createdAt: new Date().toISOString(),
  });
  assert.equal(tryLockAction(id), false, "already-executed action cannot be re-locked");
  assert.equal(getResolvedAction(id)?.status, "executed");
});

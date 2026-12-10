import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PgWriteBackStore, WRITE_BACK_SCHEMA_SQL, WriteBackBusyError } from "../store.js";

/** The real migration and SQL, run as a non-superuser role so row-level security is in force. */
async function database() {
  const db = new PGlite();
  await db.exec(WRITE_BACK_SCHEMA_SQL);
  await db.exec(WRITE_BACK_SCHEMA_SQL); // idempotent
  await db.exec(`CREATE ROLE app_user NOLOGIN; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;`);
  const store = new PgWriteBackStore((actor, fn) => db.transaction(async tx => {
    await tx.query("SET LOCAL ROLE app_user");
    await tx.query("SELECT set_config('app.current_user_id', $1, true)", [actor.userId]);
    return fn({ query: async (sql: string, params?: unknown[]) => ({ rows: (await tx.query(sql, params as any[])).rows as any[] }) });
  }));
  return { db, store };
}

const ana = { userId: "ana", role: "USER" };
const bob = { userId: "bob", role: "USER" };
const input = (fileRef = "file_1") => ({ sessionId: "s1", docId: "d1", connectionId: "c1", connectorId: "google-drive", fileRef,
  fileName: "MSA.docx", fileKind: "docx" as const, mode: "edit" as const });

test("one apply per file at a time; records are private to their owner; undo is claimed once", async () => {
  const { store } = await database();
  const first = await store.begin(ana, input());
  await assert.rejects(store.begin(ana, input()), WriteBackBusyError);
  await assert.rejects(store.begin(bob, input()), WriteBackBusyError, "busy even for another user of the same file");
  await store.begin(ana, { ...input("file_2"), docId: "d2" }); // other files are not blocked

  const applied = await store.update(ana, first.id, { status: "applied", applied: ["R1"], skipped: [{ id: "R2", clauseRef: "9", reason: "gone" }],
    undo: { kind: "docx", restoreRevisionId: "rev1" }, afterRevision: "rev2" });
  assert.deepEqual(applied.applied, ["R1"]);
  assert.deepEqual(applied.undo, { kind: "docx", restoreRevisionId: "rev1" });

  assert.equal(await store.get(bob, first.id), null, "another user cannot see it");
  assert.equal(await store.claimUndo(bob, first.id), null, "or undo it");
  assert.equal((await store.latestForDoc(ana, "s1", "d1"))!.id, first.id);

  assert.equal((await store.claimUndo(ana, first.id))!.status, "undoing");
  assert.equal(await store.claimUndo(ana, first.id), null, "a second undo click gets nothing");
  await assert.rejects(store.begin(ana, input()), WriteBackBusyError, "no apply while an undo runs");
});

test("an interrupted apply stops blocking the file after a while", async () => {
  const { db, store } = await database();
  const stuck = await store.begin(ana, input());
  await db.query("UPDATE document_write_backs SET updated_at = NOW() - interval '1 hour' WHERE id = $1", [stuck.id]);
  const next = await store.begin(ana, input());
  assert.equal(next.status, "applying");
  assert.equal((await store.get(ana, stuck.id))!.status, "failed");
});

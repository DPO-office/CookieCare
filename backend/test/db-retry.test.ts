import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createRetryingQueryable,
  isTransientDbError,
  withDbRetry,
} from "../src/config/database.js";

test("isTransientDbError recognizes transient socket and Postgres disconnect errors", () => {
  assert.equal(isTransientDbError(Object.assign(new Error("reset"), { code: "ECONNRESET" })), true);
  assert.equal(isTransientDbError(Object.assign(new Error("pipe"), { code: "EPIPE" })), true);
  assert.equal(isTransientDbError(Object.assign(new Error("shutdown"), { code: "57P01" })), true);
  assert.equal(isTransientDbError(Object.assign(new Error("conn failure"), { code: "08006" })), true);
  assert.equal(isTransientDbError(new Error("Connection terminated unexpectedly")), true);
  assert.equal(
    isTransientDbError(new Error("outer failure", { cause: new Error("socket hang up") })),
    true
  );

  assert.equal(isTransientDbError(Object.assign(new Error("duplicate"), { code: "23505" })), false);
  assert.equal(isTransientDbError(Object.assign(new Error("missing table"), { code: "42P01" })), false);
  assert.equal(isTransientDbError(new Error("syntax error at or near SELECT")), false);
  assert.equal(isTransientDbError(null), false);
});

test("withDbRetry retries transient errors and stops on permanent errors or max attempts", async () => {
  let transientCalls = 0;
  const recovered = await withDbRetry(
    async () => {
      transientCalls++;
      if (transientCalls < 3) {
        throw new Error("Connection terminated unexpectedly");
      }
      return "ok";
    },
    { attempts: 3, baseDelayMs: 1, label: "test-recover" }
  );
  assert.equal(recovered, "ok");
  assert.equal(transientCalls, 3);

  let constraintCalls = 0;
  await assert.rejects(
    withDbRetry(
      async () => {
        constraintCalls++;
        throw Object.assign(new Error("duplicate key value violates unique constraint"), {
          code: "23505",
        });
      },
      { attempts: 3, baseDelayMs: 1, label: "test-permanent" }
    ),
    /duplicate key/
  );
  assert.equal(constraintCalls, 1);

  let exhaustedCalls = 0;
  await assert.rejects(
    withDbRetry(
      async () => {
        exhaustedCalls++;
        throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
      },
      { attempts: 3, baseDelayMs: 1, label: "test-exhausted" }
    ),
    /connection reset/
  );
  assert.equal(exhaustedCalls, 3);
});

test("createRetryingQueryable retries transient errors and honors dynamic query monkey-patching", async () => {
  const seenSql: string[] = [];
  let attempt = 0;
  const target = {
    async query(sql: string, params?: unknown[]) {
      attempt++;
      if (attempt === 1) {
        throw new Error("Connection terminated unexpectedly");
      }
      return { rows: [{ sql, params: params ?? null }] };
    },
  };

  const wrapped = createRetryingQueryable(target, "test-queryable");

  // Patch target.query after wrapping (like initQueryLogger patches pool.query at startup)
  const original = target.query.bind(target);
  target.query = async (sql: string, params?: unknown[]) => {
    seenSql.push(sql);
    return original(sql, params);
  };

  const first = await wrapped.query("SELECT $1::int AS n", [42]);
  assert.deepEqual(first.rows, [{ sql: "SELECT $1::int AS n", params: [42] }]);
  assert.deepEqual(seenSql, ["SELECT $1::int AS n", "SELECT $1::int AS n"]);

  const second = await wrapped.query("SELECT 1");
  assert.deepEqual(second.rows, [{ sql: "SELECT 1", params: null }]);
});

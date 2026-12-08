import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { PoolClient } from "pg";
import { applyDatabaseMigrations } from "../scripts/databaseMigrations.js";

test("an up-to-date startup only reads the migration ledger", async () => {
  const db = new PGlite();
  try {
    const statements: string[] = [];
    const client = {
      async query(sql: string, params?: unknown[]) {
        statements.push(sql);
        return db.query(sql, params);
      },
    } as Pick<PoolClient, "query">;
    const first = {
      version: "001",
      async apply(client: Pick<PoolClient, "query">) {
        await client.query("CREATE TABLE example (id integer)");
      },
    };
    await applyDatabaseMigrations(client, [first]);
    statements.length = 0;
    await applyDatabaseMigrations(client, [first]);
    assert.equal(statements.length, 2);
    assert.ok(statements.every(sql => sql.startsWith("SELECT")));

    const second = {
      version: "002",
      async apply(client: Pick<PoolClient, "query">) {
        await client.query("ALTER TABLE example ADD COLUMN label text");
      },
    };
    await applyDatabaseMigrations(client, [first, second]);
    const { rows } = await db.query("SELECT version FROM app_schema_migrations ORDER BY version");
    assert.deepEqual(rows, [{ version: "001" }, { version: "002" }]);
  } finally {
    await db.close();
  }
});

test("failed and incomplete migrations remain pending", async () => {
  const db = new PGlite();
  try {
    const client = { query: db.query.bind(db) } as Pick<PoolClient, "query">;
    const first = { version: "001", apply: async () => {} };
    const failed = {
      version: "002",
      async apply(client: Pick<PoolClient, "query">) {
        await client.query("CREATE TABLE partial_change (id integer)");
        throw new Error("fixture migration failed");
      },
    };
    await applyDatabaseMigrations(client, [first]);
    await assert.rejects(applyDatabaseMigrations(client, [first, failed]), /fixture migration failed/);
    assert.deepEqual((await db.query("SELECT to_regclass('partial_change') AS table_name")).rows,
      [{ table_name: null }]);

    await applyDatabaseMigrations(client, [first, { version: "002", apply: async () => false }]);
    assert.deepEqual((await db.query("SELECT version FROM app_schema_migrations")).rows, [{ version: "001" }]);
  } finally {
    await db.close();
  }
});

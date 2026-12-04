import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";

const migrationFiles = ["001_foundation.sql", "002_durable_uploads.sql", "003_legal_structure.sql",
  "004_workflow_jobs.sql", "005_structure_provider_runs.sql", "006_semantic_relations.sql",
  "007_relation_conditions.sql", "008_review_sets.sql", "009_baseline_locks.sql", "010_source_assembly.sql",
  "011_provision_kinds.sql", "012_review_flags.sql", "013_review_set_flags.sql",
  "014_persisted_graph_edges.sql", "015_search_index_metadata.sql"] as const;

export interface MigrationClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

const MIGRATIONS_SUBPATH = path.join("src", "mastra", "knowledge-base", "ingestion", "storage", "migrations");

/**
 * Next to this module when run from source (tsx, tests). When esbuild bundles the server into
 * backend/server.js, import.meta.url points at the bundle, so also look in the source tree.
 */
function migrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "migrations"),
    path.join(here, MIGRATIONS_SUBPATH),
    path.resolve(process.cwd(), "backend", MIGRATIONS_SUBPATH),
    path.resolve(process.cwd(), MIGRATIONS_SUBPATH),
  ];
  const found = candidates.find(dir => existsSync(path.join(dir, migrationFiles[0])));
  if (!found) throw new Error(`KB migration files not found; looked in: ${candidates.join(", ")}`);
  return found;
}

async function migrationSql(file: string): Promise<string> {
  return readFile(path.join(migrationsDir(), file), "utf8");
}

/** A failed or edited migration fails startup. No best-effort schema changes. */
export async function migrateKnowledgeBase(pool: Pool): Promise<void> {
  const client = await pool.connect();
  let failed: unknown = null;
  try {
    await runMigrations(client);
  } catch (error) {
    failed = error;
    throw error;
  } finally {
    client.release(failed instanceof Error ? failed : failed ? new Error(String(failed)) : undefined);
  }
}

export async function runMigrations(client: MigrationClient): Promise<void> {
  await client.query("BEGIN");
  try {
    const schema = await client.query("SELECT to_regclass('public.users') AS users_table");
    if (!(schema.rows[0] as { users_table?: string | null } | undefined)?.users_table) {
      throw new Error("Application schema is missing; run the explicit db-setup job before KB migrations");
    }
    await client.query("SELECT pg_advisory_xact_lock(hashtext('cookiecare_kb_migrations'))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS kb_schema_migrations (
        version TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const applied = await client.query("SELECT version, checksum FROM kb_schema_migrations");
    const appliedRows = applied.rows as Array<{ version: string; checksum: string }>;
    const known = new Map<string, string>();
    for (const file of migrationFiles) {
      const sql = await migrationSql(file);
      known.set(file, createHash("sha256").update(sql).digest("hex"));
    }
    for (const row of appliedRows) {
      if (known.get(row.version) !== row.checksum) {
        throw new Error(`Unknown or modified KB migration: ${row.version}`);
      }
    }
    for (const file of migrationFiles) {
      if (appliedRows.some(row => row.version === file)) continue;
      await client.query(await migrationSql(file));
      await client.query("INSERT INTO kb_schema_migrations (version, checksum) VALUES ($1, $2)", [file, known.get(file)]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

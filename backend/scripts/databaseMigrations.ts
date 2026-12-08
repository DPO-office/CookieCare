import type { PoolClient } from "pg";

type MigrationClient = Pick<PoolClient, "query">;

export interface DatabaseMigration {
  version: string;
  apply(client: MigrationClient): Promise<void | false>;
}

async function readAppliedVersions(client: MigrationClient): Promise<Set<string> | null> {
  const { rows: [schema] } = await client.query(
    "SELECT to_regclass('public.app_schema_migrations') AS ledger"
  );
  if (!schema.ledger) return null;

  const { rows } = await client.query<{ version: string }>(
    "SELECT version FROM public.app_schema_migrations"
  );
  return new Set(rows.map(row => row.version));
}

export async function applyDatabaseMigrations(
  client: MigrationClient,
  migrations: readonly DatabaseMigration[]
): Promise<void> {
  const applied = await readAppliedVersions(client);
  if (applied && migrations.every(migration => applied.has(migration.version))) {
    console.log("Database migrations are up to date.");
    return;
  }

  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    // Serialize upgrades, including initialization of the migration ledger.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('cookiecare_app_migrations'))");
    const current = await readAppliedVersions(client);
    if (!current) {
      await client.query(`
        CREATE TABLE public.app_schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
    }
    for (const migration of migrations) {
      if (current?.has(migration.version)) continue;
      console.log(`Applying database migration ${migration.version}...`);
      if (await migration.apply(client) === false) {
        await client.query("COMMIT");
        console.warn(`Database migration ${migration.version} is incomplete and will be retried on the next setup.`);
        return;
      }
      await client.query(
        "INSERT INTO public.app_schema_migrations (version) VALUES ($1)",
        [migration.version]
      );
    }
    await client.query("COMMIT");
    console.log("Database migrations applied.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

import { pool } from "../src/config/database.js";
import { config } from "../src/config/index.js";
import argon2 from "argon2";
import type { PoolClient } from "pg";
import { applyDatabaseMigrations, type DatabaseMigration } from "./databaseMigrations.js";
import { applyConnectorsLeaseSchema, applyConnectorsSchema } from "../src/platform/connectors/store/schema.js";
import { applyMcpSchema } from "../src/platform/connectors/mcp/server-store.js";
import { applyWriteBackSchema } from "../src/services/documents/write-back/store.js";

function isConnectionFailure(err: any): boolean {
  return /^(08|57P0[123]$|ECONNRESET$|ECONNREFUSED$|ETIMEDOUT$|EPIPE$)/.test(String(err?.code ?? "")) ||
    /connection (?:terminated|timeout|error)|not queryable|socket hang up|ECONNRESET|ETIMEDOUT/i.test(err?.message ?? "");
}

async function queryWithTimeout(
  client: any,
  text: string,
  params: unknown[] | undefined,
  ms: number
): Promise<any> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Database query timed out after ${ms}ms: ${text.slice(0, 80)}`)),
      ms
    );
  });
  try {
    return await Promise.race([
      params ? client.query(text, params) : client.query(text),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function ensureVectorExtension(client: any): Promise<void> {
  try {
    const installed = await queryWithTimeout(client,
      "SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1", undefined, 8000);
    if (!installed.rowCount) {
      await queryWithTimeout(client, "CREATE EXTENSION IF NOT EXISTS vector", undefined, 15000);
    }
    console.log("pgvector extension is available.");
  } catch (err: any) {
    if (isConnectionFailure(err)) throw err;
    throw new Error(`pgvector extension is required: ${err.message || err}`);
  }
}

// ─── Idempotent column migrations ────────────────────────────────────────────
//
// Every ALTER TABLE in this function uses ADD COLUMN IF NOT EXISTS (or an
// equivalent idempotent guard) so it is safe to run against both a brand-new
// database and one that has been running in production for months.
//
// NEW databases:  setupDb() calls this after completing the full schema setup.
// For existing databases, version 001 reconciles these legacy upgrades once.
// Put future schema changes in a new version in the migrations list.
async function runIdempotentMigrations(client: Pick<PoolClient, "query">): Promise<boolean> {
  console.log("Running idempotent column migrations...");

  let complete = true;
  const bestEffort = async (run: () => Promise<void>, allowedErrors: string[] = []) => {
    await client.query("SAVEPOINT legacy_migration");
    try {
      await run();
    } catch (err: any) {
      if (isConnectionFailure(err)) throw err;
      await client.query("ROLLBACK TO SAVEPOINT legacy_migration");
      if (!allowedErrors.includes(err.code)) complete = false;
      console.warn(`[migrations] Non-fatal migration statement skipped (${err.message}).`);
    }
    await client.query("RELEASE SAVEPOINT legacy_migration");
  };
  const safeQuery = (sql: string, allowedErrors?: string[]) => bestEffort(async () => {
    await queryWithTimeout(client, sql, undefined, 5000);
  }, allowedErrors);

  // Lock timeout so migration statements do not hang if another session holds a lock
  await client.query("SET LOCAL lock_timeout = '3s';");

  // Embedding column type upgrade
  await bestEffort(async () => {
    const embeddingTypeResult = await queryWithTimeout(client, `
      SELECT data_type FROM information_schema.columns
      WHERE table_name = 'legal_document_chunks' AND column_name = 'embedding'
    `, undefined, 5000);
    if (embeddingTypeResult.rows.length === 0 || embeddingTypeResult.rows[0].data_type !== 'USER-DEFINED') {
      await queryWithTimeout(client, "ALTER TABLE legal_document_chunks ALTER COLUMN embedding TYPE vector(768) USING embedding::vector(768);", undefined, 5000);
    }
  });

  // jobs table columns added post-initial-setup
  await safeQuery(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS result JSONB DEFAULT NULL;`);
  await safeQuery(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS error TEXT DEFAULT NULL;`);
  await safeQuery(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;`);

  // Google auth: make password_hash nullable for Google-only users
  await safeQuery(`ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;`);
  await safeQuery(`ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider VARCHAR(50) NOT NULL DEFAULT 'LOCAL';`);
  await safeQuery(`ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub VARCHAR(255) UNIQUE;`);

  // Vault library rows: UI shows dateModified from updated_at
  await safeQuery(`
    ALTER TABLE library_items
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
  `);

  // Vault scope: 'private' = current user only, 'org' = organisation-wide
  await safeQuery(`
    ALTER TABLE library_items
    ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'private'
      CHECK (source IN ('private', 'org'));
  `);

  // Negotiate: original file storage
  const originalFileColumn = await client.query(`
    SELECT 1 FROM pg_attribute WHERE attrelid = 'files'::regclass
      AND attname = 'original_file' AND NOT attisdropped
  `);
  if (!originalFileColumn.rowCount) {
    await client.query("ALTER TABLE files ADD COLUMN IF NOT EXISTS original_file TEXT DEFAULT NULL");
  }

  await client.query(`
    CREATE TABLE IF NOT EXISTS document_structure_artifacts (
      id VARCHAR(255) PRIMARY KEY,
      file_id VARCHAR(255) NOT NULL REFERENCES files(id) ON DELETE CASCADE,
      version_id VARCHAR(255) NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
      user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source_sha256 VARCHAR(64) NOT NULL,
      schema_version VARCHAR(32) NOT NULL,
      parser_name VARCHAR(64) NOT NULL,
      parser_version VARCHAR(64) NOT NULL,
      parser_options JSONB NOT NULL DEFAULT '{}'::jsonb,
      status VARCHAR(32) NOT NULL CHECK (status IN ('queued','processing','ready','needs_review','failed')),
      quality_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
      identity_status VARCHAR(32) NOT NULL DEFAULT 'unverified',
      identity_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
      encrypted_payload TEXT,
      warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
      error TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(version_id, schema_version, parser_version)
    );
  `);
  // Even ADD COLUMN IF NOT EXISTS requests an exclusive table lock.
  const artifactColumns = await client.query(`
    SELECT attname FROM pg_attribute
    WHERE attrelid = 'document_structure_artifacts'::regclass AND NOT attisdropped
      AND attname IN ('identity_status', 'identity_summary')
  `);
  const columns = new Set(artifactColumns.rows.map((row: { attname: string }) => row.attname));
  if (!columns.has("identity_status")) {
    await client.query(`ALTER TABLE document_structure_artifacts ADD COLUMN IF NOT EXISTS identity_status VARCHAR(32) NOT NULL DEFAULT 'unverified';`);
  }
  if (!columns.has("identity_summary")) {
    await client.query(`ALTER TABLE document_structure_artifacts ADD COLUMN IF NOT EXISTS identity_summary JSONB NOT NULL DEFAULT '{}'::jsonb;`);
  }
  await client.query(`
    DO $migration$
    BEGIN
      IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'document_structure_artifacts'::regclass) THEN
        ALTER TABLE document_structure_artifacts ENABLE ROW LEVEL SECURITY;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_policy WHERE polrelid = 'document_structure_artifacts'::regclass
          AND polname = 'document_structure_artifacts_tenant_isolation'
          AND polcmd = '*' AND polpermissive AND polroles = ARRAY[0::oid]
          AND polwithcheck IS NULL
          AND pg_get_expr(polqual, polrelid) = $expected$(((user_id)::text = current_setting('app.current_user_id'::text, true)) OR (current_setting('app.current_user_role'::text, true) = 'ADMIN'::text))$expected$
      ) THEN
        DROP POLICY IF EXISTS document_structure_artifacts_tenant_isolation ON document_structure_artifacts;
        CREATE POLICY document_structure_artifacts_tenant_isolation ON document_structure_artifacts
        USING (user_id = current_setting('app.current_user_id', true) OR
               current_setting('app.current_user_role', true) = 'ADMIN');
      END IF;
    END $migration$;
  `);

  await bestEffort(async () => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS document_evidence_embeddings (
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_id VARCHAR(255) NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        version_id VARCHAR(255) NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
        graph_schema_version VARCHAR(32) NOT NULL,
        embedding_model VARCHAR(128) NOT NULL,
        node_id VARCHAR(512) NOT NULL,
        content_hash VARCHAR(64) NOT NULL,
        embedding vector(768) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, version_id, graph_schema_version, embedding_model, node_id)
      );
      CREATE INDEX IF NOT EXISTS idx_document_evidence_embeddings_lookup
        ON document_evidence_embeddings
        (user_id, file_id, version_id, graph_schema_version, embedding_model);

      CREATE UNIQUE INDEX IF NOT EXISTS uq_document_evidence_embeddings_cache_key
        ON document_evidence_embeddings
        (user_id, file_id, version_id, graph_schema_version, embedding_model, node_id);
      ALTER TABLE document_evidence_embeddings ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS document_evidence_embeddings_tenant_isolation ON document_evidence_embeddings;
      CREATE POLICY document_evidence_embeddings_tenant_isolation ON document_evidence_embeddings
      USING (
        user_id = current_setting('app.current_user_id', true) OR
        current_setting('app.current_user_role', true) = 'ADMIN'
      );
    `);
  });

  // playbook_rules: provenance columns added after initial schema creation.
  //
  // The ALTER TABLE statements for library_item_id, user_id, and rule_ref
  // were originally placed only inside the new-database CREATE TABLE block
  // (setupDb.ts ~line 542), which is skipped for any existing database where
  // the schema is already present (schemaReady = true). As a result, every
  // production database created before these columns were introduced is
  // missing them, causing every PlaybookIngester INSERT to fail with
  // "column rule_ref does not exist". Adding them here ensures they are
  // applied on first `npm run dev` / deploy against any existing DB.
  // All three use ADD COLUMN IF NOT EXISTS so they are fully idempotent.
  await safeQuery(`ALTER TABLE playbook_rules ADD COLUMN IF NOT EXISTS library_item_id VARCHAR(255);`);
  await safeQuery(`ALTER TABLE playbook_rules ADD COLUMN IF NOT EXISTS user_id VARCHAR(255);`);
  await safeQuery(`ALTER TABLE playbook_rules ADD COLUMN IF NOT EXISTS rule_ref VARCHAR(255);`);
  await safeQuery(`CREATE INDEX IF NOT EXISTS idx_playbook_rules_library_item_id ON playbook_rules (library_item_id);`);

  // playbook_rules → library_items FK (safety-net cascade delete).
  //
  // The primary cleanup path is the explicit DELETE in deleteLibraryItem
  // (controllers/libraryItems.ts) — that runs regardless of whether this FK
  // exists. This constraint is a second line of defence so that any direct
  // SQL deletes on library_items (e.g. maintenance scripts, future cascade
  // from users ON DELETE CASCADE) also sweep the child rows automatically.
  //
  // Wrapped in safeQuery so it is silently skipped when:
  //   a) the constraint already exists (idempotent re-run),
  //   b) orphaned rows currently violate referential integrity on an existing
  //      database — the app-layer cleanup in deleteLibraryItem still runs,
  //      and the constraint can be added manually after stale rows are purged
  //      (see migration notes in README / report).
  await safeQuery(`
    ALTER TABLE playbook_rules
      ADD CONSTRAINT fk_playbook_rules_library_item
      FOREIGN KEY (library_item_id)
      REFERENCES library_items(id)
      ON DELETE CASCADE;
  `, ["42710", "23503"]); // Already present, or optional on databases with legacy orphans.

  await client.query(`
    CREATE INDEX IF NOT EXISTS jobs_analysis_history_user_created_idx
    ON jobs (user_id, created_at DESC)
    WHERE type = 'analysis_pac' AND status IN ('completed', 'failed')
  `);
  return complete;
}

async function applyLegacySetup(client: Pick<PoolClient, "query">): Promise<void | false> {
    let complete: boolean;
    await ensureVectorExtension(client);
    console.log("Checking whether the schema already exists...");

    const existing = await queryWithTimeout(
      client,
      `SELECT to_regclass('public.users') AS users_table`,
      undefined,
      10000
    );
    const schemaReady = Boolean(existing.rows[0]?.users_table);

    if (schemaReady) {
      console.log("Database schema already present — running idempotent column migrations.");
      complete = await runIdempotentMigrations(client);
    } else {

    const seedAdminEmail = process.env.LORA_SEED_ADMIN_EMAIL?.trim();
    const seedAdminPassword = process.env.LORA_SEED_ADMIN_PASSWORD;
    if (!seedAdminEmail || !seedAdminPassword || seedAdminPassword.length < 16) {
      throw new Error("First-time database setup requires LORA_SEED_ADMIN_EMAIL and a LORA_SEED_ADMIN_PASSWORD of at least 16 characters");
    }

    console.log("Starting first-time database setup...");

    // Tables Creation
    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(255) PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        name VARCHAR(255) NOT NULL,
        password_hash VARCHAR(255),
        auth_provider VARCHAR(50) NOT NULL DEFAULT 'LOCAL',
        google_sub VARCHAR(255) UNIQUE,
        status VARCHAR(50) DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
        role VARCHAR(50) DEFAULT 'USER',
        approved_at TIMESTAMP WITH TIME ZONE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS folders (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS files (
        id VARCHAR(255) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        name VARCHAR(255),
        type VARCHAR(50) NOT NULL,
        content TEXT NOT NULL,
        creator_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        creator_email VARCHAR(255) NOT NULL,
        is_encrypted BOOLEAN DEFAULT FALSE,
        is_template BOOLEAN DEFAULT FALSE,
        mime_type VARCHAR(255),
        folder_id VARCHAR(255) REFERENCES folders(id) ON DELETE SET NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        versions JSONB DEFAULT '[]'::jsonb,
        signatures JSONB DEFAULT '[]'::jsonb,
        redlines JSONB DEFAULT '[]'::jsonb,
        shared_with JSONB DEFAULT '[]'::jsonb,
        audit_logs JSONB DEFAULT '[]'::jsonb,
        analysis JSONB DEFAULT NULL
      );

      CREATE TABLE IF NOT EXISTS document_versions (
        id VARCHAR(255) PRIMARY KEY,
        file_id VARCHAR(255) NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS document_structure_artifacts (
        id VARCHAR(255) PRIMARY KEY,
        file_id VARCHAR(255) NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        version_id VARCHAR(255) NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        source_sha256 VARCHAR(64) NOT NULL,
        schema_version VARCHAR(32) NOT NULL,
        parser_name VARCHAR(64) NOT NULL,
        parser_version VARCHAR(64) NOT NULL,
        parser_options JSONB NOT NULL DEFAULT '{}'::jsonb,
        status VARCHAR(32) NOT NULL CHECK (status IN ('queued','processing','ready','needs_review','failed')),
        quality_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
        identity_status VARCHAR(32) NOT NULL DEFAULT 'unverified',
        identity_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
        encrypted_payload TEXT,
        warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
        error TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(version_id, schema_version, parser_version)
      );

      CREATE TABLE IF NOT EXISTS legal_document_chunks (
        id SERIAL PRIMARY KEY,
        file_id VARCHAR(255) NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL,
        embedding vector(768),
        metadata JSONB DEFAULT '{}'::jsonb
      );

      -- Lazy, versioned dense index for canonical document-graph evidence units.
      -- Text remains in the encrypted graph artifact; only identity, hash and
      -- embedding are cached here.
      CREATE TABLE IF NOT EXISTS document_evidence_embeddings (
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        file_id VARCHAR(255) NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        version_id VARCHAR(255) NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
        graph_schema_version VARCHAR(32) NOT NULL,
        embedding_model VARCHAR(128) NOT NULL,
        node_id VARCHAR(512) NOT NULL,
        content_hash VARCHAR(64) NOT NULL,
        embedding vector(768) NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, version_id, graph_schema_version, embedding_model, node_id)
      );

      CREATE INDEX IF NOT EXISTS idx_document_evidence_embeddings_lookup
        ON document_evidence_embeddings
        (user_id, file_id, version_id, graph_schema_version, embedding_model);

      CREATE TABLE IF NOT EXISTS library_items (
        id VARCHAR(255) PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(50) NOT NULL,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        tags JSONB DEFAULT '[]'::jsonb,
        details JSONB DEFAULT '{}'::jsonb,
        source VARCHAR(20) NOT NULL DEFAULT 'private' CHECK (source IN ('private', 'org')),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS ai_tools (
        id VARCHAR(255) PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name VARCHAR(255) NOT NULL,
        vendor VARCHAR(255) DEFAULT '',
        category VARCHAR(80) NOT NULL DEFAULT 'other',
        purpose TEXT DEFAULT '',
        owner_name VARCHAR(255) DEFAULT '',
        department VARCHAR(255) DEFAULT '',
        status VARCHAR(50) NOT NULL DEFAULT 'pilot',
        eu_risk VARCHAR(50) NOT NULL DEFAULT 'minimal',
        data_types JSONB DEFAULT '[]'::jsonb,
        model_name VARCHAR(255) DEFAULT '',
        last_reviewed_at DATE,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS website_scans (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        url TEXT NOT NULL,
        scan_type VARCHAR(50) NOT NULL,
        overall_score INTEGER,
        risk_level VARCHAR(50),
        payload JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id VARCHAR(255) PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type VARCHAR(50) NOT NULL,
        status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
        progress INTEGER DEFAULT 0,
        message TEXT,
        payload JSONB DEFAULT '{}'::jsonb,
        result JSONB DEFAULT NULL,
        error TEXT DEFAULT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS agent_execution_logs (
        id SERIAL PRIMARY KEY,
        file_id VARCHAR(255) REFERENCES files(id) ON DELETE CASCADE,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        agent_name VARCHAR(255) NOT NULL,
        task_name VARCHAR(255) NOT NULL,
        execution_path JSONB DEFAULT '[]'::jsonb,
        decisions JSONB DEFAULT '[]'::jsonb,
        confidence_score FLOAT,
        status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS compliance_audit_logs (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        action_type VARCHAR(255) NOT NULL,
        prompt TEXT,
        context_files JSONB DEFAULT '[]'::jsonb,
        ai_response TEXT,
        metadata JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- Drafting pipeline: clause catalog and template mappings
      CREATE TABLE IF NOT EXISTS clause_catalog (
        id VARCHAR(255) PRIMARY KEY,
        organization_id VARCHAR(255),
        clause_type VARCHAR(255) NOT NULL,
        contract_type VARCHAR(255),
        jurisdiction VARCHAR(255),
        industry VARCHAR(255),
        status VARCHAR(50) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
        raw_text TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- Vault template ingest (TemplateIngester) + TemplateRetriever
      CREATE TABLE IF NOT EXISTS contract_templates (
        id VARCHAR(255) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        contract_type VARCHAR(255) NOT NULL,
        jurisdiction VARCHAR(255),
        status VARCHAR(50) NOT NULL DEFAULT 'active',
        content TEXT NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_contract_templates_type_status
        ON contract_templates (contract_type, status);

      -- Playbook PDF ingest (PlaybookIngester) + PlaybookRetriever
      CREATE TABLE IF NOT EXISTS playbook_rules (
        id VARCHAR(255) PRIMARY KEY,
        organization_id VARCHAR(255),
        contract_type VARCHAR(255),
        topic VARCHAR(255) NOT NULL,
        risk_level VARCHAR(50),
        standard_position TEXT NOT NULL DEFAULT '',
        fallback_positions JSONB NOT NULL DEFAULT '[]'::jsonb,
        walk_away_condition TEXT NOT NULL DEFAULT '',
        trigger_patterns JSONB NOT NULL DEFAULT '[]'::jsonb,
        remediation_strategy TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_playbook_rules_contract_type
        ON playbook_rules (contract_type);

      -- Tenant scoping for playbooks (idempotent for existing DBs)
      ALTER TABLE playbook_rules ADD COLUMN IF NOT EXISTS organization_id VARCHAR(255);

      -- Provenance link back to the source rulebook (library_items row) and its
      -- owner. Without this, rules extracted from an uploaded playbook could not
      -- be scoped to the rulebook the user selects in Negotiate, and rule ids
      -- (e.g. R-IP-001) collided across different playbooks. New rows store a
      -- namespaced id ("<library_item_id>::<rule_ref>") and carry the link here.
      ALTER TABLE playbook_rules ADD COLUMN IF NOT EXISTS library_item_id VARCHAR(255);
      ALTER TABLE playbook_rules ADD COLUMN IF NOT EXISTS user_id VARCHAR(255);
      ALTER TABLE playbook_rules ADD COLUMN IF NOT EXISTS rule_ref VARCHAR(255);

      CREATE INDEX IF NOT EXISTS idx_playbook_rules_library_item_id
        ON playbook_rules (library_item_id);

      -- Draft workflow save / refine (saveStep, drafting-handler, negotiate)
      CREATE TABLE IF NOT EXISTS draft_state_ledger (
        document_id VARCHAR(255) NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        state_snapshot_json JSONB NOT NULL,
        formatted_text TEXT NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (document_id, version)
      );

      -- Analysis PAC session ledger (resume ASK + audit reproducibility)
      CREATE TABLE IF NOT EXISTS analysis_state_ledger (
        session_id VARCHAR(255) NOT NULL,
        version INTEGER NOT NULL,
        state_snapshot_json JSONB NOT NULL,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (session_id, version)
      );

      CREATE INDEX IF NOT EXISTS idx_analysis_state_ledger_session
        ON analysis_state_ledger (session_id);

      CREATE TABLE IF NOT EXISTS analysis_org_memory (
        org_id VARCHAR(255) PRIMARY KEY,
        profile_json JSONB NOT NULL,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- Append-only backlog of Tier C (web-assisted) lookups — no dashboard yet
      CREATE TABLE IF NOT EXISTS analysis_tier_c_log (
        id BIGSERIAL PRIMARY KEY,
        org_id VARCHAR(255),
        query TEXT NOT NULL,
        resolved BOOLEAN NOT NULL DEFAULT FALSE,
        source_url TEXT,
        session_id VARCHAR(255),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_analysis_tier_c_log_org
        ON analysis_tier_c_log (org_id, created_at DESC);

      -- Append-only authoring backlog for not_authored coverage gaps
      CREATE TABLE IF NOT EXISTS analysis_authoring_backlog_log (
        id BIGSERIAL PRIMARY KEY,
        org_id VARCHAR(255),
        session_id VARCHAR(255),
        target TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT 'not_authored',
        work_unit_id VARCHAR(255),
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_analysis_authoring_backlog_org
        ON analysis_authoring_backlog_log (org_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS template_clause_mappings (
        template_id VARCHAR(255) NOT NULL REFERENCES contract_templates(id) ON DELETE CASCADE,
        clause_id VARCHAR(255) NOT NULL REFERENCES clause_catalog(id) ON DELETE CASCADE,
        PRIMARY KEY (template_id, clause_id)
      );


    `);

    // Idempotent column migrations — shared with the existing-database path.
    // These are all ADD COLUMN IF NOT EXISTS / idempotent guards so running
    // them on a brand-new schema is safe and produces the same final state.
    complete = await runIdempotentMigrations(client);

    // Seed Admin
    const hashedSeedPassword = await argon2.hash(seedAdminPassword);
    await client.query(`
      INSERT INTO users (id, email, name, password_hash, status, role, approved_at)
      VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
      ON CONFLICT (email) DO NOTHING;
    `, ["supreme_admin_id", seedAdminEmail, "LORA Admin", hashedSeedPassword, "APPROVED", "ADMIN"]);

    // RLS Policy Setup
    const rlsTables = [
      'files', 'folders', 'library_items', 'legal_document_chunks', 'document_evidence_embeddings',
      'website_scans', 'jobs', 'agent_execution_logs', 'compliance_audit_logs',
      'document_versions', 'document_structure_artifacts', 'ai_tools'
    ];
    for (const table of rlsTables) {
      await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      await client.query(`DROP POLICY IF EXISTS ${table}_tenant_isolation ON ${table};`);

      let ownerColumn;
      if (table === 'files') {
        ownerColumn = 'creator_id';
      } else if (table === 'document_versions') {
        // Linked to files, which has creator_id
        await client.query(`
          CREATE POLICY ${table}_tenant_isolation ON ${table}
          USING (
            (EXISTS (SELECT 1 FROM files WHERE files.id = ${table}.file_id AND files.creator_id = current_setting('app.current_user_id', true))) OR
            (current_setting('app.current_user_role', true) = 'ADMIN')
          );
        `);
        continue;
      } else if (table === 'document_structure_artifacts') {
        ownerColumn = 'user_id';
      } else {
        ownerColumn = 'user_id';
      }

      await client.query(`
        CREATE POLICY ${table}_tenant_isolation ON ${table}
        USING (
          (${ownerColumn} = current_setting('app.current_user_id', true)) OR
          (current_setting('app.current_user_role', true) = 'ADMIN')
        );
      `);
    }

    }

    // ── Seed Prompt & Question Library items (idempotent) ─────────────────
    // These are scoped to the admin user so they appear in the Vault Repository.
    // ON CONFLICT DO NOTHING means re-running setup never duplicates them.
    const adminId = "supreme_admin_id";
    const admin = await client.query("SELECT 1 FROM users WHERE id = $1", [adminId]);
    if (!admin.rowCount) {
      console.log("Seed admin is absent; skipping optional prompt and question library seeds.");
      return complete ? undefined : false;
    }

    const prompts = [
      ["lib_prompt_01", "Review Confidentiality Obligations",        "prompts", "Confidentiality", "Analyse all confidentiality and non-disclosure obligations in the agreement. Identify the scope, duration, permitted disclosures, and whether the obligations are mutual or one-sided. Flag any clause that is overly broad, missing a survival period, or lacks adequate remedies for breach."],
      ["lib_prompt_02", "Detect Liability Risks",                    "prompts", "Liability",       "Identify every clause that limits, excludes, or caps liability. Assess whether the liability cap is commercially reasonable, whether consequential loss exclusions are balanced, and whether any party bears disproportionate exposure. Highlight indemnification obligations and gross-negligence carve-outs."],
      ["lib_prompt_03", "Identify Missing Clauses",                  "prompts", "Completeness",    "Review the agreement and list standard clauses that are absent. Common missing clauses include: limitation of liability, force majeure, dispute resolution, governing law, entire agreement, data protection obligations, and anti-bribery provisions. For each missing clause, explain the risk it creates."],
      ["lib_prompt_04", "Review Payment Obligations",                "prompts", "Finance",         "Extract all payment terms: amounts, milestones, due dates, late-payment penalties, invoicing requirements, and currency. Identify clauses that allow unilateral fee changes, vague pricing, or unfair penalty structures. Assess whether payment terms are commercially balanced."],
      ["lib_prompt_05", "GDPR Compliance Review",                    "prompts", "GDPR",            "Analyse the agreement for GDPR compliance. Check for lawful basis of processing, data subject rights, processor obligations (Article 28), cross-border transfer mechanisms, data breach notification timelines, and retention policies. Identify gaps and recommend specific clause improvements."],
      ["lib_prompt_06", "Data Processing Review",                    "prompts", "Data",            "Examine all data processing provisions. Verify that the processor obligations are clearly defined, sub-processor approval mechanisms exist, data security standards are specified, audit rights are included, and deletion or return of data on termination is addressed."],
      ["lib_prompt_07", "Contract Inconsistency Detection",          "prompts", "Drafting",        "Scan the entire agreement for internal inconsistencies: conflicting definitions, cross-reference errors, contradictory obligations between clauses, inconsistent use of defined terms, and schedule conflicts with the main body. List every inconsistency with the relevant clause numbers."],
      ["lib_prompt_08", "Vendor Risk Review",                        "prompts", "Vendor",          "Assess the agreement from the perspective of vendor risk management. Examine subcontracting rights, service level commitments, step-in rights, business continuity obligations, insurance requirements, and exit provisions. Identify clauses that create excessive dependency on the vendor."],
      ["lib_prompt_09", "Termination Clause Review",                 "prompts", "Termination",     "Analyse all termination provisions: termination for cause, termination for convenience, notice periods, consequences of termination, survival clauses, and wind-down obligations. Flag clauses where one party has disproportionate termination rights or where termination triggers are vague."],
      ["lib_prompt_10", "Intellectual Property Rights Review",       "prompts", "IP",              "Identify and assess all intellectual property provisions. Clarify ownership of deliverables, background IP, foreground IP, licence grants, restrictions on use, moral rights waivers, and IP indemnification obligations. Flag any clause that inadvertently assigns IP to the counterparty."],
    ];

    const questions = [
      ["lib_ques_01", "What are the major legal risks?",                "questions", "Risk",           "What are the major legal risks in this agreement and which clauses create the most exposure?"],
      ["lib_ques_02", "Which clauses are missing?",                     "questions", "Completeness",   "Which standard clauses are missing from this agreement and what risk does each omission create?"],
      ["lib_ques_03", "Are liabilities balanced?",                      "questions", "Liability",      "Are the liability and indemnification obligations balanced between the parties, or does one party bear disproportionate exposure?"],
      ["lib_ques_04", "Is the agreement GDPR compliant?",               "questions", "GDPR",           "Does this agreement meet GDPR requirements? Identify any gaps in data protection obligations, processor clauses, or cross-border transfer mechanisms."],
      ["lib_ques_05", "What negotiation points exist?",                  "questions", "Negotiation",    "What are the most commercially important clauses to negotiate? Which provisions should be prioritised in a redline discussion?"],
      ["lib_ques_06", "Are termination clauses fair?",                   "questions", "Termination",    "Are the termination rights balanced? Does either party have unreasonably broad rights to terminate, and what are the financial consequences?"],
      ["lib_ques_07", "Does the agreement expose financial risk?",       "questions", "Finance",        "Does this agreement create unexpected financial exposure? Identify penalty clauses, unlimited liability provisions, payment obligations, and unfavourable pricing terms."],
      ["lib_ques_08", "Are confidentiality obligations sufficient?",     "questions", "Confidentiality","Are the confidentiality obligations adequate? Do they survive termination, cover all sensitive information, and provide proper remedies for breach?"],
      ["lib_ques_09", "Which clauses should be revised?",               "questions", "Drafting",       "Which clauses are ambiguous, poorly drafted, or likely to cause disputes? Provide specific redline suggestions for improvement."],
      ["lib_ques_10", "Summarise compliance concerns.",                 "questions", "Compliance",     "Provide a concise compliance summary: which regulations apply to this agreement, what obligations they impose, and where the agreement currently falls short."],
    ];

    for (const [id, name, type, tags, details] of prompts) {
      await client.query(
        `INSERT INTO library_items (id, user_id, type, name, description, tags, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [id, adminId, type, name, name, JSON.stringify([tags]), JSON.stringify(details)]
      );
    }

    for (const [id, name, type, tags, details] of questions) {
      await client.query(
        `INSERT INTO library_items (id, user_id, type, name, description, tags, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [id, adminId, type, name, name, JSON.stringify([tags]), JSON.stringify(details)]
      );
    }

    console.log("Prompt and Question library seeds applied.");
    return complete ? undefined : false;
}

// Keep the legacy baseline stable. Add a new version for each future database change.
const migrations: readonly DatabaseMigration[] = [
  { version: "001_legacy_setup", apply: applyLegacySetup },
  { version: "002_connectors", apply: applyConnectorsSchema },
  { version: "003_mcp_connectors", apply: applyMcpSchema },
  { version: "004_connector_refresh_lease", apply: applyConnectorsLeaseSchema },
  { version: "005_document_write_backs", apply: applyWriteBackSchema },
];

async function setupDb(): Promise<void> {
  if (config.skipDb) {
    console.log("SKIP_DB=true — skipping database setup.");
    return;
  }

  const client = await pool.connect();
  try {
    await applyDatabaseMigrations(client, migrations);
  } catch (err: any) {
    console.error("Database setup failed:", err?.message || err);
    throw err;
  } finally {
    try {
      client.release(true);
    } catch {
      // ignore
    }
  }
}

try {
  for (let attempt = 1; ; attempt++) {
    try {
      await setupDb();
      break;
    } catch (err: any) {
      const lockTimeout = err?.code === "55P03";
      if (attempt >= 5 || (!lockTimeout && !isConnectionFailure(err))) throw err;
      const delay = 2000 * 2 ** (attempt - 1);
      console.warn(`${lockTimeout ? "Migration lock is busy." : "Database connection unavailable."} Retrying setup with a fresh connection in ${delay}ms.`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
} finally {
  await pool.end();
}

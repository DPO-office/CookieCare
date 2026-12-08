/**
 * Connector tables. Applied by scripts/setupDb.ts as migration "002_connectors"; every statement is idempotent.
 *
 * - connector_connections: one row per connected account. Never holds secrets, so listing connections can never leak
 *   a token. Rows are kept after a disconnect (status "revoked") for the audit trail.
 * - connector_credentials: the sealed token set, one row per connection, deleted on disconnect. Separate table so
 *   ordinary queries cannot select secrets by accident.
 * - connector_oauth_states: one-time OAuth `state` values for the sign-in redirect. Only a SHA-256 hash of the state is
 *   stored, and the PKCE verifier is sealed, so a database read cannot be replayed into a sign-in. `binding_hash` ties
 *   the sign-in to the browser that started it (an HttpOnly cookie), so a sign-in link cannot be finished by someone else.
 * - connector_audit_log: append-only record of every connector action.
 *
 * Row-level security limits connection and credential rows to their owner. There is deliberately no ADMIN bypass:
 * an administrator has no business reading another user's tokens. RLS is FORCEd so it also applies when the app
 * connects as the tables' owner (Postgres otherwise exempts owners); the store sets app.current_user_id on every call. The OAuth state table has no RLS because the
 * callback must find the state before it knows the user; it holds no usable secret.
 */
export const CONNECTORS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS connector_connections (
  id                  VARCHAR(64)  PRIMARY KEY,
  owner_type          VARCHAR(16)  NOT NULL DEFAULT 'user' CHECK (owner_type IN ('user')),
  owner_id            VARCHAR(255) NOT NULL,
  connector_id        VARCHAR(64)  NOT NULL,
  external_account_id VARCHAR(255) NOT NULL,
  account_label       VARCHAR(320),
  status              VARCHAR(32)  NOT NULL CHECK (status IN ('active', 'reauth_required', 'revoked')),
  granted_scopes      TEXT[]       NOT NULL DEFAULT '{}',
  settings            JSONB        NOT NULL DEFAULT '{}'::jsonb,
  created_by          VARCHAR(255) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  last_used_at        TIMESTAMPTZ,
  last_error          TEXT,
  CONSTRAINT connector_connections_account_unique UNIQUE (owner_type, owner_id, connector_id, external_account_id)
);
CREATE INDEX IF NOT EXISTS connector_connections_owner_idx ON connector_connections (owner_type, owner_id);

CREATE TABLE IF NOT EXISTS connector_credentials (
  connection_id    VARCHAR(64)  PRIMARY KEY REFERENCES connector_connections(id) ON DELETE CASCADE,
  owner_id         VARCHAR(255) NOT NULL,
  sealed_tokens    TEXT         NOT NULL,
  key_id           VARCHAR(32)  NOT NULL,
  access_expires_at TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS connector_oauth_states (
  state_hash      CHAR(64)     PRIMARY KEY,
  owner_type      VARCHAR(16)  NOT NULL DEFAULT 'user',
  owner_id        VARCHAR(255) NOT NULL,
  connector_id    VARCHAR(64)  NOT NULL,
  sealed_verifier TEXT         NOT NULL,
  binding_hash    CHAR(64)     NOT NULL,
  login_hint      VARCHAR(320),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ  NOT NULL,
  consumed_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS connector_oauth_states_expiry_idx ON connector_oauth_states (expires_at);

CREATE TABLE IF NOT EXISTS connector_audit_log (
  id            BIGSERIAL    PRIMARY KEY,
  owner_id      VARCHAR(255) NOT NULL,
  actor_id      VARCHAR(255) NOT NULL,
  connection_id VARCHAR(64),
  connector_id  VARCHAR(64)  NOT NULL,
  action        VARCHAR(64)  NOT NULL,
  target        VARCHAR(512),
  outcome       VARCHAR(16)  NOT NULL CHECK (outcome IN ('ok', 'error')),
  error_code    VARCHAR(64),
  bytes         BIGINT,
  duration_ms   INTEGER,
  module        VARCHAR(64),
  correlation_id VARCHAR(255),
  metadata      JSONB        NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS connector_audit_log_owner_idx ON connector_audit_log (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS connector_audit_log_connection_idx ON connector_audit_log (connection_id, created_at DESC);

ALTER TABLE connector_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_connections FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS connector_connections_owner ON connector_connections;
CREATE POLICY connector_connections_owner ON connector_connections
  USING (owner_type = 'user' AND owner_id = current_setting('app.current_user_id', true))
  WITH CHECK (owner_type = 'user' AND owner_id = current_setting('app.current_user_id', true));

ALTER TABLE connector_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_credentials FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS connector_credentials_owner ON connector_credentials;
CREATE POLICY connector_credentials_owner ON connector_credentials
  USING (owner_id = current_setting('app.current_user_id', true))
  WITH CHECK (owner_id = current_setting('app.current_user_id', true));

ALTER TABLE connector_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE connector_audit_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS connector_audit_log_owner ON connector_audit_log;
CREATE POLICY connector_audit_log_owner ON connector_audit_log
  USING (owner_id = current_setting('app.current_user_id', true)
         OR current_setting('app.current_user_role', true) = 'ADMIN')
  WITH CHECK (owner_id = current_setting('app.current_user_id', true));

-- Where an imported document came from, so a report can cite the exact revision that was read.
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_connector     VARCHAR(64);
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_connection_id VARCHAR(64);
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_ref           VARCHAR(255);
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_revision      VARCHAR(64);
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_modified_at   TIMESTAMPTZ;
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_url           TEXT;
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_exported_from VARCHAR(255);
ALTER TABLE files ADD COLUMN IF NOT EXISTS content_sha256       CHAR(64);
ALTER TABLE files ADD COLUMN IF NOT EXISTS source_fetched_at    TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS files_source_lookup_idx ON files (creator_id, source_connector, source_ref, source_revision)
  WHERE source_ref IS NOT NULL;
`;

/**
 * Refresh leases (migration "004_connector_refresh_lease"): one process at a time refreshes a token, without holding a
 * transaction open across the call to the provider. An expired lease can be taken over, so nothing stays stuck.
 */
export const CONNECTORS_LEASE_SQL = `
ALTER TABLE connector_credentials ADD COLUMN IF NOT EXISTS refresh_lease_id    VARCHAR(64);
ALTER TABLE connector_credentials ADD COLUMN IF NOT EXISTS refresh_lease_until TIMESTAMPTZ;
`;

export async function applyConnectorsSchema(client: { query(sql: string): Promise<unknown> }): Promise<void> {
  await client.query(CONNECTORS_SCHEMA_SQL);
  await client.query(CONNECTORS_LEASE_SQL);
}

export async function applyConnectorsLeaseSchema(client: { query(sql: string): Promise<unknown> }): Promise<void> {
  await client.query(CONNECTORS_LEASE_SQL);
}

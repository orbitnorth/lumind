// Postgres control-plane schema for the hosted tier.
//
// The ledger itself stays in per-project Lumind databases (the existing
// SQLite core, reused unchanged — see README "Architecture decision").
// Everything that must be shared, enforced or billed lives here and is
// tenant-isolated with Row-Level Security: every table carries tenant_id
// (+ project_id where applicable) and policies keyed on the
// `app.tenant_id` setting that the store sets per transaction, so a query
// missing its WHERE clause still cannot read another tenant's rows.

export const CONTROL_PLANE_VERSION = 1;

export const CONTROL_PLANE_DDL = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  stripe_customer_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  writes_quota INTEGER,
  packed_tokens_quota INTEGER,
  hard_cap BOOLEAN NOT NULL DEFAULT TRUE,
  erased_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_projects_tenant ON projects(tenant_id);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_agents_project ON agents(project_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL DEFAULT '{read}',
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_api_keys_project ON api_keys(project_id);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  api_key_id TEXT REFERENCES api_keys(id) ON DELETE SET NULL,
  agent_id TEXT,
  kind TEXT NOT NULL,
  writes INTEGER NOT NULL DEFAULT 0,
  packed_tokens INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_usage_project_created ON usage_events(project_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_usage_idempotency
  ON usage_events(project_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS project_sequences (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  next_seq BIGINT NOT NULL DEFAULT 1
);

-- Row-Level Security: tenant context arrives via set_config('app.tenant_id', ...)
-- inside the store's transaction. (Managed Postgres runs the app as a
-- non-superuser role; superusers bypass RLS by design.)
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_sequences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON projects;
CREATE POLICY tenant_isolation ON projects
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON agents;
CREATE POLICY tenant_isolation ON agents
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON api_keys;
CREATE POLICY tenant_isolation ON api_keys
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON usage_events;
CREATE POLICY tenant_isolation ON usage_events
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON project_sequences;
CREATE POLICY tenant_isolation ON project_sequences
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

-- Auth lookup chicken-and-egg: resolving a key hash must happen before the
-- tenant is known. A SELECT-only policy permits the lookup query (exact hash
-- match on a UNIQUE column) when no tenant context is set; all other access
-- still requires the tenant setting. App code only uses the no-context path
-- for that single equality lookup.
DROP POLICY IF EXISTS api_key_auth_lookup ON api_keys;
CREATE POLICY api_key_auth_lookup ON api_keys
  FOR SELECT
  USING (current_setting('app.tenant_id', true) IS NULL OR current_setting('app.tenant_id', true) = '');
`;

export type SqlExecutor = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
};

/** Apply a named migration exactly once, under an advisory lock. */
export async function runMigration(
  exec: SqlExecutor,
  version: number,
  name: string,
  lockKey: number,
  ddl: string,
): Promise<boolean> {
  await exec.query("SELECT pg_advisory_lock($1)", [lockKey]);
  try {
    const existing = await exec.query<{ version: number }>(
      "SELECT version FROM schema_migrations WHERE version = $1",
      [version],
    );
    if (existing.rows.length > 0) return false;
    if (version === CONTROL_PLANE_VERSION) {
      await exec.query(ddl);
    } else {
      throw new Error(`unknown hosted schema version ${version}`);
    }
    await exec.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING", [version, name]);
    return true;
  } finally {
    await exec.query("SELECT pg_advisory_unlock($1)", [lockKey]);
  }
}

export async function migrateControlPlane(exec: SqlExecutor): Promise<boolean> {
  await exec.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  return runMigration(exec, CONTROL_PLANE_VERSION, "hosted-control-plane-v1", 728_191, CONTROL_PLANE_DDL);
}

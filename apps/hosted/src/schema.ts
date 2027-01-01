// Postgres control-plane schema for the hosted tier.
//
// The ledger itself stays in per-project Lumind databases (the existing
// SQLite core, reused unchanged — see README "Architecture decision").
// Everything that must be shared, enforced or billed lives here and is
// tenant-isolated with Row-Level Security: every table carries tenant_id
// (+ project_id where applicable) and policies keyed on the
// `app.tenant_id` setting that the store sets per transaction, so a query
// missing its WHERE clause still cannot read another tenant's rows.

export const CONTROL_PLANE_VERSION = 2;

export const CONTROL_PLANE_DDL = `
-- pgvector is only needed for the future embeddings table; tolerate plain
-- Postgres (tests/dev) where the extension is unavailable.
DO $$ BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'pgvector extension unavailable, continuing without it';
END $$;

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

/**
 * Version 1.1: per-project ledger tables on Postgres (mirrored from the
 * per-project Lumind databases by the API layer — see store.ts). Column
 * shapes deliberately mirror the SQLite core schema (ISO text timestamps)
 * so a memory row round-trips losslessly.
 */
export const LEDGER_DDL_V2 = `
CREATE TABLE IF NOT EXISTS ledger_memories (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  agent_id TEXT,
  scope_key TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  source_json TEXT,
  valid_at TEXT NOT NULL,
  invalid_at TEXT,
  created_at TEXT NOT NULL,
  expired_at TEXT,
  status TEXT NOT NULL,
  sensitivity TEXT NOT NULL DEFAULT 'normal',
  importance REAL NOT NULL DEFAULT 0.5,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  scores_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  legal_hold BOOLEAN NOT NULL DEFAULT FALSE,
  derived_from TEXT,
  PRIMARY KEY (tenant_id, project_id, id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_memories_project_status ON ledger_memories(project_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_ledger_memories_agent ON ledger_memories(project_id, agent_id);

CREATE TABLE IF NOT EXISTS ledger_events (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL DEFAULT 'hosted',
  at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_ledger_events_entity ON ledger_events(project_id, entity_id, seq);

CREATE TABLE IF NOT EXISTS ledger_reviews (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  related_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT NOT NULL,
  proposed_action TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT,
  PRIMARY KEY (tenant_id, project_id, id)
);

CREATE TABLE IF NOT EXISTS ledger_retrievals (
  tenant_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  query_hash TEXT NOT NULL,
  budget_tokens INTEGER NOT NULL,
  used_tokens INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, project_id, request_id)
);

ALTER TABLE ledger_memories ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_retrievals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON ledger_memories;
CREATE POLICY tenant_isolation ON ledger_memories
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON ledger_events;
CREATE POLICY tenant_isolation ON ledger_events
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON ledger_reviews;
CREATE POLICY tenant_isolation ON ledger_reviews
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON ledger_retrievals;
CREATE POLICY tenant_isolation ON ledger_retrievals
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
`;

export const CONTROL_PLANE_MIGRATIONS: Array<{ version: number; name: string; ddl: string }> = [
  { version: 1, name: "hosted-control-plane-v1", ddl: CONTROL_PLANE_DDL },
  { version: 2, name: "hosted-ledger-tables-v2", ddl: LEDGER_DDL_V2 },
];

export type SqlExecutor = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
};

/** Apply one named migration exactly once, under an advisory lock. */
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
    await exec.query(ddl);
    await exec.query("INSERT INTO schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING", [version, name]);
    return true;
  } finally {
    await exec.query("SELECT pg_advisory_unlock($1)", [lockKey]);
  }
}

/** Apply all pending control-plane migrations in version order. Returns applied versions. */
export async function migrateControlPlane(exec: SqlExecutor): Promise<number[]> {
  await exec.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
  const applied: number[] = [];
  for (const migration of CONTROL_PLANE_MIGRATIONS) {
    if (migration.version > CONTROL_PLANE_VERSION) continue;
    const did = await runMigration(exec, migration.version, migration.name, 728_191 + migration.version, migration.ddl);
    if (did) applied.push(migration.version);
  }
  return applied;
}

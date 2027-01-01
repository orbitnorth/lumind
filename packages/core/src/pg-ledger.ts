import type { LedgerDb, RunResult } from "./ledger.ts";

type PgPool = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
  connect: () => Promise<PgClient>;
  end?: () => Promise<void>;
};
type PgClient = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number }>;
  release: () => void;
};

export type PgLedgerOptions = {
  connectionString: string;
  pool?: unknown;
  tenantId?: string;
  projectId?: string;
};

/**
 * Postgres-backed LedgerDb. Lazy-connects on first use.
 * Single-tenant by default (tenantId='local', projectId='default') - the Lumind
 * schema is the same SQLite-shaped ledger schema; for multi-tenant hosted use
 * the hosted service applies its own tenant scoping.
 */
export class PgLedgerDb implements LedgerDb {
  readonly kind = "postgres" as const;
  private pool: PgPool | null = null;
  private poolPromise: Promise<PgPool> | null = null;
  private client: PgClient | null = null; // active tx client
  private opts: PgLedgerOptions;
  private schemaReady: Promise<void> | null = null;

  constructor(opts: PgLedgerOptions) {
    this.opts = opts;
  }

  private async getPool(): Promise<PgPool> {
    if (this.pool) return this.pool;
    if (this.poolPromise) return this.poolPromise;
    this.poolPromise = (async () => {
      if (this.opts.pool) {
        this.pool = this.opts.pool as PgPool;
        return this.pool;
      }
      // dynamic import so pg stays an optional peer dep
      const mod = await import("pg");
      const Pool = (mod as any).Pool ?? (mod as any).default?.Pool;
      this.pool = new Pool({ connectionString: this.opts.connectionString }) as PgPool;
      return this.pool;
    })();
    return this.poolPromise;
  }

  private convertSql(sql: string): string {
    // $n placeholders
    let i = 0;
    let out = "";
    let inStr: string | null = null;
    let esc = false;
    for (let p = 0; p < sql.length; p++) {
      const ch = sql[p]!;
      if (esc) { out += ch; esc = false; continue; }
      if (ch === "\\") { out += ch; esc = true; continue; }
      if (inStr) {
        out += ch;
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "'" || ch === '"') { inStr = ch; out += ch; continue; }
      if (ch === "?") { i++; out += `$${i}`; continue; }
      out += ch;
    }

    // INSERT OR REPLACE / OR IGNORE
    out = out.replace(/INSERT\s+OR\s+REPLACE\s+INTO/gi, "INSERT INTO");
    out = out.replace(/INSERT\s+OR\s+IGNORE\s+INTO/gi, "INSERT INTO");

    // Handle specific upserts by table when ON CONFLICT is missing.
    if (/INSERT\s+INTO\s+memory_facts\s*\(/i.test(out) && !/ON CONFLICT/i.test(out)) {
      out = out + " ON CONFLICT (id) DO UPDATE SET memory_id=EXCLUDED.memory_id, scope_key=EXCLUDED.scope_key, kind=EXCLUDED.kind, subject=EXCLUDED.subject, predicate=EXCLUDED.predicate, object=EXCLUDED.object, value_text=EXCLUDED.value_text, valid_at=EXCLUDED.valid_at, invalid_at=EXCLUDED.invalid_at, confidence=EXCLUDED.confidence, created_at=EXCLUDED.created_at";
    }
    if (/INSERT\s+INTO\s+memory_episodes\s*\(/i.test(out) && !/ON CONFLICT/i.test(out)) {
      out = out + " ON CONFLICT (id) DO UPDATE SET memory_id=EXCLUDED.memory_id, scope_key=EXCLUDED.scope_key, content=EXCLUDED.content, occurred_at=EXCLUDED.occurred_at, created_at=EXCLUDED.created_at";
    }
    if (/INSERT\s+INTO\s+memory_entities\s*\(/i.test(out) && !/ON CONFLICT/i.test(out)) {
      out = out + " ON CONFLICT (id) DO NOTHING";
    }

    // json_extract(metadata_json, '$.field') -> (metadata_json::jsonb ->> 'field')
    out = out.replace(/json_extract\(\s*metadata_json\s*,\s*'\$\.([a-zA-Z0-9_]+)'\s*\)/g, "(metadata_json::jsonb ->> '$1')");

    // RETURNING id for inserts that need lastInsertRowid
    if (/^\s*INSERT\s+INTO\s+(reviews|ledger_events|memory_versions|memory_edges|policy_decisions)\s+/i.test(out) && !/RETURNING/i.test(out)) {
      out = out + " RETURNING id";
    }

    return out;
  }

  private param(v: unknown): unknown {
    if (v instanceof Uint8Array) return Buffer.from(v);
    return v === undefined ? null : v;
  }

  private async ensureReady(): Promise<void> {
    if (!this.schemaReady) this.schemaReady = this.ensureSchema();
    return this.schemaReady;
  }

  private async execQuery<T = any>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    await this.ensureReady();
    const q = this.convertSql(sql);
    const p = params.map((v) => this.param(v));
    const runner = this.client ?? await this.getPool();
    const res = await runner.query(q, p);
    return { rows: res.rows as T[], rowCount: res.rowCount ?? 0 };
  }

  async run(sql: string, ...params: unknown[]): Promise<RunResult> {
    const res = await this.execQuery(sql, params);
    const row = res.rows[0] as any;
    const last = row?.id ?? undefined;
    return { changes: res.rowCount ?? 0, lastInsertRowid: last };
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    const res = await this.execQuery<T>(sql, params);
    return res.rows[0];
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const res = await this.execQuery<T>(sql, params);
    return res.rows;
  }

  async exec(sql: string): Promise<void> {
    const pool = await this.getPool();
    const q = this.convertSql(sql);
    await pool.query(q);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const pool = await this.getPool();
    if (this.client) {
      // nested - just run (pg savepoints would be better but rare here)
      return fn();
    }
    const client = await pool.connect();
    this.client = client;
    try {
      await client.query("BEGIN");
      const result = await fn();
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try { await client.query("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    } finally {
      this.client = null;
      client.release();
    }
  }

  async ensureSchema(): Promise<void> {
    const pool = await this.getPool();
    // Execute statements one by one; ignore "already exists" errors are handled by IF NOT EXISTS.
    const statements = PG_SCHEMA.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter((s) => s.length > 0);
    for (const stmt of statements) {
      await pool.query(stmt);
    }
  }

  async close(): Promise<void> {
    if (this.pool && typeof (this.pool as any).end === "function" && !this.opts.pool) {
      await (this.pool as any).end();
    }
    this.pool = null;
    this.poolPromise = null;
    this.schemaReady = null;
  }
}

const PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  scope_user_id TEXT,
  scope_agent_id TEXT,
  scope_session_id TEXT,
  scope_org_id TEXT,
  scope_namespace TEXT,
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
  importance DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  scores_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT,
  use_count INTEGER NOT NULL DEFAULT 0,
  legal_hold INTEGER NOT NULL DEFAULT 0,
  derived_from TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_hash_scope_active ON memories(content_hash, scope_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope_key);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
CREATE INDEX IF NOT EXISTS idx_memories_scope_user ON memories(scope_user_id, status, expired_at);
CREATE INDEX IF NOT EXISTS idx_memories_scope_agent ON memories(scope_agent_id, status, expired_at);
CREATE INDEX IF NOT EXISTS idx_memories_scope_session ON memories(scope_session_id, status, expired_at);
CREATE INDEX IF NOT EXISTS idx_memories_scope_org ON memories(scope_org_id, status, expired_at);
CREATE INDEX IF NOT EXISTS idx_memories_scope_namespace ON memories(scope_namespace, status, expired_at);
CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_memories_derived_from ON memories(derived_from);
CREATE TABLE IF NOT EXISTS memory_versions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_edges (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  from_memory TEXT NOT NULL,
  to_memory TEXT NOT NULL,
  relation TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON memory_edges(from_memory);
CREATE INDEX IF NOT EXISTS idx_edges_to ON memory_edges(to_memory);
CREATE TABLE IF NOT EXISTS reviews (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  memory_id TEXT NOT NULL,
  related_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  reason TEXT NOT NULL,
  proposed_action TEXT NOT NULL,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT
);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews(status);
CREATE TABLE IF NOT EXISTS retrieval_events (
  id TEXT PRIMARY KEY,
  query_hash TEXT NOT NULL,
  budget_tokens INTEGER NOT NULL,
  used_tokens INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS retrieval_items (
  retrieval_event_id TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  rank INTEGER,
  score DOUBLE PRECISION,
  section TEXT,
  included INTEGER NOT NULL,
  reason TEXT,
  tokens INTEGER
);
CREATE INDEX IF NOT EXISTS idx_retrieval_items_memory ON retrieval_items(memory_id);
CREATE TABLE IF NOT EXISTS policy_decisions (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  memory_id TEXT NOT NULL,
  policy TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT NOT NULL,
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector BYTEA NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (memory_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model ON memory_embeddings(model_id);
CREATE TABLE IF NOT EXISTS ledger_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_entity ON ledger_events(entity, entity_id);
CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT,
  predicate TEXT,
  object TEXT,
  value_text TEXT,
  valid_at TEXT,
  invalid_at TEXT,
  confidence DOUBLE PRECISION NOT NULL DEFAULT 0.5,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_facts_memory ON memory_facts(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_facts_scope ON memory_facts(scope_key, kind);
CREATE INDEX IF NOT EXISTS idx_memory_facts_subject ON memory_facts(subject);
CREATE TABLE IF NOT EXISTS memory_entities (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'entity',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_entities_scope ON memory_entities(scope_key, name);
CREATE TABLE IF NOT EXISTS memory_episodes (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  content TEXT NOT NULL,
  occurred_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_episodes_scope ON memory_episodes(scope_key, occurred_at)
`;

export async function openPgLedger(opts: PgLedgerOptions): Promise<PgLedgerDb> {
  const db = new PgLedgerDb(opts);
  await db.ensureSchema();
  return db;
}

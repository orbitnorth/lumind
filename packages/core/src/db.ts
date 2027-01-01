// The append-only ledger, backed by SQLite (node:sqlite).
//
// Source of truth: every mutation is a ledger event plus current-state rows.
// ledger_events is INSERT-only by convention and by review: nothing in this
// package updates or deletes from it. Projections (search indexes, adapter
// mirrors) can be rebuilt from the rows at any time.
//
// node:sqlite is synchronous; the SDK is async at the edges but does not need a
// connection pool for a local embedded database.

import { existsSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SqliteLedgerDb, type LedgerDb } from "./ledger.ts";
export type { LedgerDb, RunResult } from "./ledger.ts";
export { SqliteLedgerDb } from "./ledger.ts";

export type LedgerEvent = {
  entity: string;
  entityId: string;
  event: string;
  payload?: Record<string, unknown>;
  actor?: string;
  at?: string;
};

const PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
`;

// The baseline schema is exactly what 0.1.0 created (all CREATE ... IF NOT
// EXISTS), so it is safe to run against a 0.1.0 database and lose nothing.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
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
  legal_hold INTEGER NOT NULL DEFAULT 0
);

-- Only active rows are unique: a forgotten memory can be remembered again.
CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_hash_scope_active
  ON memories(content_hash, scope_key) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope_key);
CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);

CREATE TABLE IF NOT EXISTS memory_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_memory TEXT NOT NULL,
  to_memory TEXT NOT NULL,
  relation TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON memory_edges(from_memory);
CREATE INDEX IF NOT EXISTS idx_edges_to ON memory_edges(to_memory);

CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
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
  score REAL,
  section TEXT,
  included INTEGER NOT NULL,
  reason TEXT,
  tokens INTEGER
);
CREATE INDEX IF NOT EXISTS idx_retrieval_items_memory ON retrieval_items(memory_id);

CREATE TABLE IF NOT EXISTS policy_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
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
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (memory_id, model_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model ON memory_embeddings(model_id);

CREATE TABLE IF NOT EXISTS ledger_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  actor TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_entity ON ledger_events(entity, entity_id);
`;

// --- Versioned migrations (CORE-1) ----------------------------------------
//
// The schema version lives in `PRAGMA user_version`. 0.1.0 databases have
// user_version 0 and the baseline tables already present; migrating them to
// v1 only stamps the version (the baseline DDL is all IF NOT EXISTS) and
// records one `schema.migrated` ledger event. Fresh databases get the same
// event, so provenance is uniform. Reopening a current database is a no-op:
// no extra events, no backup churn. Before any migration is applied to a
// non-empty file on disk, a `VACUUM INTO` backup copy is written next to it
// (`<db>.pre-v<from>-schema-v<to>.bak`, numbered if one already exists).

export const SCHEMA_VERSION = 5;

export type SchemaMigration = {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
};

// Normalized scope columns (CORE-2): scope filtering pushes down to SQL on
// these, instead of filtering scope_json in JavaScript. Values are extracted
// from scope_json at migration time and maintained by the SDK write path.
const SCOPE_COLUMNS = [
  ["scope_user_id", "userId"],
  ["scope_agent_id", "agentId"],
  ["scope_session_id", "sessionId"],
  ["scope_org_id", "orgId"],
  ["scope_namespace", "namespace"],
] as const;

export const MIGRATIONS: SchemaMigration[] = [
  {
    version: 1,
    name: "baseline-0.1.0-schema",
    up: (db) => db.exec(SCHEMA),
  },
  {
    version: 2,
    name: "normalized-scope-columns",
    up: (db) => {
      const existing = new Set(
        (db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).map((c) => c.name),
      );
      for (const [column] of SCOPE_COLUMNS) {
        if (!existing.has(column)) db.exec(`ALTER TABLE memories ADD COLUMN ${column} TEXT`);
      }
      const rows = db.prepare("SELECT id, scope_json FROM memories").all() as { id: string; scope_json: string }[];
      const update = db.prepare(
        `UPDATE memories SET ${SCOPE_COLUMNS.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`,
      );
      for (const row of rows) {
        const scope = fromJson<Record<string, unknown>>(row.scope_json, {});
        update.run(...SCOPE_COLUMNS.map(([, key]) => (typeof scope[key] === "string" ? scope[key] : null)), row.id);
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_memories_scope_user ON memories(scope_user_id, status, expired_at);
        CREATE INDEX IF NOT EXISTS idx_memories_scope_agent ON memories(scope_agent_id, status, expired_at);
        CREATE INDEX IF NOT EXISTS idx_memories_scope_session ON memories(scope_session_id, status, expired_at);
        CREATE INDEX IF NOT EXISTS idx_memories_scope_org ON memories(scope_org_id, status, expired_at);
        CREATE INDEX IF NOT EXISTS idx_memories_scope_namespace ON memories(scope_namespace, status, expired_at);
        CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at DESC, id DESC);
      `);
    },
  },
  {
    version: 3,
    name: "graph-ready-facts",
    up: (db) => {
      db.exec(`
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
          confidence REAL NOT NULL DEFAULT 0.5,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memory_facts_memory ON memory_facts(memory_id);
        CREATE INDEX IF NOT EXISTS idx_memory_facts_scope ON memory_facts(scope_key, kind);
        CREATE INDEX IF NOT EXISTS idx_memory_facts_subject ON memory_facts(subject);
      `);
    },
  },
  {
    version: 4,
    name: "graph-episodes-entities",
    up: (db) => {
      db.exec(`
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
        CREATE INDEX IF NOT EXISTS idx_memory_episodes_scope ON memory_episodes(scope_key, occurred_at);
      `);
    },
  },
  {
    version: 5,
    name: "distilled-derived-from-link",
    up: (db) => {
      const existing = new Set(
        (db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).map((c) => c.name),
      );
      if (!existing.has("derived_from")) {
        db.exec("ALTER TABLE memories ADD COLUMN derived_from TEXT");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_memories_derived_from ON memories(derived_from)");
    },
  },
];

export function getSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number | bigint } | undefined;
  return row ? Number(row.user_version) : 0;
}

function hasMemoriesTable(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'")
    .get() as { name: string } | undefined;
  return Boolean(row);
}

function backupBeforeMigration(db: DatabaseSync, dbPath: string, from: number, to: number): string | null {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return null;
  if (statSync(dbPath).size === 0 || !hasMemoriesTable(db)) return null;
  let backup = `${dbPath}.pre-v${from}-schema-v${to}.bak`;
  for (let n = 1; existsSync(backup); n++) backup = `${dbPath}.pre-v${from}-schema-v${to}-${n}.bak`;
  const quoted = `'${backup.replace(/'/g, "''")}'`;
  db.exec(`VACUUM INTO ${quoted}`);
  return backup;
}

/**
 * Apply every migration above the database's current version, in order, in
 * one transaction. Each applied migration writes one `schema.migrated`
 * ledger event. Returns the versions applied by this call (empty when the
 * database was already current).
 */
export function migrateLedger(db: DatabaseSync, dbPath?: string): number[] {
  const from = getSchemaVersion(db);
  if (from > SCHEMA_VERSION) {
    throw new Error(
      `lumind database schema v${from} is newer than this build supports (v${SCHEMA_VERSION}); upgrade lumind`,
    );
  }
  const pending = MIGRATIONS.filter((m) => m.version > from && m.version <= SCHEMA_VERSION)
    .sort((a, b) => a.version - b.version);
  if (pending.length === 0) return [];

  if (dbPath !== undefined) backupBeforeMigration(db, dbPath, from, SCHEMA_VERSION);

  const applied: number[] = [];
  db.exec("BEGIN");
  try {
    for (const migration of pending) {
      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.prepare(
        `INSERT INTO ledger_events (entity, entity_id, event, payload_json, actor, at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run("schema", `v${migration.version}`, "schema.migrated", JSON.stringify({ from, to: migration.version, name: migration.name }), "sdk", new Date().toISOString());
      applied.push(migration.version);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return applied;
}

export function openLedger(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(PRAGMAS);
  migrateLedger(db, dbPath);
  return db;
}

export function appendLedger(db: DatabaseSync, event: LedgerEvent): void {
  db.prepare(
    `INSERT INTO ledger_events (entity, entity_id, event, payload_json, actor, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    event.entity,
    event.entityId,
    event.event,
    JSON.stringify(event.payload ?? {}),
    event.actor ?? "sdk",
    event.at ?? new Date().toISOString(),
  );
}

export async function appendLedgerAsync(db: LedgerDb, event: LedgerEvent): Promise<void> {
  await db.run(
    `INSERT INTO ledger_events (entity, entity_id, event, payload_json, actor, at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    event.entity,
    event.entityId,
    event.event,
    JSON.stringify(event.payload ?? {}),
    event.actor ?? "sdk",
    event.at ?? new Date().toISOString(),
  );
}

export function countBy(db: DatabaseSync, sql: string, ...args: (string | number | null)[]): number {
  const row = db.prepare(sql).get(...args) as { n: number | bigint } | undefined;
  return row ? Number(row.n) : 0;
}

export async function countByAsync(db: LedgerDb, sql: string, ...args: (string | number | null)[]): Promise<number> {
  const row = await db.get<{ n: number | bigint }>(sql, ...args);
  return row ? Number(row.n) : 0;
}

// Small JSON helpers for TEXT columns.
export function fromJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function nowFrom(clock?: () => string): string {
  return clock ? clock() : new Date().toISOString();
}

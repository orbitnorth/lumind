// The append-only ledger, backed by SQLite (node:sqlite).
//
// Source of truth: every mutation is a ledger event plus current-state rows.
// ledger_events is INSERT-only by convention and by review: nothing in this
// package updates or deletes from it. Projections (search indexes, adapter
// mirrors) can be rebuilt from the rows at any time.
//
// node:sqlite is synchronous; the SDK is async at the edges but does not need a
// connection pool for a local embedded database.

import { DatabaseSync } from "node:sqlite";

export type LedgerEvent = {
  entity: string;
  entityId: string;
  event: string;
  payload?: Record<string, unknown>;
  actor?: string;
  at?: string;
};

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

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

export function openLedger(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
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

export function countBy(db: DatabaseSync, sql: string, ...args: (string | number | null)[]): number {
  const row = db.prepare(sql).get(...args) as { n: number | bigint } | undefined;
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

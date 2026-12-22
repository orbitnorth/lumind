// SQLite adapter: a real, file-backed projection implementing the adapter
// contract. It stores the full memory record plus the fields needed for
// filtering, and searches by hash-embedding cosine (the labelled stand-in).
//
// This is intentionally not a pgvector replacement: it shows the contract with
// a second backing store and keeps Node's zero-dependency story.

import { DatabaseSync } from "node:sqlite";
import type { Memory } from "../../core/src/types.ts";
import { cosine, embed } from "../../core/src/text.ts";
import { scopeAllows, type Adapter, type AdapterHit } from "./memory.ts";

export type SqliteAdapter = Adapter & { close: () => void };

export type SqliteAdapterOptions = { dbPath: string };

type Row = {
  id: string;
  status: string;
  kind: string;
  scope_json: string;
  content: string;
  memory_json: string;
};

export function createSqliteAdapter(opts: SqliteAdapterOptions): SqliteAdapter {
  const db = new DatabaseSync(opts.dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS adapter_memories (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      kind TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      content TEXT NOT NULL,
      memory_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_adapter_status ON adapter_memories(status);
  `);

  const upsert = db.prepare(`
    INSERT INTO adapter_memories (id, status, kind, scope_json, content, memory_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      kind = excluded.kind,
      scope_json = excluded.scope_json,
      content = excluded.content,
      memory_json = excluded.memory_json
  `);

  const getById = (id: string): Memory | null => {
    const row = db.prepare("SELECT memory_json FROM adapter_memories WHERE id = ?").get(id) as
      | { memory_json: string }
      | undefined;
    return row ? (JSON.parse(row.memory_json) as Memory) : null;
  };

  return {
    capabilities: { temporalValidity: true, metadataFilters: true, transactions: true },

    async write(memory: Memory): Promise<string> {
      upsert.run(
        memory.id,
        memory.status,
        memory.kind,
        JSON.stringify(memory.scope),
        memory.content,
        JSON.stringify(memory),
      );
      return memory.id;
    },

    async search(query, filters, k): Promise<AdapterHit[]> {
      const qv = embed(query);
      const rows = db.prepare("SELECT * FROM adapter_memories WHERE status = 'active'").all() as Row[];
      const hits: AdapterHit[] = [];
      for (const row of rows) {
        const scope = JSON.parse(row.scope_json) as Memory["scope"];
        if (!scopeAllows(scope, filters.scope)) continue;
        if (filters.kinds && !filters.kinds.includes(row.kind as Memory["kind"])) continue;
        hits.push({ memoryId: row.id, score: cosine(qv, embed(row.content)) });
      }
      hits.sort((a, b) => b.score - a.score || a.memoryId.localeCompare(b.memoryId));
      return hits.slice(0, k);
    },

    async get(id) {
      return getById(id);
    },

    async update(id, patch) {
      const current = getById(id);
      if (!current) return;
      await this.write({ ...current, ...patch });
    },

    async delete(id) {
      db.prepare("DELETE FROM adapter_memories WHERE id = ?").run(id);
    },

    async *export() {
      const rows = db.prepare("SELECT memory_json FROM adapter_memories ORDER BY id").all() as { memory_json: string }[];
      for (const row of rows) yield JSON.parse(row.memory_json) as Memory;
    },

    close() {
      db.close();
    },
  };
}

// SQLite adapter: a real, file-backed projection implementing the adapter
// contract. It stores the full memory record plus the fields needed for
// filtering, and searches by cosine over the configured embedder, or the
// labelled hashed n-gram stand-in when none is supplied. Vectors computed
// with an embedder are stored in a `vector` column (added by a small inline
// migration for older adapter databases).
//
// This is intentionally not a pgvector replacement: it shows the contract with
// a second backing store and keeps Node's zero-dependency story.

import { DatabaseSync } from "node:sqlite";
import type { Memory } from "../../core/src/types.ts";
import { cosine, embed } from "../../core/src/text.ts";
import { scopeAllows, type Adapter, type AdapterEmbedder, type AdapterHit } from "./memory.ts";

export type SqliteAdapter = Adapter & { close: () => void };

export type SqliteAdapterOptions = { dbPath: string; embed?: AdapterEmbedder };

type Row = {
  id: string;
  status: string;
  kind: string;
  scope_json: string;
  content: string;
  memory_json: string;
  vector: Uint8Array | null;
  dims: number | null;
};

function encodeVector(vector: Float64Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

function decodeVector(blob: Uint8Array, dims: number): Float64Array {
  const copy = new Uint8Array(blob);
  const length = Math.min(dims, Math.floor(copy.byteLength / 8));
  return new Float64Array(copy.buffer, 0, length);
}

export function createSqliteAdapter(opts: SqliteAdapterOptions): SqliteAdapter {
  const db = new DatabaseSync(opts.dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS adapter_memories (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      kind TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      content TEXT NOT NULL,
      memory_json TEXT NOT NULL,
      vector BLOB,
      dims INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_adapter_status ON adapter_memories(status);
  `);
  // Older adapter databases predate the vector columns.
  const columns = db.prepare("PRAGMA table_info(adapter_memories)").all() as { name: string }[];
  if (!columns.some((c) => c.name === "vector")) db.exec("ALTER TABLE adapter_memories ADD COLUMN vector BLOB");
  if (!columns.some((c) => c.name === "dims")) db.exec("ALTER TABLE adapter_memories ADD COLUMN dims INTEGER");

  const embedOne = async (text: string): Promise<Float64Array> => {
    if (opts.embed) {
      const [vector] = await opts.embed([text]);
      return vector ?? embed(text);
    }
    return embed(text);
  };

  const upsert = db.prepare(`
    INSERT INTO adapter_memories (id, status, kind, scope_json, content, memory_json, vector, dims)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      kind = excluded.kind,
      scope_json = excluded.scope_json,
      content = excluded.content,
      memory_json = excluded.memory_json,
      vector = excluded.vector,
      dims = excluded.dims
  `);

  const getById = (id: string): Memory | null => {
    const row = db.prepare("SELECT memory_json FROM adapter_memories WHERE id = ?").get(id) as
      | { memory_json: string }
      | undefined;
    return row ? (JSON.parse(row.memory_json) as Memory) : null;
  };

  const adapter: SqliteAdapter = {
    capabilities: { temporalValidity: true, metadataFilters: true, transactions: true, vectorSearch: true, export: true },

    async write(memory: Memory): Promise<string> {
      const vector = opts.embed ? await embedOne(memory.content) : null;
      upsert.run(
        memory.id,
        memory.status,
        memory.kind,
        JSON.stringify(memory.scope),
        memory.content,
        JSON.stringify(memory),
        vector ? encodeVector(vector) : null,
        vector ? vector.length : null,
      );
      return memory.id;
    },

    async search(query, filters, k): Promise<AdapterHit[]> {
      const qv = await embedOne(query);
      const rows = db.prepare("SELECT * FROM adapter_memories WHERE status = 'active'").all() as Row[];
      const hits: AdapterHit[] = [];
      for (const row of rows) {
        const scope = JSON.parse(row.scope_json) as Memory["scope"];
        if (!scopeAllows(scope, filters.scope)) continue;
        if (filters.kinds && !filters.kinds.includes(row.kind as Memory["kind"])) continue;
        const vector = row.vector && row.dims ? decodeVector(row.vector, row.dims) : await embedOne(row.content);
        hits.push({ memoryId: row.id, score: cosine(qv, vector) });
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
      await adapter.write({ ...current, ...patch });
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
  return adapter;
}

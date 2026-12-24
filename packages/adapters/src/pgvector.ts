// pgvector adapter (ADP-1): Postgres + pgvector as the search projection.
//
// The SQLite ledger stays the source of truth; this adapter mirrors writes
// and answers search with SQL-side filtering (scope containment on the JSONB
// scope, kind ANY) and an HNSW cosine index. The `pg` driver is an optional
// peer dependency of this entry point only (`lumind/adapters/pgvector`) -
// core never depends on it.
//
//   docker compose -f docker-compose.pgvector.yml up -d   # local Postgres
//   LUMIND_TEST_PGVECTOR_URL=postgres://lumind:lumind@localhost:5433/lumind_test pnpm test

import pg from "pg";
import { LumindError } from "../../core/src/errors.ts";
import type { Memory } from "../../core/src/types.ts";
import { embed } from "../../core/src/text.ts";
import type { Adapter, AdapterEmbedder, AdapterHit } from "./memory.ts";

export type PgvectorAdapter = Adapter & { close: () => Promise<void> };

export type PgvectorAdapterOptions = {
  connectionString: string;
  /** Table name (validated identifier, quoted). Default: lumind_memories. */
  table?: string;
  embed?: AdapterEmbedder;
  /**
   * Vector dimension for the column/index. Defaults to the hash stand-in's
   * 256; when `embed` is supplied, probe it once on first use if omitted.
   */
  dimensions?: number;
};

const TABLE_RE = /^[a-z_][a-z0-9_]*$/i;

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function vectorLiteral(vector: Float64Array): string {
  return `[${Array.from(vector, (n) => String(n)).join(",")}]`;
}

export function createPgvectorAdapter(opts: PgvectorAdapterOptions): PgvectorAdapter {
  if (!opts || typeof opts.connectionString !== "string" || opts.connectionString.length === 0) {
    throw new LumindError("invalid_request", "createPgvectorAdapter: connectionString is required");
  }
  const table = opts.table ?? "lumind_memories";
  if (!TABLE_RE.test(table)) {
    throw new LumindError("invalid_request", `createPgvectorAdapter: invalid table name ${JSON.stringify(table)}`);
  }
  if (opts.dimensions !== undefined && (!Number.isInteger(opts.dimensions) || opts.dimensions <= 0)) {
    throw new LumindError("invalid_request", "createPgvectorAdapter: dimensions must be a positive integer");
  }

  const pool = new pg.Pool({ connectionString: opts.connectionString });
  const T = quoteIdent(table);
  let ready: Promise<number> | null = null;

  const embedOne = async (text: string): Promise<Float64Array> => {
    if (opts.embed) {
      const [vector] = await opts.embed([text]);
      return vector ?? embed(text);
    }
    return embed(text);
  };

  /** Create the extension/table/index once; resolves to the dimension used. */
  const ensureReady = (): Promise<number> => {
    if (ready) return ready;
    ready = (async () => {
      const dims = opts.dimensions ?? (opts.embed ? (await embedOne("dimension probe")).length : 256);
      await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ${T} (
          id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope_json JSONB NOT NULL,
          content TEXT NOT NULL,
          memory_json JSONB NOT NULL,
          embedding vector(${dims}) NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
      await pool.query(`CREATE INDEX IF NOT EXISTS ${T}_status_idx ON ${T} (status)`);
      await pool.query(`CREATE INDEX IF NOT EXISTS ${T}_scope_idx ON ${T} USING gin (scope_json)`);
      if (dims <= 2000) {
        await pool.query(
          `CREATE INDEX IF NOT EXISTS ${T}_embedding_idx ON ${T} USING hnsw (embedding vector_cosine_ops)`,
        );
      }
      return dims;
    })();
    ready.catch(() => {
      ready = null;
    });
    return ready;
  };

  const load = async (id: string): Promise<Memory | null> => {
    await ensureReady();
    const { rows } = await pool.query<{ memory_json: Memory }>(
      `SELECT memory_json FROM ${T} WHERE id = $1`,
      [id],
    );
    return rows[0]?.memory_json ?? null;
  };

  const adapter: PgvectorAdapter = {
    capabilities: { temporalValidity: true, metadataFilters: true, transactions: true, vectorSearch: true, export: true },

    async write(memory: Memory): Promise<string> {
      await ensureReady();
      const vector = await embedOne(memory.content);
      await pool.query(
        `INSERT INTO ${T} (id, status, kind, scope_json, content, memory_json, embedding)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7::vector)
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           kind = EXCLUDED.kind,
           scope_json = EXCLUDED.scope_json,
           content = EXCLUDED.content,
           memory_json = EXCLUDED.memory_json,
           embedding = EXCLUDED.embedding`,
        [
          memory.id,
          memory.status,
          memory.kind,
          JSON.stringify(memory.scope),
          memory.content,
          JSON.stringify(memory),
          vectorLiteral(vector),
        ],
      );
      return memory.id;
    },

    async search(query, filters, k): Promise<AdapterHit[]> {
      await ensureReady();
      const qv = await embedOne(query);
      const conditions: string[] = ["status = 'active'"];
      const params: unknown[] = [vectorLiteral(qv)];
      if (filters.scope && Object.keys(filters.scope).length > 0) {
        params.push(JSON.stringify(filters.scope));
        conditions.push(`scope_json @> $${params.length}::jsonb`);
      }
      if (filters.kinds && filters.kinds.length > 0) {
        params.push(filters.kinds);
        conditions.push(`kind = ANY($${params.length}::text[])`);
      }
      params.push(k);
      const { rows } = await pool.query<{ id: string; score: number }>(
        `SELECT id, 1 - (embedding <=> $1::vector) AS score
         FROM ${T}
         WHERE ${conditions.join(" AND ")}
         ORDER BY embedding <=> $1::vector
         LIMIT $${params.length}`,
        params,
      );
      return rows.map((r) => ({ memoryId: r.id, score: Number(r.score) }));
    },

    async get(id) {
      return load(id);
    },

    async update(id, patch) {
      const current = await load(id);
      if (!current) return;
      await adapter.write({ ...current, ...patch });
    },

    async delete(id) {
      await ensureReady();
      await pool.query(`DELETE FROM ${T} WHERE id = $1`, [id]);
    },

    async *export() {
      await ensureReady();
      const { rows } = await pool.query<{ memory_json: Memory }>(
        `SELECT memory_json FROM ${T} ORDER BY id`,
      );
      for (const row of rows) yield row.memory_json;
    },

    async close() {
      await pool.end();
    },
  };
  return adapter;
}

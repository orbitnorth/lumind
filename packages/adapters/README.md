# @lumind/adapters

The adapter contract plus the adapters shipped in this MVP.

```ts
type Adapter = {
  write(memory: Memory): Promise<string>;
  search(query: string, filters: AdapterFilters, k: number): Promise<AdapterHit[]>;
  get(id: string): Promise<Memory | null>;
  update(id: string, patch: Partial<Memory>): Promise<void>;
  delete(id: string): Promise<void>;
  export(): AsyncIterable<Memory>;
  capabilities: { temporalValidity: boolean; metadataFilters: boolean; transactions: boolean };
};
```

| Adapter | Status | Backing store |
| ------- | ------ | ------------- |
| `createInMemoryAdapter()` | Shipped | `Map`, hash-embedding cosine search |
| `createSqliteAdapter({ dbPath })` | Shipped | SQLite via `node:sqlite` |
| pgvector | Later | Postgres + pgvector |
| Mem0 | Later | Mem0 API |

The ledger remains the source of truth; adapters are replaceable projections. `export()` is part of
the contract so data can always leave an adapter.

Run the contract tests: `pnpm test` (see `tests/adapters.test.ts`).

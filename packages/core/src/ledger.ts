// Async ledger DB interface (Phase 2 refactor).
// Default implementation is SqliteLedgerDb (wraps node:sqlite DatabaseSync).
// A PgLedgerDb can implement the same interface so hosted reads/writes/packing
// run on Postgres without forking Lumind core logic.

import { DatabaseSync } from "node:sqlite";

export type RunResult = { changes: number; lastInsertRowid?: number | bigint };

export interface LedgerDb {
  readonly kind: "sqlite" | "postgres";
  run(sql: string, ...params: unknown[]): Promise<RunResult>;
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** SQLite-only escape hatch for bootstrap/migrations. Undefined on PG. */
  nativeSync?: DatabaseSync;
}

export class SqliteLedgerDb implements LedgerDb {
  readonly kind = "sqlite" as const;
  readonly nativeSync: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.nativeSync = db;
  }

  /** Backward-compat: expose native prepare() so code/tests that poked lm.db.prepare() still work. */
  prepare(sql: string) {
    return this.nativeSync.prepare(sql);
  }

  async run(sql: string, ...params: unknown[]): Promise<RunResult> {
    const r = this.nativeSync.prepare(sql).run(...(params as Parameters<ReturnType<DatabaseSync["prepare"]>["run"]>));
    return { changes: Number((r as any).changes ?? 0), lastInsertRowid: (r as any).lastInsertRowid };
  }

  async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
    return this.nativeSync.prepare(sql).get(...(params as any[])) as T | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    return this.nativeSync.prepare(sql).all(...(params as any[])) as T[];
  }

  async exec(sql: string): Promise<void> {
    this.nativeSync.exec(sql);
  }

  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    this.nativeSync.exec("BEGIN");
    try {
      const result = await fn();
      this.nativeSync.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.nativeSync.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }

  async close(): Promise<void> {
    this.nativeSync.close();
  }
}

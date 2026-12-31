// Hosted control-plane store: tenants, projects, agents, API keys, usage.
//
// Two implementations behind one interface:
// - PgHostedStore: Postgres (schema.ts), tenant context set per transaction
//   so Row-Level Security enforces isolation.
// - InMemoryHostedStore: same semantics for tests and local development
//   without a database.
//
// The per-project ledger itself lives in a LumindClient database owned by
// the API layer (see api.ts); this store only owns tenancy/control data.

import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { migrateControlPlane, type SqlExecutor } from "./schema.ts";

export type ApiKeyScope = "read" | "write" | "admin";

export type Tenant = { id: string; name: string; stripeCustomerId: string | null; createdAt: string };
export type Project = {
  id: string;
  tenantId: string;
  name: string;
  plan: PlanId;
  writesQuota: number | null;
  packedTokensQuota: number | null;
  hardCap: boolean;
  erasedAt: string | null;
  createdAt: string;
};
export type Agent = { id: string; tenantId: string; projectId: string; name: string; createdAt: string };
export type ApiKeyRecord = {
  id: string;
  tenantId: string;
  projectId: string;
  agentId: string | null;
  name: string;
  prefix: string;
  keyHash: string;
  scopes: ApiKeyScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};
export type UsageEvent = {
  id: string;
  tenantId: string;
  projectId: string;
  apiKeyId: string | null;
  agentId: string | null;
  kind: "write" | "pack";
  writes: number;
  packedTokens: number;
  idempotencyKey: string | null;
  createdAt: string;
};
export type UsageTotals = { writes: number; packedTokens: number; events: number };

export type PlanId = "free" | "team" | "business" | "enterprise";
export type PlanQuotas = { writes: number | null; packedTokens: number | null; historyDays: number | null; seats: number | null };

// Starting hypotheses (validate with design partners before GA pricing).
// Billing unit: compiled (packed) tokens + writes — never reads, never per-agent.
export const PLAN_QUOTAS: Record<PlanId, PlanQuotas> = {
  free: { writes: 10_000, packedTokens: 100_000, historyDays: 7, seats: 1 },
  team: { writes: 100_000, packedTokens: 2_000_000, historyDays: 90, seats: 5 },
  business: { writes: 1_000_000, packedTokens: 20_000_000, historyDays: 365, seats: 25 },
  enterprise: { writes: null, packedTokens: null, historyDays: null, seats: null },
};

export function effectiveQuotas(project: Project): PlanQuotas {
  const plan = PLAN_QUOTAS[project.plan];
  return {
    writes: project.writesQuota ?? plan.writes,
    packedTokens: project.packedTokensQuota ?? plan.packedTokens,
    historyDays: plan.historyDays,
    seats: plan.seats,
  };
}

export type HostedStore = {
  migrate(): Promise<void>;
  createTenant(name: string): Promise<Tenant>;
  getTenant(tenantId: string): Promise<Tenant | null>;
  createProject(input: { tenantId: string; name: string; plan?: PlanId; writesQuota?: number | null; packedTokensQuota?: number | null; hardCap?: boolean }): Promise<Project>;
  getProject(tenantId: string, projectId: string): Promise<Project | null>;
  listProjects(tenantId: string): Promise<Project[]>;
  markProjectErased(tenantId: string, projectId: string, atIso: string): Promise<boolean>;
  createAgent(input: { tenantId: string; projectId: string; name: string }): Promise<Agent>;
  listAgents(tenantId: string, projectId: string): Promise<Agent[]>;
  createApiKey(input: Omit<ApiKeyRecord, "id" | "createdAt" | "lastUsedAt" | "revokedAt">): Promise<ApiKeyRecord>;
  getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  getApiKeyById(tenantId: string, id: string): Promise<ApiKeyRecord | null>;
  touchApiKey(tenantId: string, id: string, atIso: string): Promise<void>;
  revokeApiKey(tenantId: string, id: string, atIso: string): Promise<boolean>;
  recordUsage(input: Omit<UsageEvent, "id" | "createdAt"> & { atIso?: string }): Promise<{ event: UsageEvent; deduped: boolean }>;
  usageTotals(tenantId: string, projectId: string, sinceIso: string): Promise<UsageTotals>;
  close(): Promise<void>;
};

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function isoNow(): string {
  return new Date().toISOString();
}

// ------------------------------------------------------------------ in-memory

export class InMemoryHostedStore implements HostedStore {
  private tenants = new Map<string, Tenant>();
  private projects = new Map<string, Project>();
  private agents = new Map<string, Agent>();
  private keys = new Map<string, ApiKeyRecord>();
  private usage: UsageEvent[] = [];

  async migrate(): Promise<void> { /* nothing to migrate in memory */ }

  async createTenant(name: string): Promise<Tenant> {
    const tenant: Tenant = { id: newId("ten"), name, stripeCustomerId: null, createdAt: isoNow() };
    this.tenants.set(tenant.id, tenant);
    return tenant;
  }

  async getTenant(tenantId: string): Promise<Tenant | null> {
    return this.tenants.get(tenantId) ?? null;
  }

  async createProject(input: { tenantId: string; name: string; plan?: PlanId; writesQuota?: number | null; packedTokensQuota?: number | null; hardCap?: boolean }): Promise<Project> {
    const project: Project = {
      id: newId("prj"),
      tenantId: input.tenantId,
      name: input.name,
      plan: input.plan ?? "free",
      writesQuota: input.writesQuota ?? null,
      packedTokensQuota: input.packedTokensQuota ?? null,
      hardCap: input.hardCap ?? true,
      erasedAt: null,
      createdAt: isoNow(),
    };
    this.projects.set(project.id, project);
    return project;
  }

  async getProject(tenantId: string, projectId: string): Promise<Project | null> {
    const p = this.projects.get(projectId);
    return p && p.tenantId === tenantId ? p : null;
  }

  async listProjects(tenantId: string): Promise<Project[]> {
    return [...this.projects.values()].filter((p) => p.tenantId === tenantId);
  }

  async markProjectErased(tenantId: string, projectId: string, atIso: string): Promise<boolean> {
    const p = await this.getProject(tenantId, projectId);
    if (!p) return false;
    p.erasedAt = atIso;
    return true;
  }

  async createAgent(input: { tenantId: string; projectId: string; name: string }): Promise<Agent> {
    const agent = { id: newId("agt"), tenantId: input.tenantId, projectId: input.projectId, name: input.name, createdAt: isoNow() };
    this.agents.set(agent.id, agent);
    return agent;
  }

  async listAgents(tenantId: string, projectId: string): Promise<Agent[]> {
    return [...this.agents.values()].filter((a) => a.tenantId === tenantId && a.projectId === projectId);
  }

  async createApiKey(input: Omit<ApiKeyRecord, "id" | "createdAt" | "lastUsedAt" | "revokedAt">): Promise<ApiKeyRecord> {
    const record: ApiKeyRecord = { ...input, id: newId("key"), createdAt: isoNow(), lastUsedAt: null, revokedAt: null };
    this.keys.set(record.id, record);
    return record;
  }

  async getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    for (const k of this.keys.values()) if (k.keyHash === keyHash) return k;
    return null;
  }

  async getApiKeyById(tenantId: string, id: string): Promise<ApiKeyRecord | null> {
    const k = this.keys.get(id);
    return k && k.tenantId === tenantId ? k : null;
  }

  async touchApiKey(_tenantId: string, id: string, atIso: string): Promise<void> {
    const k = this.keys.get(id);
    if (k) k.lastUsedAt = atIso;
  }

  async revokeApiKey(tenantId: string, id: string, atIso: string): Promise<boolean> {
    const k = this.keys.get(id);
    if (!k || k.tenantId !== tenantId) return false;
    k.revokedAt = atIso;
    return true;
  }

  async recordUsage(input: Omit<UsageEvent, "id" | "createdAt"> & { atIso?: string }): Promise<{ event: UsageEvent; deduped: boolean }> {
    if (input.idempotencyKey) {
      const existing = this.usage.find((u) => u.projectId === input.projectId && u.idempotencyKey === input.idempotencyKey);
      if (existing) return { event: existing, deduped: true };
    }
    const event: UsageEvent = { ...input, id: newId("use"), createdAt: input.atIso ?? isoNow() };
    this.usage.push(event);
    return { event, deduped: false };
  }

  async usageTotals(tenantId: string, projectId: string, sinceIso: string): Promise<UsageTotals> {
    const totals: UsageTotals = { writes: 0, packedTokens: 0, events: 0 };
    for (const u of this.usage) {
      if (u.tenantId !== tenantId || u.projectId !== projectId || u.createdAt < sinceIso) continue;
      totals.writes += u.writes;
      totals.packedTokens += u.packedTokens;
      totals.events += 1;
    }
    return totals;
  }

  async close(): Promise<void> { /* nothing to close */ }
}

// ------------------------------------------------------------------ postgres

type ProjectRow = Project & Record<string, unknown>;
type AgentRow = Agent & Record<string, unknown>;
type KeyRow = ApiKeyRecord & Record<string, unknown>;
type UsageRow = UsageEvent & Record<string, unknown>;

function mapProject(r: ProjectRow): Project {
  return {
    id: String(r.id), tenantId: String(r.tenant_id), name: String(r.name),
    plan: String(r.plan) as PlanId,
    writesQuota: r.writes_quota === null || r.writes_quota === undefined ? null : Number(r.writes_quota),
    packedTokensQuota: r.packed_tokens_quota === null || r.packed_tokens_quota === undefined ? null : Number(r.packed_tokens_quota),
    hardCap: r.hard_cap !== false,
    erasedAt: r.erased_at ? new Date(r.erased_at as string).toISOString() : null,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}
function mapAgent(r: AgentRow): Agent {
  return { id: String(r.id), tenantId: String(r.tenant_id), projectId: String(r.project_id), name: String(r.name), createdAt: new Date(r.created_at as string).toISOString() };
}
function mapKey(r: KeyRow): ApiKeyRecord {
  return {
    id: String(r.id), tenantId: String(r.tenant_id), projectId: String(r.project_id),
    agentId: r.agent_id ? String(r.agent_id) : null,
    name: String(r.name), prefix: String(r.prefix), keyHash: String(r.key_hash),
    scopes: (r.scopes as string[]).map((s) => s as ApiKeyScope),
    expiresAt: r.expires_at ? new Date(r.expires_at as string).toISOString() : null,
    revokedAt: r.revoked_at ? new Date(r.revoked_at as string).toISOString() : null,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at as string).toISOString() : null,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}
function mapUsage(r: UsageRow): UsageEvent {
  return {
    id: String(r.id), tenantId: String(r.tenant_id), projectId: String(r.project_id),
    apiKeyId: r.api_key_id ? String(r.api_key_id) : null,
    agentId: r.agent_id ? String(r.agent_id) : null,
    kind: String(r.kind) as UsageEvent["kind"],
    writes: Number(r.writes), packedTokens: Number(r.packed_tokens),
    idempotencyKey: r.idempotency_key ? String(r.idempotency_key) : null,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

export class PgHostedStore implements HostedStore {
  private readonly pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  async migrate(): Promise<void> {
    const exec: SqlExecutor = { query: (sql, params) => this.pool.query(sql, params) as never };
    await migrateControlPlane(exec);
  }

  private async withTenant<T>(tenantId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async createTenant(name: string): Promise<Tenant> {
    const { rows } = await this.pool.query("INSERT INTO tenants (id, name) VALUES ($1, $2) RETURNING *", [newId("ten"), name]);
    const r = rows[0] as Record<string, unknown>;
    return { id: String(r.id), name: String(r.name), stripeCustomerId: r.stripe_customer_id ? String(r.stripe_customer_id) : null, createdAt: new Date(r.created_at as string).toISOString() };
  }

  async getTenant(tenantId: string): Promise<Tenant | null> {
    const { rows } = await this.pool.query("SELECT * FROM tenants WHERE id = $1", [tenantId]);
    if (!rows[0]) return null;
    const r = rows[0] as Record<string, unknown>;
    return { id: String(r.id), name: String(r.name), stripeCustomerId: r.stripe_customer_id ? String(r.stripe_customer_id) : null, createdAt: new Date(r.created_at as string).toISOString() };
  }

  async createProject(input: { tenantId: string; name: string; plan?: PlanId; writesQuota?: number | null; packedTokensQuota?: number | null; hardCap?: boolean }): Promise<Project> {
    return this.withTenant(input.tenantId, async (client) => {
      const id = newId("prj");
      const { rows } = await client.query(
        "INSERT INTO projects (id, tenant_id, name, plan, writes_quota, packed_tokens_quota, hard_cap) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
        [id, input.tenantId, input.name, input.plan ?? "free", input.writesQuota ?? null, input.packedTokensQuota ?? null, input.hardCap ?? true],
      );
      await client.query("INSERT INTO project_sequences (project_id, tenant_id) VALUES ($1, $2)", [id, input.tenantId]);
      return mapProject(rows[0] as ProjectRow);
    });
  }

  async getProject(tenantId: string, projectId: string): Promise<Project | null> {
    return this.withTenant(tenantId, async (client) => {
      const { rows } = await client.query("SELECT * FROM projects WHERE id = $1", [projectId]);
      return rows[0] ? mapProject(rows[0] as ProjectRow) : null;
    });
  }

  async listProjects(tenantId: string): Promise<Project[]> {
    return this.withTenant(tenantId, async (client) => {
      const { rows } = await client.query("SELECT * FROM projects ORDER BY created_at, id");
      return rows.map((r) => mapProject(r as ProjectRow));
    });
  }

  async markProjectErased(tenantId: string, projectId: string, atIso: string): Promise<boolean> {
    return this.withTenant(tenantId, async (client) => {
      const { rowCount } = await client.query("UPDATE projects SET erased_at = $2 WHERE id = $1", [projectId, atIso]);
      return (rowCount ?? 0) > 0;
    });
  }

  async createAgent(input: { tenantId: string; projectId: string; name: string }): Promise<Agent> {
    return this.withTenant(input.tenantId, async (client) => {
      const { rows } = await client.query(
        "INSERT INTO agents (id, tenant_id, project_id, name) VALUES ($1,$2,$3,$4) RETURNING *",
        [newId("agt"), input.tenantId, input.projectId, input.name],
      );
      return mapAgent(rows[0] as AgentRow);
    });
  }

  async listAgents(tenantId: string, projectId: string): Promise<Agent[]> {
    return this.withTenant(tenantId, async (client) => {
      const { rows } = await client.query("SELECT * FROM agents WHERE project_id = $1 ORDER BY created_at, id", [projectId]);
      return rows.map((r) => mapAgent(r as AgentRow));
    });
  }

  async createApiKey(input: Omit<ApiKeyRecord, "id" | "createdAt" | "lastUsedAt" | "revokedAt">): Promise<ApiKeyRecord> {
    return this.withTenant(input.tenantId, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO api_keys (id, tenant_id, project_id, agent_id, name, prefix, key_hash, scopes, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [newId("key"), input.tenantId, input.projectId, input.agentId, input.name, input.prefix, input.keyHash, input.scopes, input.expiresAt],
      );
      return mapKey(rows[0] as KeyRow);
    });
  }

  /** Auth lookup runs without tenant context (see schema policy note). */
  async getApiKeyByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const { rows } = await this.pool.query("SELECT * FROM api_keys WHERE key_hash = $1", [keyHash]);
    return rows[0] ? mapKey(rows[0] as KeyRow) : null;
  }

  async getApiKeyById(tenantId: string, id: string): Promise<ApiKeyRecord | null> {
    return this.withTenant(tenantId, async (client) => {
      const { rows } = await client.query("SELECT * FROM api_keys WHERE id = $1", [id]);
      return rows[0] ? mapKey(rows[0] as KeyRow) : null;
    });
  }

  async touchApiKey(tenantId: string, id: string, atIso: string): Promise<void> {
    await this.withTenant(tenantId, async (client) => {
      await client.query("UPDATE api_keys SET last_used_at = $2 WHERE id = $1", [id, atIso]);
    });
  }

  async revokeApiKey(tenantId: string, id: string, atIso: string): Promise<boolean> {
    return this.withTenant(tenantId, async (client) => {
      const { rowCount } = await client.query("UPDATE api_keys SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL", [id, atIso]);
      return (rowCount ?? 0) > 0;
    });
  }

  async recordUsage(input: Omit<UsageEvent, "id" | "createdAt"> & { atIso?: string }): Promise<{ event: UsageEvent; deduped: boolean }> {
    return this.withTenant(input.tenantId, async (client) => {
      const id = newId("use");
      const inserted = await client.query(
        `INSERT INTO usage_events (id, tenant_id, project_id, api_key_id, agent_id, kind, writes, packed_tokens, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING *`,
        [id, input.tenantId, input.projectId, input.apiKeyId, input.agentId, input.kind, input.writes, input.packedTokens, input.idempotencyKey],
      );
      if (inserted.rows[0]) return { event: mapUsage(inserted.rows[0] as UsageRow), deduped: false };
      if (input.idempotencyKey) {
        const existing = await client.query("SELECT * FROM usage_events WHERE project_id = $1 AND idempotency_key = $2", [input.projectId, input.idempotencyKey]);
        if (existing.rows[0]) return { event: mapUsage(existing.rows[0] as UsageRow), deduped: true };
      }
      // No idempotency key: ON CONFLICT cannot fire; treat concurrent miss as new event via retry insert.
      const retry = await client.query("SELECT * FROM usage_events WHERE id = $1", [id]);
      return { event: mapUsage(retry.rows[0] as UsageRow), deduped: false };
    });
  }

  async usageTotals(tenantId: string, projectId: string, sinceIso: string): Promise<UsageTotals> {
    return this.withTenant(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT COALESCE(SUM(writes),0)::int AS writes, COALESCE(SUM(packed_tokens),0)::int AS packed_tokens, COUNT(*)::int AS events
         FROM usage_events WHERE project_id = $1 AND created_at >= $2`,
        [projectId, sinceIso],
      );
      const r = rows[0] as Record<string, unknown>;
      return { writes: Number(r.writes), packedTokens: Number(r.packed_tokens), events: Number(r.events) };
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

# Lumind Hosted (beta)

The managed control plane around the same core as the local SDK: accounts,
projects, API keys, tenant isolation, usage metering and quotas — plus a
hosted API, a remote MCP server and a dashboard at `/app`.

**The local SDK stays free forever.** Hosted is the paid tier; it charges for
governance, shared project memory and usage. Reads and manifest replays are
never billed (inspectability is the trust feature), and there is no per-agent
charge — multi-agent shared memory is the feature.

## Architecture decision (MVP)

- **Control plane in Postgres** (`src/schema.ts`, `src/store.ts`): tenants,
  projects, agents, API keys and usage events. Every table carries
  `tenant_id` (+ `project_id`), and Row-Level Security policies keyed on
  `app.tenant_id` (set per transaction by the store) enforce isolation even
  if a query forgets its `WHERE` clause.
- **Data plane (MVP runtime) + PG ledger mirror** (`src/api.ts`, `src/store.ts`): each project gets a
  `LumindClient` SQLite ledger file under `HOSTED_DATA_DIR`, so all existing SDK
  logic — policy, dedupe, contradiction review, packing, manifests, audit
  bundle, retention — is reused unchanged via the inspector handlers
  (`apps/inspector/api.ts`) and MCP tool dispatch
  (`packages/mcp/src/tools.ts`). Mutations/retrievals are mirrored into
  Postgres `ledger_*` tables (schema v2, RLS-scoped) for durable control-plane
  storage/erasure. Full runtime execution on a PG-backed ledger (replacing the
  per-project SQLite engine) is the next refactor; it requires a pluggable
  async DB interface in core.
- **Agent attribution:** an API key may be bound to an agent; writes through
  that key force `scope.agentId` to the bound agent, so shared memory is
  auditable per writer in the inspector.
- **Erasure:** `POST /v1/projects/:id/erasure` (admin) closes the project
  client, deletes its ledger files and stamps `erased_at`. Physical erasure
  against an append-only ledger = tombstone + file deletion now,
  crypto-shredding with the Postgres port.

## Run

```bash
pnpm hosted        # in-memory control plane (dev only — data lost on restart)
DATABASE_URL=postgres://user:pass@host/db HOSTED_ADMIN_TOKEN=… pnpm hosted
```

| Env | Purpose |
|---|---|
| `DATABASE_URL` | Postgres for the control plane (unset = in-memory dev store) |
| `HOSTED_ADMIN_TOKEN` | Bearer token required for provisioning endpoints |
| `HOSTED_DATA_DIR` | Per-project ledger files (default `apps/hosted/.data`) |
| `HOSTED_EMBEDDING` | `auto` (default), `hash`, or `local` for project clients |
| `HOSTED_HOST` / `PORT` | Bind address (default `127.0.0.1:3003`) |
| `STRIPE_SECRET_KEY`, `STRIPE_METER_WRITES`, `STRIPE_METER_PACKED` | Enable Stripe Billing Meter forwarding |

Local Postgres+pgvector: `docker compose -f docker-compose.pgvector.yml up -d`
(port 5433), then `DATABASE_URL=postgres://lumind:lumind@localhost:5433/lumind_test pnpm hosted`.

## API

Auth: `Authorization: Bearer lm_live_…` (or `x-api-key`). Scopes are
hierarchical: `read` < `write` < `admin`. Keys are stored as SHA-256 hashes
only, with prefix, name, optional agent binding, expiry and revocation;
validation is cached briefly in memory.

Provisioning (admin token): `POST /v1/tenants`, `POST /v1/projects`,
`POST /v1/agents`, `POST /v1/keys` (returns the plaintext key **once**),
`DELETE /v1/keys/:id`.

Data plane (per-project key): `POST /v1/memories`, `POST /v1/pack`,
`GET /v1/memories[/:id]`, `DELETE /v1/memories/:id` (admin),
`GET /v1/reviews`, `POST /v1/reviews/:id/resolve` (admin),
`GET /v1/manifests[/:id]`, `POST /v1/manifests/diff`, `GET /v1/audit`,
`GET /v1/ledger`, `GET /v1/health`, `GET /v1/usage`, `GET /v1/agents`.

Remote MCP: `POST /mcp` (JSON-RPC, Streamable-HTTP style single endpoint)
with the **same 16 tools** as the local stdio server. Auth: Lumind API keys
(`lm_live_*`) or **OAuth 2.1 bearer JWTs** (resource-server validation) when
`HOSTED_OAUTH_ISSUER` + `HOSTED_OAUTH_AUDIENCE` (+ optional `HOSTED_OAUTH_JWKS_URL`)
are set. OAuth tokens must carry `lumind_tenant_id` and `lumind_project_id`
(and optional `lumind_agent_id`/`scope`) claims; the client-side PKCE/consent
flow is performed by the external IdP/MCP client.

Public: `GET /healthz`, `GET /status`, dashboard at `/app`.

## Metering & plans

Every successful write and pack appends a `usage_events` row (tenant,
project, key, agent, packed tokens from the manifest), deduplicated by an
idempotency key (`Idempotency-Key` header or MCP request id). Quotas warn
at 80% and hard-cap at 100% when `hardCap` is on. Forwarding to Stripe
Billing Meters is wired (`src/billing.ts`) behind env keys; needs a real
Stripe account + `tenants.stripe_customer_id` to go live (Metronome is the
alternative if packaging outgrows Stripe).

Starting-hypothesis pricing — **validate with the first 10 design partners
before GA**:

| Plan | Price | Includes |
|---|---|---|
| Free | $0 | 1 project, 2 agents, 10k writes + 100k packed tokens/mo, 7-day manifest history |
| Team | ~$49/mo | 5 projects, unlimited agents, 100k writes, 2M packed tokens, 90-day history, 5 seats, audit export |
| Business | ~$199/mo | Larger quotas, roles, webhooks, 1-year history, priority support |
| Enterprise | Custom | SSO/SAML, SCIM, audit streaming, BYOC/region, SLA, DPA |

Design partners get Team free in exchange for feedback and a case study.
Overage beyond included packed tokens is the smooth upgrade path.

## Operations

- **Backups:** `pg_dump "$DATABASE_URL"` for the control plane; tar
  `HOSTED_DATA_DIR` for project ledgers. Restore = create DB, apply
  migrations (`store.migrate()` runs at boot, versioned, cannot skip),
  restore dump + data dir. **Drill the restore before launch** — an
  untested backup is not a backup.
- **Status page data:** `GET /status` (extend with component checks as
  uptime tooling lands).
- **Legal/compliance docs** (security page, Terms, Privacy, DPA template)
  are launch blockers for regulated design partners — tracked, not yet
  written.

## Not in the MVP (paid/enterprise, later)

Team roles beyond owner/admin, webhooks (reviews/contradictions/policy
violations), per-memory provenance policies, longer retention tiers,
SSO/SAML, SCIM, audit-log streaming, BYOC/dedicated region, SLA. Schema
hooks (`plan`, quotas) exist; the features do not.

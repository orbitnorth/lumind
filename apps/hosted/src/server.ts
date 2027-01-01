// Lumind hosted tier server: multi-tenant HTTP control plane + remote MCP.
//
//   DATABASE_URL=postgres://… HOSTED_ADMIN_TOKEN=… pnpm hosted
//   # without DATABASE_URL it runs on the in-memory store (dev/tests only)
//
// Endpoints: /healthz, /status, /v1/* (REST), /mcp (remote MCP), /app (dashboard)

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createHostedService } from "./api.ts";
import { createStripeMeterForwarder } from "./billing.ts";
import { InMemoryHostedStore, PgHostedStore, type HostedStore } from "./store.ts";

const APP_DIR = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = resolve(APP_DIR, "..", "public");
const PORT = Number(process.env.PORT ?? 3003);
const HOST = process.env.HOSTED_HOST ?? "127.0.0.1";
const DATA_DIR = process.env.HOSTED_DATA_DIR ?? join(APP_DIR, "..", ".data");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.length;
    if (size > 1_000_000) throw new Error("request body too large");
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value, null, 2));
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
  const rel = pathname === "/app" || pathname === "/app/" ? "index.html" : pathname.replace(/^\/app\//, "");
  const filePath = resolve(PUBLIC_DIR, rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return true;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { "content-type": MIME[extname(filePath)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

const databaseUrl = process.env.DATABASE_URL;
let store: HostedStore;
let pool: pg.Pool | null = null;
if (databaseUrl) {
  pool = new pg.Pool({ connectionString: databaseUrl });
  store = new PgHostedStore(pool);
  await store.migrate();
} else {
  console.warn("[lumind-hosted] DATABASE_URL unset: using in-memory control-plane store (dev only, data lost on restart)");
  store = new InMemoryHostedStore();
  await store.migrate();
}
if (!process.env.HOSTED_ADMIN_TOKEN) {
  console.warn("[lumind-hosted] HOSTED_ADMIN_TOKEN unset: provisioning endpoints are open (local dev only)");
}

const stripeKey = process.env.STRIPE_SECRET_KEY;
const stripeMeters = process.env.STRIPE_METER_WRITES && process.env.STRIPE_METER_PACKED
  ? { writes: process.env.STRIPE_METER_WRITES, packedTokens: process.env.STRIPE_METER_PACKED }
  : null;
if (stripeKey && !stripeMeters) {
  console.warn("[lumind-hosted] STRIPE_SECRET_KEY set but STRIPE_METER_WRITES/STRIPE_METER_PACKED missing: metering only, no Stripe forwarding");
}
const oauthIssuer = process.env.HOSTED_OAUTH_ISSUER;
const oauthAudience = process.env.HOSTED_OAUTH_AUDIENCE;
const oauth = oauthIssuer && oauthAudience
  ? { issuer: oauthIssuer, audience: oauthAudience, jwksUrl: process.env.HOSTED_OAUTH_JWKS_URL || `${oauthIssuer.replace(/\/$/, "")}/.well-known/jwks.json` }
  : null;
if (oauth) console.log(`[lumind-hosted] OAuth 2.1 bearer validation enabled (issuer=${oauth.issuer})`);
else console.log("[lumind-hosted] OAuth 2.1 not configured (API keys only). Set HOSTED_OAUTH_ISSUER + HOSTED_OAUTH_AUDIENCE to enable.");

const service = createHostedService({
  store,
  dataDir: DATA_DIR,
  embedding: (process.env.HOSTED_EMBEDDING as "auto" | "hash" | "local" | undefined) ?? "auto",
  adminToken: process.env.HOSTED_ADMIN_TOKEN,
  billing: stripeKey && stripeMeters
    ? createStripeMeterForwarder({ secretKey: stripeKey, meters: stripeMeters })
    : undefined,
  oauth,
});

const server = createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
      if (url.pathname.startsWith("/app")) {
        if (await serveStatic(url.pathname, res)) return;
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      const body = req.method === "POST" || req.method === "DELETE" || req.method === "PUT" ? await readBody(req) : undefined;
      const headers: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k] = v;
      const result = await service.handle({
        method: req.method ?? "GET",
        path: url.pathname,
        query: url.searchParams,
        headers,
        body,
      });
      sendJson(res, result.status, result.json);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: { code: "invalid_request", message } });
    }
  })();
});

server.listen(PORT, HOST, () => {
  console.log(`Lumind hosted: http://${HOST}:${PORT} (data: ${DATA_DIR}; db: ${databaseUrl ? "postgres" : "in-memory"})`);
  console.log(`  REST: /v1/* · remote MCP: /mcp · dashboard: /app`);
});

const shutdown = (): void => {
  server.close(() => {
    void (async () => {
      await service.close();
      await store.close().catch(() => undefined);
      process.exit(0);
    })();
  });
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Tiny node:http server for the Lumind inspector.
//
//   pnpm inspector      -> http://127.0.0.1:3001 (loopback only, by default)
//   PORT=4000 pnpm inspector -> another port
//   INSPECTOR_HOST=0.0.0.0 pnpm inspector -> bind another interface (opt-in)
//   LUMIND_WEB_DB=...   -> another SQLite file (default apps/inspector/.data/demo.db)
//
// Serves one static page from public/ and a JSON API under /api. No framework,
// no build step, no auth - it is a local inspector.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createLumind } from "../../packages/sdk/src/index.ts";
import { handleApi } from "./api.ts";
import { seedDemo } from "./seed.ts";

const APP_DIR = fileURLToPath(new URL(".", import.meta.url));
const PUBLIC_DIR = resolve(APP_DIR, "public");
const DB_PATH = process.env.LUMIND_WEB_DB ?? join(APP_DIR, ".data", "demo.db");
const PORT = Number(process.env.PORT ?? 3001);
// Loopback by default: this is an unauthenticated local tool, so it must not
// silently listen on every interface. INSPECTOR_HOST opts into another bind.
const HOST = process.env.INSPECTOR_HOST ?? "127.0.0.1";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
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
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("request body must be JSON");
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value, null, 2));
}

async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = resolve(PUBLIC_DIR, rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
    res.end("forbidden");
    return;
  }
  const data = await readFile(filePath);
  res.writeHead(200, { "content-type": MIME[extname(filePath)] ?? "application/octet-stream", "cache-control": "no-store" });
  res.end(data);
}

const lumind = createLumind({ dbPath: DB_PATH });
const seed = await seedDemo(lumind);

const server = createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
      if (url.pathname.startsWith("/api/")) {
        const body = req.method === "POST" || req.method === "DELETE" ? await readBody(req) : undefined;
        const result = await handleApi(lumind, {
          method: req.method ?? "GET",
          path: url.pathname,
          query: url.searchParams,
          body,
        });
        sendJson(res, result.status, result.json);
        return;
      }
      await serveStatic(url.pathname, res);
    } catch (err) {
      const notFound = (err as NodeJS.ErrnoException)?.code === "ENOENT";
      if (notFound) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      sendJson(res, 500, { error: { code: "internal", message: err instanceof Error ? err.message : String(err) } });
    }
  })();
});

server.listen(PORT, HOST, () => {
  const embedding = lumind.embeddingInfo();
  const tokens = lumind.tokenizerInfo();
  console.log(`Lumind web inspector: http://${HOST}:${PORT}`);
  console.log(`  db:   ${DB_PATH}`);
  console.log(`  embed: ${embedding.provider}:${embedding.modelId} (${embedding.dimensions}d)`);
  console.log(`  tokens: ${tokens.exact ? "exact" : "estimate"} ${tokens.id}`);
  console.log(`  seed: ${seed.seeded ? `wrote ${seed.count} demo memories` : "existing data kept"}`);
});

const shutdown = (): void => {
  server.close(() => {
    lumind.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

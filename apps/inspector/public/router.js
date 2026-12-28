// Pure hash-route matching for the inspector. No DOM access, so node:test can
// import this file directly and cover the routing rules.

export const ROUTES = [
  { id: "overview", nav: "overview", pattern: /^#\/overview$/ },
  { id: "agents", nav: "agents", pattern: /^#\/agents$/ },
  { id: "run", nav: "agents", pattern: /^#\/run\/([^/]+)$/ },
  { id: "memories", nav: "memories", pattern: /^#\/memories$/ },
  { id: "pack", nav: "pack", pattern: /^#\/pack$/ },
  { id: "manifests", nav: "manifests", pattern: /^#\/manifests$/ },
  { id: "ledger", nav: "ledger", pattern: /^#\/ledger$/ },
  { id: "health", nav: "health", pattern: /^#\/health$/ },
];

// Trim, drop a query string, collapse trailing slashes and lower-case.
// Anything empty or degenerate becomes the overview.
export function normalizeHash(hash) {
  const raw = String(hash ?? "").trim();
  if (!raw) return "#/overview";
  const withoutQuery = raw.split("?")[0] ?? "";
  const collapsed = withoutQuery.replace(/\/+$/, "");
  return collapsed.length > 1 ? collapsed.toLowerCase() : "#/overview";
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Returns { route, params, hash }. params are the regex capture groups, so a
// render callback should destructure them ([agent]) instead of indexing a
// sliced match.
export function matchRoute(hash) {
  const normalized = normalizeHash(hash);
  for (const route of ROUTES) {
    const match = normalized.match(route.pattern);
    if (match) return { route, params: match.slice(1).map(safeDecode), hash: normalized };
  }
  return { route: ROUTES[0], params: [], hash: normalized };
}

// Resolve a hash and pick the renderer for it. Renderers receive the params
// array, e.g. run: ([agent]) => renderRun(agent). Unknown routes use the
// overview renderer.
export function dispatchRoute(hash, renderers) {
  const match = matchRoute(hash);
  const render = renderers[match.route.id] ?? renderers.overview;
  return { ...match, render };
}

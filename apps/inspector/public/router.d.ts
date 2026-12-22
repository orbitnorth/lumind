// Type declarations for the browser-side router module (plain JS so the
// browser can import it without a build step).

export type HashRoute = { id: string; nav: string; pattern: RegExp };
export type RouteMatch = { route: HashRoute; params: string[]; hash: string };

export declare const ROUTES: HashRoute[];
export declare function normalizeHash(hash: string): string;
export declare function matchRoute(hash: string): RouteMatch;
export declare function dispatchRoute(
  hash: string,
  renderers: Record<string, (params: string[]) => unknown>,
): RouteMatch & { render: (params: string[]) => unknown };

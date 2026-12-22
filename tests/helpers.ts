// Shared test helpers. Tests use node:test + node:assert and run on Node's
// native TypeScript support (no build step, no install).

export type TestClock = {
  now: () => string;
  advance: (ms: number) => void;
  set: (iso: string) => void;
};

export function fixedClock(start = "2026-01-01T00:00:00.000Z"): TestClock {
  let t = Date.parse(start);
  return {
    now: () => new Date(t).toISOString(),
    advance: (ms: number) => {
      t += ms;
    },
    set: (iso: string) => {
      t = Date.parse(iso);
    },
  };
}

export function daysAgo(days: number, from = "2026-01-01T00:00:00.000Z"): string {
  return new Date(Date.parse(from) - days * 86_400_000).toISOString();
}

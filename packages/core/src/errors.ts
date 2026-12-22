// Lumind's error model (SDK-PLAN.md section 5). Adapter and SQLite errors are
// always wrapped into one of these codes; raw errors never leak to callers.

export type LumindErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "policy_denied"
  | "budget_exceeded"
  | "adapter_unavailable"
  | "adapter_capability_missing"
  | "rate_limited"
  | "internal";

const RETRYABLE: ReadonlySet<LumindErrorCode> = new Set([
  "adapter_unavailable",
  "rate_limited",
]);

export type LumindErrorOptions = {
  retryable?: boolean;
  requestId?: string;
  details?: unknown;
  cause?: unknown;
};

export class LumindError extends Error {
  code: LumindErrorCode;
  retryable: boolean;
  requestId: string;
  details?: unknown;

  constructor(code: LumindErrorCode, message: string, opts: LumindErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "LumindError";
    this.code = code;
    this.retryable = opts.retryable ?? RETRYABLE.has(code);
    this.requestId = opts.requestId ?? "req_local";
    this.details = opts.details;
  }
}

export function isLumindError(err: unknown): err is LumindError {
  return err instanceof LumindError;
}

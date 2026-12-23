// Policy engine: TTL, scope requirements, PII redaction, legal hold, size cap.
// Policy is code and is simulatable; enforcement happens on the write path and
// every decision is recorded in policy_decisions.

import type { MemoryKind, Policy, PolicyDecision, RememberInput } from "./types.ts";
import { redactPii, scanPii } from "./scorers.ts";
import { defaultTokenizer, type Tokenizer } from "./tokenizer.ts";

export const DEFAULT_POLICY: Policy = {
  redaction: { pii: "mask" },
};

export function memoryPolicy(partial: Partial<Policy> = {}): Policy {
  return {
    ...DEFAULT_POLICY,
    ...partial,
    redaction: { ...DEFAULT_POLICY.redaction, ...(partial.redaction ?? {}) },
    byKindTtlDays: { ...(partial.byKindTtlDays ?? {}) },
  };
}

export type PolicyOutcome = {
  allowed: boolean;
  content: string;
  sensitivity: "normal" | "pii";
  expiresAt: string | null;
  decisions: PolicyDecision[];
};

export function evaluateWritePolicy(
  input: RememberInput,
  policy: Policy,
  nowIso: string,
  tokenizer: Tokenizer = defaultTokenizer(),
): PolicyOutcome {
  const decisions: PolicyDecision[] = [];
  let content = input.content;
  let sensitivity: "normal" | "pii" = "normal";

  const scopeEntries = Object.entries(input.scope ?? {}).filter(([, v]) => v !== undefined && v !== "");
  if (policy.requireScope && scopeEntries.length === 0) {
    decisions.push({ policy: "scope", decision: "deny", reason: "scope required but none provided" });
    return { allowed: false, content, sensitivity, expiresAt: null, decisions };
  }
  decisions.push({
    policy: "scope",
    decision: "allow",
    reason: scopeEntries.length === 0 ? "default namespace" : `scope keys: ${scopeEntries.map(([k]) => k).join(", ")}`,
  });

  const pii = scanPii(content);
  if (pii.length > 0) {
    sensitivity = "pii";
    if (policy.redaction.pii === "mask") {
      const redacted = redactPii(content);
      content = redacted.text;
      decisions.push({ policy: "redaction", decision: "mask", reason: `masked ${pii.map((p) => p.type).join(", ")}` });
    } else if (policy.redaction.pii === "flag") {
      decisions.push({ policy: "redaction", decision: "flag", reason: `flagged ${pii.map((p) => p.type).join(", ")} (not masked)` });
    } else {
      decisions.push({ policy: "redaction", decision: "allow", reason: "PII present; redaction disabled" });
    }
  } else {
    decisions.push({ policy: "redaction", decision: "allow", reason: "no PII detected" });
  }

  const kind: MemoryKind = input.kind ?? "semantic";
  const ttlDays = policy.byKindTtlDays?.[kind] ?? policy.ttlDays;
  let expiresAt: string | null = null;
  if (ttlDays !== undefined && ttlDays > 0) {
    expiresAt = new Date(Date.parse(nowIso) + ttlDays * 86_400_000).toISOString();
    decisions.push({ policy: "ttl", decision: "allow", reason: `${kind} expires in ${ttlDays} days` });
  }

  if (policy.maxMemoryTokens !== undefined && tokenizer.count(content) > policy.maxMemoryTokens) {
    decisions.push({
      policy: "size",
      decision: "deny",
      reason: `content ${tokenizer.count(content)} tokens exceeds cap ${policy.maxMemoryTokens} (${tokenizer.id})`,
    });
    return { allowed: false, content, sensitivity, expiresAt, decisions };
  }

  const held = Boolean(input.legalHold || policy.legalHold);
  decisions.push({
    policy: "legal_hold",
    decision: "allow",
    reason: held ? "legal hold set; forget will be refused" : "no legal hold",
  });

  return { allowed: true, content, sensitivity, expiresAt, decisions };
}

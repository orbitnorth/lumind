// OAuth 2.1 resource-server token validation for remote MCP.
//
// The hosted server is a *resource server*: MCP clients (Claude, Cursor, etc.)
// perform OAuth 2.1 + PKCE against an external authorization server (Clerk,
// Auth0, WorkOS, a self-hosted IdP...) and present the resulting access token
// here as `Authorization: Bearer <jwt>`. We validate it; we do NOT issue
// tokens or run the authorization flow ourselves.
//
// Configuration (all required to enable OAuth validation):
//   HOSTED_OAUTH_ISSUER   - expected `iss` claim (e.g. https://your-tenant.auth0.com/)
//   HOSTED_OAUTH_AUDIENCE - expected `aud` claim (the resource identifier for this MCP server)
//   HOSTED_OAUTH_JWKS_URL - JWKS endpoint (defaults to <issuer>/.well-known/jwks.json)
//
// When not configured, OAuth validation is disabled and only Lumind API keys
// (`lm_*`) are accepted (the existing behavior).
//
// Token -> principal mapping:
//   - `sub` identifies the subject. The token MUST carry a `lumind_tenant_id`
//     and `lumind_project_id` claim (or `tenant_id`/`project_id`) binding it
//     to a provisioned project; optional `lumind_agent_id` / `agent_id` binds
//     it to an agent. This keeps tenancy explicit and auditable (no ambient
//     cross-project access from a bare identity token).

import { createPublicKey, createVerify, verify as cryptoVerify, type JsonWebKey as NodeJsonWebKey } from "node:crypto";
import type { ApiKeyScope } from "./store.ts";

export type OAuthConfig = {
  issuer: string;
  audience: string;
  jwksUrl: string;
};

export type VerifiedOAuth = {
  subject: string;
  tenantId: string;
  projectId: string;
  agentId: string | null;
  scopes: ApiKeyScope[];
  expiresAt: number; // epoch seconds
};

type Jwk = { kid?: string; kty: string; alg?: string; n?: string; e?: string; crv?: string; x?: string; y?: string; use?: string; [k: string]: unknown };
type Jwks = { keys: Jwk[] };

function base64urlDecode(s: string): Buffer {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}
function base64urlDecodeToString(s: string): string { return base64urlDecode(s).toString("utf8"); }

function parseJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown>; signingInput: string; signature: Buffer } {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed JWT");
  const [h, p, s] = parts as [string, string, string];
  const header = JSON.parse(base64urlDecodeToString(h)) as Record<string, unknown>;
  const payload = JSON.parse(base64urlDecodeToString(p)) as Record<string, unknown>;
  return { header, payload, signingInput: `${h}.${p}`, signature: base64urlDecode(s) };
}

function algFor(header: Record<string, unknown>): { nodeAlg: string; kind: "rsa" | "ec" } {
  const alg = String(header.alg ?? "");
  if (alg === "RS256") return { nodeAlg: "RSA-SHA256", kind: "rsa" };
  if (alg === "RS384") return { nodeAlg: "RSA-SHA384", kind: "rsa" };
  if (alg === "RS512") return { nodeAlg: "RSA-SHA512", kind: "rsa" };
  if (alg === "ES256") return { nodeAlg: "SHA256", kind: "ec" };
  if (alg === "ES384") return { nodeAlg: "SHA384", kind: "ec" };
  if (alg === "ES512") return { nodeAlg: "SHA512", kind: "ec" };
  throw new Error(`unsupported JWT alg: ${alg || "(missing)"}`);
}

function jwkToPublicKey(jwk: Jwk) {
  // node:crypto accepts JWK objects directly via createPublicKey({ key, format: 'jwk' }).
  return createPublicKey({ key: jwk as unknown as NodeJsonWebKey, format: "jwk" });
}

function verifySignature(signingInput: string, signature: Buffer, jwk: Jwk, alg: { nodeAlg: string; kind: "rsa" | "ec" }): boolean {
  const key = jwkToPublicKey(jwk);
  if (alg.kind === "rsa") {
    const v = createVerify(alg.nodeAlg);
    v.update(signingInput);
    v.end();
    return v.verify(key, signature);
  }
  // ECDSA: JOSE uses raw (r||s) signature; node crypto.verify expects DER for ECDSA keys.
  // Try DER first, fall back to raw->DER conversion.
  try {
    if (cryptoVerify(alg.nodeAlg, Buffer.from(signingInput), key, signature)) return true;
  } catch { /* fall through */ }
  const der = rawEcdsaToDer(signature);
  if (der) {
    try { return cryptoVerify(alg.nodeAlg, Buffer.from(signingInput), key, der); } catch { return false; }
  }
  return false;
}

function rawEcdsaToDer(sig: Buffer): Buffer | null {
  // raw is r||s, each half the key size (32 for P-256, 48 for P-384, 66 for P-521)
  if (sig.length % 2 !== 0) return null;
  const half = sig.length / 2;
  const r = trimLeadingZeros(sig.subarray(0, half));
  const s = trimLeadingZeros(sig.subarray(half));
  const rEnc = encodeDerInt(r);
  const sEnc = encodeDerInt(s);
  const seqLen = rEnc.length + sEnc.length;
  return Buffer.concat([Buffer.from([0x30, seqLen]), rEnc, sEnc]);
}
function trimLeadingZeros(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  let out = buf.subarray(i);
  // if high bit set, prefix 0x00 to keep positive
  if (out[0]! & 0x80) out = Buffer.concat([Buffer.from([0x00]), out]);
  return out;
}
function encodeDerInt(v: Buffer): Buffer {
  return Buffer.concat([Buffer.from([0x02, v.length]), v]);
}

async function fetchJwks(url: string): Promise<Jwks> {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
  return (await res.json()) as Jwks;
}

function claimString(payload: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = payload[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return null;
}

function parseScopes(payload: Record<string, unknown>): ApiKeyScope[] {
  const raw = payload.scope ?? payload.scopes ?? payload["lumind_scopes"];
  const items: string[] = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string")
    : typeof raw === "string" ? raw.split(/[\s,]+/).filter(Boolean) : [];
  const allowed = new Set<ApiKeyScope>(["read", "write", "admin"]);
  const scopes = items.filter((s): s is ApiKeyScope => allowed.has(s as ApiKeyScope));
  return scopes.length > 0 ? scopes : ["read"];
}

export class OAuthVerifier {
  private readonly cfg: OAuthConfig;
  private jwksCache: { keys: Jwk[]; fetchedAt: number } | null = null;
  private readonly ttlMs: number;

  constructor(cfg: OAuthConfig, opts?: { jwksCacheTtlMs?: number }) {
    this.cfg = cfg;
    this.ttlMs = opts?.jwksCacheTtlMs ?? 5 * 60 * 1000;
  }

  async verify(token: string): Promise<VerifiedOAuth> {
    const { header, payload, signingInput, signature } = parseJwt(token);
    const alg = algFor(header);
    const kid = typeof header.kid === "string" ? header.kid : undefined;
    const jwk = await this.resolveKey(kid, String(header.alg ?? ""));
    if (!verifySignature(signingInput, signature, jwk, alg)) {
      throw new Error("invalid token signature");
    }

    const iss = claimString(payload, "iss");
    if (iss !== this.cfg.issuer) throw new Error("invalid token issuer");
    const aud = payload.aud;
    const audOk = typeof aud === "string" ? aud === this.cfg.audience : Array.isArray(aud) ? aud.includes(this.cfg.audience) : false;
    if (!audOk) throw new Error("invalid token audience");
    const exp = typeof payload.exp === "number" ? payload.exp : Number(payload.exp);
    if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) throw new Error("token expired");
    const nbf = payload.nbf;
    if (typeof nbf === "number" && nbf > Math.floor(Date.now() / 1000) + 30) throw new Error("token not yet valid");

    const tenantId = claimString(payload, "lumind_tenant_id", "tenant_id");
    const projectId = claimString(payload, "lumind_project_id", "project_id");
    if (!tenantId || !projectId) throw new Error("token missing lumind_tenant_id/lumind_project_id claims");
    const agentId = claimString(payload, "lumind_agent_id", "agent_id");
    const subject = claimString(payload, "sub") ?? "oauth-subject";
    return { subject, tenantId, projectId, agentId, scopes: parseScopes(payload), expiresAt: exp };
  }

  private async resolveKey(kid: string | undefined, alg: string): Promise<Jwk> {
    const now = Date.now();
    if (!this.jwksCache || now - this.jwksCache.fetchedAt > this.ttlMs) {
      this.jwksCache = { keys: (await fetchJwks(this.cfg.jwksUrl)).keys ?? [], fetchedAt: now };
    }
    let match = kid ? this.jwksCache.keys.find((k) => k.kid === kid) : undefined;
    if (!match) {
      // one forced refresh on miss (key rotation)
      this.jwksCache = { keys: (await fetchJwks(this.cfg.jwksUrl)).keys ?? [], fetchedAt: Date.now() };
      match = kid ? this.jwksCache.keys.find((k) => k.kid === kid) : this.jwksCache.keys.find((k) => (!k.alg || k.alg === alg) && k.use !== "enc");
    }
    if (!match) throw new Error("no matching JWKS key");
    return match;
  }
}

export function oauthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): OAuthConfig | null {
  const issuer = env.HOSTED_OAUTH_ISSUER;
  const audience = env.HOSTED_OAUTH_AUDIENCE;
  if (!issuer || !audience) return null;
  const jwksUrl = env.HOSTED_OAUTH_JWKS_URL || `${issuer.replace(/\/$/, "")}/.well-known/jwks.json`;
  return { issuer, audience, jwksUrl };
}

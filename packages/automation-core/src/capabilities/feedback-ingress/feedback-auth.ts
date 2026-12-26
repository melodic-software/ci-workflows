import {
  FEEDBACK_LIMITS,
  type FeedbackHttpFetch,
  type FeedbackIdentity,
  type FeedbackRateLimitDecision,
  type FeedbackRateLimiter,
  type KvNamespacePort,
} from "./feedback-contract.ts";

const CF_TEAM_DOMAIN_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/u;
const DEFAULT_CLOCK_SKEW_SECONDS = 30;
const JWKS_TIMEOUT_MS = 10_000;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface FeedbackAuthResult {
  readonly ok: boolean;
  readonly identity: FeedbackIdentity | null;
  readonly error: string;
}

export interface CloudflareAccessAuthConfig {
  readonly teamDomain: string;
  readonly policyAud: string;
  readonly fetchImpl?: FeedbackHttpFetch | undefined;
  readonly clockSkewSeconds?: number | undefined;
}

export interface HmacInviteAuthConfig {
  readonly secret: string;
  readonly expectedRepo?: string | undefined;
  readonly clockSkewSeconds?: number | undefined;
}

export interface HmacInviteClaims {
  readonly sub: string;
  readonly exp: number;
  readonly nbf?: number | undefined;
  readonly repo?: string | undefined;
  readonly scope?: string | undefined;
}

function base64UrlToBytes(segment: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(segment)) return null;
  const padded = segment
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(segment.length / 4) * 4, "=");
  try {
    const binary = globalThis.atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return globalThis.btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeJsonSegment<T>(segment: string): T | null {
  const bytes = base64UrlToBytes(segment);
  if (!bytes) return null;
  try {
    return JSON.parse(textDecoder.decode(bytes)) as T;
  } catch {
    return null;
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function audMatches(aud: unknown, expectedAud: string): boolean {
  if (typeof aud === "string") return aud === expectedAud;
  if (Array.isArray(aud)) return aud.some((item) => item === expectedAud);
  return false;
}

function validateAccessJwtClaims(
  payload: Record<string, unknown>,
  teamDomain: string,
  policyAud: string,
  nowSeconds: number,
  skew: number,
): FeedbackAuthResult {
  if (payload.iss !== teamDomain) {
    return { ok: false, identity: null, error: "Cloudflare Access JWT iss mismatch" };
  }
  if (!audMatches(payload.aud, policyAud)) {
    return { ok: false, identity: null, error: "Cloudflare Access JWT aud mismatch" };
  }
  if (
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSeconds - skew
  ) {
    return { ok: false, identity: null, error: "Cloudflare Access JWT is expired" };
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf > nowSeconds + skew)
  ) {
    return { ok: false, identity: null, error: "Cloudflare Access JWT is not yet valid" };
  }
  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  const subject = email || sub;
  if (!subject) {
    return { ok: false, identity: null, error: "Cloudflare Access JWT missing subject" };
  }
  return {
    ok: true,
    identity: {
      subject,
      authMethod: "cloudflare-access",
      ...(email ? { email } : {}),
    },
    error: "",
  };
}

export async function verifyCloudflareAccessJwt(
  token: string,
  config: CloudflareAccessAuthConfig,
  nowMs = Date.now(),
): Promise<FeedbackAuthResult> {
  const teamDomain = config.teamDomain.trim().replace(/\/+$/u, "");
  const policyAud = config.policyAud.trim();
  if (!CF_TEAM_DOMAIN_RE.test(teamDomain) || !policyAud) {
    return { ok: false, identity: null, error: "Invalid Cloudflare Access verifier configuration" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, identity: null, error: "Malformed Cloudflare Access JWT" };
  }
  const [headerSeg = "", payloadSeg = "", sigSeg = ""] = parts;
  const header = decodeJsonSegment<{ readonly alg?: string; readonly kid?: string }>(headerSeg);
  const payload = decodeJsonSegment<Record<string, unknown>>(payloadSeg);
  const signature = base64UrlToBytes(sigSeg);
  if (!header || !payload || !signature || header.alg !== "RS256" || !header.kid) {
    return {
      ok: false,
      identity: null,
      error: "Unsupported or malformed Cloudflare Access JWT header",
    };
  }

  const fetchImpl = config.fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  const res = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
  });
  if (!res.ok) {
    return {
      ok: false,
      identity: null,
      error: `Failed to fetch Cloudflare Access JWKS (HTTP ${res.status})`,
    };
  }
  const jwks = (await res.json()) as {
    readonly keys?: readonly JsonWebKey[];
  };
  const jwk = Array.isArray(jwks.keys)
    ? jwks.keys.find(
        (key) =>
          (key as { readonly kid?: string }).kid === header.kid &&
          key.kty === "RSA" &&
          (!key.alg || key.alg === "RS256"),
      )
    : undefined;
  if (!jwk) {
    return { ok: false, identity: null, error: "Cloudflare Access JWT signing key not found" };
  }
  const cryptoKey = await globalThis.crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const validSig = await globalThis.crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    toArrayBuffer(signature),
    toArrayBuffer(textEncoder.encode(`${headerSeg}.${payloadSeg}`)),
  );
  if (!validSig) {
    return {
      ok: false,
      identity: null,
      error: "Cloudflare Access JWT signature verification failed",
    };
  }
  const skew = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  return validateAccessJwtClaims(payload, teamDomain, policyAud, Math.floor(nowMs / 1000), skew);
}

async function importHmacKey(secret: string, usages: readonly KeyUsage[]): Promise<CryptoKey> {
  return await globalThis.crypto.subtle.importKey(
    "raw",
    toArrayBuffer(textEncoder.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [...usages],
  );
}

export async function signHmacInviteToken(
  claims: HmacInviteClaims,
  secret: string,
): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error("HMAC invite secret must be at least 16 characters");
  }
  const payloadSeg = bytesToBase64Url(textEncoder.encode(JSON.stringify(claims)));
  const key = await importHmacKey(secret, ["sign"]);
  const sigBuf = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBuffer(textEncoder.encode(payloadSeg)),
  );
  return `${payloadSeg}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

function validateHmacClaims(
  claims: HmacInviteClaims,
  config: HmacInviteAuthConfig,
  nowMs: number,
): FeedbackAuthResult {
  const nowSeconds = Math.floor(nowMs / 1000);
  const skew = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  if (
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSeconds - skew
  ) {
    return { ok: false, identity: null, error: "HMAC invite token expired" };
  }
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== "number" ||
      !Number.isFinite(claims.nbf) ||
      claims.nbf > nowSeconds + skew)
  ) {
    return { ok: false, identity: null, error: "HMAC invite token not yet valid" };
  }
  const subject = typeof claims.sub === "string" ? claims.sub.trim() : "";
  if (!subject) {
    return { ok: false, identity: null, error: "HMAC invite token missing subject" };
  }
  if (config.expectedRepo && claims.repo !== config.expectedRepo) {
    return { ok: false, identity: null, error: "HMAC invite token repository scope mismatch" };
  }
  return {
    ok: true,
    identity: {
      subject,
      authMethod: "hmac-invite",
      ...(claims.scope ? { scope: claims.scope } : {}),
    },
    error: "",
  };
}

export async function verifyHmacInviteToken(
  token: string,
  config: HmacInviteAuthConfig,
  nowMs = Date.now(),
): Promise<FeedbackAuthResult> {
  if (!config.secret || config.secret.length < 16) {
    return { ok: false, identity: null, error: "HMAC invite verifier is misconfigured" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 2) {
    return { ok: false, identity: null, error: "Malformed HMAC invite token" };
  }
  const [payloadSeg = "", sigSeg = ""] = parts;
  const sigBytes = base64UrlToBytes(sigSeg);
  const claims = decodeJsonSegment<HmacInviteClaims>(payloadSeg);
  if (!sigBytes || !claims) {
    return { ok: false, identity: null, error: "Unreadable HMAC invite token" };
  }
  const key = await importHmacKey(config.secret, ["verify"]);
  const valid = await globalThis.crypto.subtle.verify(
    "HMAC",
    key,
    toArrayBuffer(sigBytes),
    toArrayBuffer(textEncoder.encode(payloadSeg)),
  );
  if (!valid) {
    return { ok: false, identity: null, error: "HMAC invite token signature invalid" };
  }
  return validateHmacClaims(claims, config, nowMs);
}

export interface RateLimiterConfig {
  readonly maxRequests?: number | undefined;
  readonly windowMs?: number | undefined;
}

export function createMemoryRateLimiter(config: RateLimiterConfig = {}): FeedbackRateLimiter {
  const maxRequests = Math.max(1, config.maxRequests ?? FEEDBACK_LIMITS.defaultRateLimitPerWindow);
  const windowMs = Math.max(1_000, config.windowMs ?? FEEDBACK_LIMITS.defaultRateLimitWindowMs);
  const buckets = new Map<string, { count: number; resetAtMs: number }>();

  return {
    async checkAndConsume(identityKey: string, nowMs: number): Promise<FeedbackRateLimitDecision> {
      const existing = buckets.get(identityKey);
      if (!existing || nowMs >= existing.resetAtMs) {
        const resetAtMs = nowMs + windowMs;
        buckets.set(identityKey, { count: 1, resetAtMs });
        return {
          allowed: true,
          remaining: maxRequests - 1,
          resetAtMs,
          retryAfterSeconds: 0,
        };
      }
      if (existing.count >= maxRequests) {
        return {
          allowed: false,
          remaining: 0,
          resetAtMs: existing.resetAtMs,
          retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000)),
        };
      }
      existing.count += 1;
      return {
        allowed: true,
        remaining: maxRequests - existing.count,
        resetAtMs: existing.resetAtMs,
        retryAfterSeconds: 0,
      };
    },
  };
}

export interface KvRateLimiterConfig extends RateLimiterConfig {
  readonly kv: KvNamespacePort;
  readonly keyPrefix?: string | undefined;
}

export function createKvRateLimiter(config: KvRateLimiterConfig): FeedbackRateLimiter {
  const maxRequests = Math.max(1, config.maxRequests ?? FEEDBACK_LIMITS.defaultRateLimitPerWindow);
  const windowMs = Math.max(1_000, config.windowMs ?? FEEDBACK_LIMITS.defaultRateLimitWindowMs);
  const prefix = (config.keyPrefix ?? "feedback-rl").trim() || "feedback-rl";

  return {
    async checkAndConsume(identityKey: string, nowMs: number): Promise<FeedbackRateLimitDecision> {
      const bucketId = Math.floor(nowMs / windowMs);
      const resetAtMs = (bucketId + 1) * windowMs;
      const key = `${prefix}:${bucketId}:${identityKey}`;
      const raw = await config.kv.get(key);
      const current = raw ? Number.parseInt(raw, 10) : 0;
      const count = Number.isFinite(current) && current > 0 ? current : 0;
      if (count >= maxRequests) {
        return {
          allowed: false,
          remaining: 0,
          resetAtMs,
          retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
        };
      }
      const next = count + 1;
      const ttlSeconds = Math.max(60, Math.ceil(windowMs / 1000) + 60);
      await config.kv.put(key, String(next), { expirationTtl: ttlSeconds });
      return {
        allowed: true,
        remaining: maxRequests - next,
        resetAtMs,
        retryAfterSeconds: 0,
      };
    },
  };
}

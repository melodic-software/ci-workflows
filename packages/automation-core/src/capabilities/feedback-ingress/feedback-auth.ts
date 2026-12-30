import { trimTrailingChar } from "#shared/runtime/index.ts";

import type { FeedbackHttpFetch, FeedbackIdentity } from "./feedback-contract.ts";
import { verifyJwtWithJwks } from "./feedback-jwks.ts";

const CF_TEAM_DOMAIN_RE =
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/u;
const DEFAULT_CLOCK_SKEW_SECONDS = 30;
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
  readonly fetchImpl: FeedbackHttpFetch;
  readonly clockSkewSeconds?: number | undefined;
  readonly subjectAllowedRepositories?: Readonly<Record<string, readonly string[]>> | undefined;
}

export interface HmacInviteAuthConfig {
  readonly secret: string;
  readonly expectedRepo?: string | undefined;
  readonly requireRepo?: boolean | undefined;
  readonly expectedScope?: string | undefined;
  readonly clockSkewSeconds?: number | undefined;
}

export interface HmacInviteClaims {
  readonly sub: string;
  readonly exp: number;
  readonly nbf?: number | undefined;
  readonly repo?: string | undefined;
  readonly scope?: string | undefined;
  readonly targetNumber?: number | undefined;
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
  if (!sub || sub.includes("@")) {
    return { ok: false, identity: null, error: "Cloudflare Access JWT missing opaque subject" };
  }
  return {
    ok: true,
    identity: {
      subject: sub,
      authMethod: "cloudflare-access",
      ...(email ? { email } : {}),
    },
    error: "",
  };
}

function resolveAccessAllowedRepositories(
  identity: FeedbackIdentity,
  scopes?: Readonly<Record<string, readonly string[]>>,
): readonly string[] | undefined {
  if (!scopes) return undefined;
  const normalizedMap = new Map<string, readonly string[]>();
  for (const [key, repos] of Object.entries(scopes)) {
    const k = key.trim().toLowerCase();
    if (k) normalizedMap.set(k, repos);
  }
  const emailKey = identity.email?.trim().toLowerCase() ?? "";
  const subKey = identity.subject.trim().toLowerCase();
  const matched =
    (emailKey ? normalizedMap.get(emailKey) : undefined) ??
    normalizedMap.get(subKey) ??
    normalizedMap.get("*");
  if (!matched) return [];
  return matched.map((r) => r.trim().toLowerCase()).filter(Boolean);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function verifyCloudflareAccessJwt(
  token: string,
  config: CloudflareAccessAuthConfig,
  nowMs = Date.now(),
): Promise<FeedbackAuthResult> {
  const teamDomain = trimTrailingChar(config.teamDomain.trim(), "/");
  const policyAud = config.policyAud.trim();
  if (!CF_TEAM_DOMAIN_RE.test(teamDomain) || !policyAud) {
    return { ok: false, identity: null, error: "Invalid Cloudflare Access verifier configuration" };
  }
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, identity: null, error: "Malformed Cloudflare Access JWT" };
  }
  const [headerSeg = "", payloadSeg = "", sigSeg = ""] = parts;
  const header = decodeJsonSegment<{ readonly alg?: unknown; readonly kid?: unknown }>(headerSeg);
  const payload = decodeJsonSegment<unknown>(payloadSeg);
  const signature = base64UrlToBytes(sigSeg);
  const kid = typeof header?.kid === "string" ? header.kid.trim() : "";
  if (!header || !isPlainRecord(payload) || !signature || header.alg !== "RS256" || !kid) {
    return {
      ok: false,
      identity: null,
      error: "Unsupported or malformed Cloudflare Access JWT header",
    };
  }
  const skew = config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  const claimsCheck = validateAccessJwtClaims(
    payload,
    teamDomain,
    policyAud,
    Math.floor(nowMs / 1000),
    skew,
  );
  if (!claimsCheck.ok) {
    return claimsCheck;
  }
  const sigCheck = await verifyJwtWithJwks({
    teamDomain,
    kid,
    signingInput: `${headerSeg}.${payloadSeg}`,
    signature,
    fetchImpl: config.fetchImpl,
    nowMs,
  });
  if (!sigCheck.ok) {
    return { ok: false, identity: null, error: sigCheck.error };
  }
  const baseIdentity = claimsCheck.identity;
  if (!baseIdentity) return claimsCheck;
  const allowedRepositories = resolveAccessAllowedRepositories(
    baseIdentity,
    config.subjectAllowedRepositories,
  );
  if (allowedRepositories === undefined) return claimsCheck;
  return {
    ok: true,
    identity: { ...baseIdentity, allowedRepositories },
    error: "",
  };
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
  if (!claims.sub || claims.sub.trim() === "" || claims.sub.includes("@")) {
    throw new Error("HMAC invite sub claim must be a non-empty opaque identifier");
  }
  if (claims.targetNumber !== undefined && parsePositiveTarget(claims.targetNumber) === undefined) {
    throw new Error("HMAC invite targetNumber claim must be a positive safe integer");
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

function parsePositiveTarget(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : undefined;
}

function checkHmacTimeWindow(
  claims: HmacInviteClaims,
  nowSeconds: number,
  skew: number,
): string | null {
  if (
    typeof claims.exp !== "number" ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSeconds - skew
  ) {
    return "HMAC invite token expired";
  }
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== "number" ||
      !Number.isFinite(claims.nbf) ||
      claims.nbf > nowSeconds + skew)
  ) {
    return "HMAC invite token not yet valid";
  }
  return null;
}

function checkHmacScopeClaims(
  claims: HmacInviteClaims,
  config: HmacInviteAuthConfig,
): string | null {
  const claimRepo = typeof claims.repo === "string" ? claims.repo.trim() : "";
  if (config.expectedRepo && claimRepo.toLowerCase() !== config.expectedRepo.trim().toLowerCase()) {
    return "HMAC invite token repository scope mismatch";
  }
  if (config.requireRepo && !claimRepo) {
    return "HMAC invite token missing repository scope";
  }
  if (config.expectedScope && claims.scope !== config.expectedScope) {
    return "HMAC invite token scope mismatch";
  }
  if (claims.targetNumber !== undefined && parsePositiveTarget(claims.targetNumber) === undefined) {
    return "HMAC invite token has invalid targetNumber claim";
  }
  return null;
}

function validateHmacClaims(
  claims: HmacInviteClaims,
  config: HmacInviteAuthConfig,
  nowMs: number,
): FeedbackAuthResult {
  const timeErr = checkHmacTimeWindow(
    claims,
    Math.floor(nowMs / 1000),
    config.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS,
  );
  if (timeErr !== null) return { ok: false, identity: null, error: timeErr };
  const subject = typeof claims.sub === "string" ? claims.sub.trim() : "";
  if (!subject || subject.includes("@")) {
    return { ok: false, identity: null, error: "HMAC invite token missing opaque subject" };
  }
  const scopeErr = checkHmacScopeClaims(claims, config);
  if (scopeErr !== null) return { ok: false, identity: null, error: scopeErr };
  const claimRepo = typeof claims.repo === "string" ? claims.repo.trim() : "";
  const allowedTargetNumber = parsePositiveTarget(claims.targetNumber);
  return {
    ok: true,
    identity: {
      subject,
      authMethod: "hmac-invite",
      ...(claims.scope ? { scope: claims.scope } : {}),
      ...(claimRepo ? { allowedRepo: claimRepo } : {}),
      ...(allowedTargetNumber === undefined ? {} : { allowedTargetNumber }),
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

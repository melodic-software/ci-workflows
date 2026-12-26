import type { FeedbackHttpFetch } from "./feedback-contract.ts";

const JWKS_TIMEOUT_MS = 10_000;
const JWKS_CACHE_TTL_MS = 5 * 60_000;
const JWKS_MISS_COOLDOWN_MS = 15_000;
const textEncoder = new TextEncoder();

interface CachedJwksEntry {
  readonly keys: readonly JsonWebKey[];
  readonly fetchedAtMs: number;
}

export interface JwksVerifyRequest {
  readonly teamDomain: string;
  readonly kid: string;
  readonly signingInput: string;
  readonly signature: Uint8Array;
  readonly fetchImpl: FeedbackHttpFetch;
  readonly nowMs: number;
}

const jwksCacheByFetch = new WeakMap<FeedbackHttpFetch, Map<string, CachedJwksEntry>>();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function findMatchingRsaKey(keys: readonly JsonWebKey[], kid: string): JsonWebKey | undefined {
  return keys.find(
    (key) =>
      (key as { readonly kid?: string }).kid === kid &&
      key.kty === "RSA" &&
      (!key.alg || key.alg === "RS256") &&
      (key.use === undefined || key.use === "sig"),
  );
}

async function fetchJwksKeys(
  teamDomain: string,
  fetchImpl: FeedbackHttpFetch,
): Promise<{ readonly ok: boolean; readonly keys: readonly JsonWebKey[]; readonly error: string }> {
  const res = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
  });
  if (!res.ok) {
    return {
      ok: false,
      keys: [],
      error: `Failed to fetch Cloudflare Access JWKS (HTTP ${res.status})`,
    };
  }
  const jwks = (await res.json()) as { readonly keys?: readonly JsonWebKey[] };
  return { ok: true, keys: Array.isArray(jwks.keys) ? jwks.keys : [], error: "" };
}

async function resolveJwksKey(
  teamDomain: string,
  kid: string,
  fetchImpl: FeedbackHttpFetch,
  nowMs: number,
): Promise<{ readonly ok: boolean; readonly jwk: JsonWebKey | null; readonly error: string }> {
  let domainMap = jwksCacheByFetch.get(fetchImpl);
  if (!domainMap) {
    domainMap = new Map<string, CachedJwksEntry>();
    jwksCacheByFetch.set(fetchImpl, domainMap);
  }
  const cached = domainMap.get(teamDomain);
  if (cached && nowMs - cached.fetchedAtMs < JWKS_CACHE_TTL_MS) {
    const hit = findMatchingRsaKey(cached.keys, kid);
    if (hit) return { ok: true, jwk: hit, error: "" };
    if (nowMs - cached.fetchedAtMs < JWKS_MISS_COOLDOWN_MS) {
      return { ok: false, jwk: null, error: "Cloudflare Access JWT signing key not found" };
    }
  }
  const fetched = await fetchJwksKeys(teamDomain, fetchImpl);
  if (!fetched.ok) return { ok: false, jwk: null, error: fetched.error };
  domainMap.set(teamDomain, { keys: fetched.keys, fetchedAtMs: nowMs });
  const jwk = findMatchingRsaKey(fetched.keys, kid);
  return jwk
    ? { ok: true, jwk, error: "" }
    : { ok: false, jwk: null, error: "Cloudflare Access JWT signing key not found" };
}

export async function verifyJwtWithJwks(
  req: JwksVerifyRequest,
): Promise<{ readonly ok: boolean; readonly error: string }> {
  try {
    const keyRes = await resolveJwksKey(req.teamDomain, req.kid, req.fetchImpl, req.nowMs);
    if (!keyRes.ok || !keyRes.jwk) {
      return { ok: false, error: keyRes.error };
    }
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      "jwk",
      keyRes.jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const validSig = await globalThis.crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      toArrayBuffer(req.signature),
      toArrayBuffer(textEncoder.encode(req.signingInput)),
    );
    return validSig
      ? { ok: true, error: "" }
      : { ok: false, error: "Cloudflare Access JWT signature verification failed" };
  } catch {
    return { ok: false, error: "Cloudflare Access JWKS verification failed" };
  }
}

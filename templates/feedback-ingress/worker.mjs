import {
  CloudflareKvAttachmentStore,
  computeMaxRequestBodyBytes,
  createCompositeRateLimiter,
  createFeedbackIngressHandler,
  createGitHubAppTokenProvider,
  createKvRateLimiter,
  createMemoryRateLimiter,
  FEEDBACK_LIMITS,
  GitHubIssueSink,
  isGitHubAppInstallationToken,
} from "../../packages/automation-core/src/capabilities/feedback-ingress/index.ts";

const FALLBACK_MEMORY_LIMITERS = new Map();
const KV_LIMITERS_BY_BINDING = new WeakMap();
const APP_TOKEN_PROVIDERS = new Map();
const DEFAULT_FETCH = (url, init) => globalThis.fetch(url, init);

function getIsolateMemoryLimiter(maxRequests) {
  let limiter = FALLBACK_MEMORY_LIMITERS.get(maxRequests);
  if (!limiter) {
    limiter = createMemoryRateLimiter({
      maxRequests,
      windowMs: FEEDBACK_LIMITS.defaultRateLimitWindowMs,
    });
    FALLBACK_MEMORY_LIMITERS.set(maxRequests, limiter);
  }
  return limiter;
}

function getIsolateKvLimiter(kv, maxRequests) {
  let byCap = KV_LIMITERS_BY_BINDING.get(kv);
  if (!byCap) {
    byCap = new Map();
    KV_LIMITERS_BY_BINDING.set(kv, byCap);
  }
  let limiter = byCap.get(maxRequests);
  if (!limiter) {
    limiter = createKvRateLimiter({
      kv,
      maxRequests,
      windowMs: FEEDBACK_LIMITS.defaultRateLimitWindowMs,
    });
    byCap.set(maxRequests, limiter);
  }
  return limiter;
}

function parseCsv(raw) {
  return String(raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parsePositiveInt(raw, fallback) {
  const parsed = Number.parseInt(String(raw ?? ""), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseTargetNumbers(raw) {
  return parseCsv(raw)
    .map((item) => Number.parseInt(item, 10))
    .filter((n) => Number.isSafeInteger(n) && n > 0);
}

function buildAuthConfig(env, fetchImpl) {
  const teamDomain = String(env?.CF_ACCESS_TEAM_DOMAIN ?? "").trim();
  const policyAud = String(env?.CF_ACCESS_POLICY_AUD ?? "").trim();
  const cloudflareAccess =
    teamDomain && policyAud && !teamDomain.includes("<") && !policyAud.includes("<")
      ? { teamDomain, policyAud, fetchImpl }
      : undefined;
  const hmacSecret = String(env?.HMAC_INVITE_SECRET ?? "").trim();
  const targetRepo = String(env?.TARGET_REPOSITORY ?? "").trim();
  const hmacInvite =
    hmacSecret.length >= 16
      ? { secret: hmacSecret, expectedRepo: targetRepo, expectedScope: "feedback" }
      : undefined;
  return { cloudflareAccess, hmacInvite };
}

function defaultAuditLogger(event) {
  if (event.kind === "submitted") return;
  const payload = JSON.stringify({ service: "feedback-ingress", ...event });
  if (
    event.kind === "sink_error" ||
    event.kind === "attachment_error" ||
    event.kind === "attachment_orphaned"
  ) {
    console.error(payload);
  } else {
    console.warn(payload);
  }
}

function misconfiguredHandler() {
  return async () =>
    new Response(JSON.stringify({ ok: false, error: "Feedback ingress is not configured" }), {
      status: 503,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
}

function getCachedAppTokenProvider({
  appId,
  installationId,
  privateKeyPem,
  targetRepo,
  apiBaseUrl,
  fetchImpl,
}) {
  const cacheKey = `${appId}:${installationId}:${targetRepo}:${apiBaseUrl ?? ""}`;
  const existing = APP_TOKEN_PROVIDERS.get(cacheKey);
  if (existing && existing.privateKeyPem === privateKeyPem) {
    return existing.provider;
  }
  const provider = createGitHubAppTokenProvider({
    appId,
    installationId,
    privateKeyPem,
    repository: targetRepo,
    apiBaseUrl,
    fetchImpl,
  });
  APP_TOKEN_PROVIDERS.set(cacheKey, { privateKeyPem, provider });
  return provider;
}

function resolveWorkerTokenProvider({ env, overrides, targetRepo, fetchImpl }) {
  const appId = String(env?.GITHUB_APP_ID ?? "").trim();
  const installationId = String(env?.GITHUB_APP_INSTALLATION_ID ?? "").trim();
  const privateKeyPem = String(env?.GITHUB_APP_PRIVATE_KEY ?? "").trim();
  const apiBaseUrl = String(env?.GITHUB_API_BASE_URL ?? "").trim() || undefined;
  if (appId && installationId && privateKeyPem) {
    if (overrides.fetchImpl || overrides.now) {
      return createGitHubAppTokenProvider({
        appId,
        installationId,
        privateKeyPem,
        repository: targetRepo,
        apiBaseUrl,
        fetchImpl,
        now: overrides.now,
      });
    }
    return getCachedAppTokenProvider({
      appId,
      installationId,
      privateKeyPem,
      targetRepo,
      apiBaseUrl,
      fetchImpl,
    });
  }
  const staticToken = String(env?.GITHUB_FEEDBACK_TOKEN ?? "").trim();
  return isGitHubAppInstallationToken(staticToken) ? async () => staticToken : null;
}

function buildWorkerStorage({
  env,
  overrides,
  targetRepo,
  tokenProvider,
  fetchImpl,
  maxAttachmentBytes,
}) {
  const sink =
    overrides.sink ??
    new GitHubIssueSink({
      repository: targetRepo,
      tokenProvider,
      apiBaseUrl: String(env?.GITHUB_API_BASE_URL ?? "").trim() || undefined,
      fetchImpl,
    });
  const attachmentStore =
    overrides.attachmentStore ??
    (env?.FEEDBACK_ATTACHMENTS_KV
      ? new CloudflareKvAttachmentStore({
          kv: env.FEEDBACK_ATTACHMENTS_KV,
          maxBytes: maxAttachmentBytes,
        })
      : undefined);
  return { sink, attachmentStore };
}

export function createWorkerHandler(env, overrides = {}) {
  const targetRepo = String(env?.TARGET_REPOSITORY ?? "").trim();
  const fetchImpl = overrides.fetchImpl ?? DEFAULT_FETCH;
  const { cloudflareAccess, hmacInvite } = buildAuthConfig(env, fetchImpl);

  if (!targetRepo || (!cloudflareAccess && !hmacInvite)) {
    return misconfiguredHandler();
  }

  const maxAttachmentBytes = parsePositiveInt(
    env?.MAX_ATTACHMENT_BYTES,
    FEEDBACK_LIMITS.defaultMaxAttachmentBytes,
  );
  const rateLimitPerHour = parsePositiveInt(
    env?.RATE_LIMIT_PER_HOUR,
    FEEDBACK_LIMITS.defaultRateLimitPerWindow,
  );

  let storage;
  try {
    const tokenProvider = resolveWorkerTokenProvider({ env, overrides, targetRepo, fetchImpl });
    if (!tokenProvider && !overrides.sink) {
      return misconfiguredHandler();
    }
    storage = buildWorkerStorage({
      env,
      overrides,
      targetRepo,
      tokenProvider: tokenProvider ?? (async () => ""),
      fetchImpl,
      maxAttachmentBytes,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        service: "feedback-ingress",
        kind: "config_error",
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
    return misconfiguredHandler();
  }

  const isolateLimiter = getIsolateMemoryLimiter(rateLimitPerHour);
  const rateLimiter =
    overrides.rateLimiter ??
    (env?.FEEDBACK_RATELIMIT_KV
      ? createCompositeRateLimiter([
          isolateLimiter,
          getIsolateKvLimiter(env.FEEDBACK_RATELIMIT_KV, rateLimitPerHour),
        ])
      : isolateLimiter);

  return createFeedbackIngressHandler({
    repository: targetRepo,
    allowedOrigins: parseCsv(env?.ALLOWED_ORIGINS),
    allowedTargetNumbers: parseTargetNumbers(env?.ALLOWED_TARGET_NUMBERS),
    sink: storage.sink,
    attachmentStore: storage.attachmentStore,
    cloudflareAccess,
    hmacInvite,
    rateLimiter,
    onEvent: overrides.onEvent ?? defaultAuditLogger,
    maxAttachmentBytes,
    maxRequestBodyBytes: computeMaxRequestBodyBytes(maxAttachmentBytes),
    now: overrides.now,
    createId: overrides.createId,
  });
}

export default {
  async fetch(request, env) {
    const handler = createWorkerHandler(env);
    return await handler(request);
  },
};

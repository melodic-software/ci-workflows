import {
  CloudflareKvAttachmentStore,
  createFeedbackIngressHandler,
  createKvRateLimiter,
  createMemoryRateLimiter,
  FEEDBACK_LIMITS,
  GitHubIssueSink,
} from "../../packages/automation-core/src/capabilities/feedback-ingress/index.ts";

const FALLBACK_MEMORY_LIMITERS = new Map();

function getFallbackMemoryLimiter(maxRequests) {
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
    hmacSecret.length >= 16 ? { secret: hmacSecret, expectedRepo: targetRepo } : undefined;
  return { cloudflareAccess, hmacInvite };
}

export function createWorkerHandler(env, overrides = {}) {
  const targetRepo = String(env?.TARGET_REPOSITORY ?? "").trim();
  const githubToken = String(env?.GITHUB_FEEDBACK_TOKEN ?? "").trim();
  const { cloudflareAccess, hmacInvite } = buildAuthConfig(env, overrides.fetchImpl);

  if (!targetRepo || !githubToken || (!cloudflareAccess && !hmacInvite)) {
    return async () =>
      new Response(JSON.stringify({ ok: false, error: "Feedback ingress is not configured" }), {
        status: 503,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        },
      });
  }

  const maxAttachmentBytes = parsePositiveInt(
    env?.MAX_ATTACHMENT_BYTES,
    FEEDBACK_LIMITS.defaultMaxAttachmentBytes,
  );
  const rateLimitPerHour = parsePositiveInt(
    env?.RATE_LIMIT_PER_HOUR,
    FEEDBACK_LIMITS.defaultRateLimitPerWindow,
  );

  const sink =
    overrides.sink ??
    new GitHubIssueSink({
      repository: targetRepo,
      token: githubToken,
      apiBaseUrl: String(env?.GITHUB_API_BASE_URL ?? "").trim() || undefined,
      fetchImpl: overrides.fetchImpl,
    });

  const attachmentStore =
    overrides.attachmentStore ??
    (env?.FEEDBACK_ATTACHMENTS_KV
      ? new CloudflareKvAttachmentStore({
          kv: env.FEEDBACK_ATTACHMENTS_KV,
          maxBytes: maxAttachmentBytes,
        })
      : undefined);

  const rateLimiter =
    overrides.rateLimiter ??
    (env?.FEEDBACK_RATELIMIT_KV
      ? createKvRateLimiter({
          kv: env.FEEDBACK_RATELIMIT_KV,
          maxRequests: rateLimitPerHour,
          windowMs: FEEDBACK_LIMITS.defaultRateLimitWindowMs,
        })
      : getFallbackMemoryLimiter(rateLimitPerHour));

  return createFeedbackIngressHandler({
    repository: targetRepo,
    allowedOrigins: parseCsv(env?.ALLOWED_ORIGINS),
    sink,
    attachmentStore,
    cloudflareAccess,
    hmacInvite,
    rateLimiter,
    maxAttachmentBytes,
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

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
  parseAllowedRepositories,
} from "../../packages/automation-core/src/capabilities/feedback-ingress/index.ts";
import {
  ISSUE_RULES_FILE,
  parseIssueTextRules,
  TEXT_NAMES_FROM_IDS,
} from "../../packages/automation-core/src/shared/text-rules/text-rules.ts";

const FALLBACK_MEMORY_LIMITERS = new Map();
const KV_LIMITERS_BY_BINDING = new WeakMap();
const APP_TOKEN_PROVIDERS = new Map();
const ISSUE_RULES_BY_FETCH = new WeakMap();
const ISSUE_RULES_URL = `https://raw.githubusercontent.com/melodic-software/standards/main/${ISSUE_RULES_FILE}`;
const ISSUE_RULES_MAX_AGE_MS = 60 * 60 * 1_000;
const ISSUE_RULES_RETRY_MS = 60 * 1_000;
const ISSUE_RULES_TIMEOUT_MS = 3_000;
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

async function downloadIssueRules(fetchImpl) {
  const response = await fetchImpl(ISSUE_RULES_URL, {
    signal: AbortSignal.timeout(ISSUE_RULES_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${ISSUE_RULES_URL} cannot be read (HTTP ${response.status})`);
  }
  return parseIssueTextRules(await response.json());
}

async function readIssueRules({ fetchImpl, now = Date.now }) {
  const latest = ISSUE_RULES_BY_FETCH.get(fetchImpl);
  if (latest && now() < latest.readAgainAt) return latest.rules;
  const keep = (rules, maxAgeMs) => {
    ISSUE_RULES_BY_FETCH.set(fetchImpl, { rules, readAgainAt: now() + maxAgeMs });
    return rules;
  };
  try {
    return keep(await downloadIssueRules(fetchImpl), ISSUE_RULES_MAX_AGE_MS);
  } catch (error) {
    console.error(
      JSON.stringify({
        service: "melodic-intake",
        kind: "issue_rules_error",
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
    return keep(latest?.rules ?? TEXT_NAMES_FROM_IDS.issue, ISSUE_RULES_RETRY_MS);
  }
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

function parseScopeRepoList(subject, list) {
  if (!Array.isArray(list)) {
    throw new Error(`CF_ACCESS_REPO_SCOPES entry "${subject}" must be an array of repositories`);
  }
  const entries = [];
  for (const item of list) {
    const val = String(item ?? "").trim();
    if (!val) continue;
    if (val !== "*") parseAllowedRepositories([val]);
    entries.push(val);
  }
  return entries;
}

function parseAccessRepoScopes(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return undefined;
  const parsed = JSON.parse(trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("CF_ACCESS_REPO_SCOPES must be a JSON object mapping subject to repo list");
  }
  const out = {};
  for (const [subject, list] of Object.entries(parsed)) {
    const key = subject.trim().toLowerCase();
    if (!key) throw new Error("CF_ACCESS_REPO_SCOPES contains an empty subject key");
    out[key] = parseScopeRepoList(subject, list);
  }
  return out;
}

function buildAuthConfig(env, fetchImpl, allowedRepositories) {
  const teamDomain = String(env?.CF_ACCESS_TEAM_DOMAIN ?? "").trim();
  const policyAud = String(env?.CF_ACCESS_POLICY_AUD ?? "").trim();
  const subjectAllowedRepositories = parseAccessRepoScopes(env?.CF_ACCESS_REPO_SCOPES);
  const cloudflareAccess =
    teamDomain && policyAud && !teamDomain.includes("<") && !policyAud.includes("<")
      ? {
          teamDomain,
          policyAud,
          fetchImpl,
          ...(subjectAllowedRepositories ? { subjectAllowedRepositories } : {}),
        }
      : undefined;
  const hmacSecret = String(env?.HMAC_INVITE_SECRET ?? "").trim();
  const singleRepo = allowedRepositories.length === 1 ? allowedRepositories[0] : undefined;
  const hmacInvite =
    hmacSecret.length >= 16
      ? {
          secret: hmacSecret,
          expectedRepo: singleRepo,
          requireRepo: true,
          expectedScope: "feedback",
        }
      : undefined;
  return { cloudflareAccess, hmacInvite };
}

function defaultAuditLogger(event) {
  if (event.kind === "submitted") return;
  const payload = JSON.stringify({ service: "melodic-intake", ...event });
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
    new Response(JSON.stringify({ ok: false, error: "Intake service is not configured" }), {
      status: 503,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
}

function getCachedAppTokenProvider({
  appId,
  installationId,
  privateKeyPem,
  repository,
  apiBaseUrl,
  fetchImpl,
}) {
  const cacheKey = `${appId}:${installationId}:${repository.toLowerCase()}:${apiBaseUrl ?? ""}`;
  const existing = APP_TOKEN_PROVIDERS.get(cacheKey);
  if (existing && existing.privateKeyPem === privateKeyPem) {
    return existing.provider;
  }
  const provider = createGitHubAppTokenProvider({
    appId,
    installationId,
    privateKeyPem,
    repository,
    apiBaseUrl,
    fetchImpl,
  });
  APP_TOKEN_PROVIDERS.set(cacheKey, { privateKeyPem, provider });
  return provider;
}

function buildTokenProviderForRepo({ env, overrides, repository, fetchImpl }) {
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
        repository,
        apiBaseUrl,
        fetchImpl,
        now: overrides.now,
      });
    }
    return getCachedAppTokenProvider({
      appId,
      installationId,
      privateKeyPem,
      repository,
      apiBaseUrl,
      fetchImpl,
    });
  }
  const staticToken = String(env?.GITHUB_INTAKE_TOKEN ?? env?.GITHUB_FEEDBACK_TOKEN ?? "").trim();
  return isGitHubAppInstallationToken(staticToken) ? async () => staticToken : null;
}

function assertSingleOwnerForAppInstallation(env, allowedRepos) {
  const hasAppCreds = Boolean(
    String(env?.GITHUB_APP_ID ?? "").trim() &&
      String(env?.GITHUB_APP_INSTALLATION_ID ?? "").trim() &&
      String(env?.GITHUB_APP_PRIVATE_KEY ?? "").trim(),
  );
  if (!hasAppCreds) return;
  const owners = new Set();
  for (const canonicalRepo of allowedRepos.values()) {
    const owner = canonicalRepo.split("/")[0]?.toLowerCase() ?? "";
    if (owner) owners.add(owner);
  }
  if (owners.size > 1) {
    throw new Error(
      `ALLOWED_REPOSITORIES spans multiple owners (${[...owners].join(", ")}) for a single GITHUB_APP_INSTALLATION_ID`,
    );
  }
}

function buildWorkerSinksAndStorage({
  env,
  overrides,
  allowedRepos,
  fetchImpl,
  maxAttachmentBytes,
}) {
  const apiBaseUrl = String(env?.GITHUB_API_BASE_URL ?? "").trim() || undefined;
  const sinkMap = new Map();
  if (!overrides.sink && !overrides.resolveSink) {
    assertSingleOwnerForAppInstallation(env, allowedRepos);
    for (const [repoKey, canonicalRepo] of allowedRepos) {
      const tokenProvider = buildTokenProviderForRepo({
        env,
        overrides,
        repository: canonicalRepo,
        fetchImpl,
      });
      if (!tokenProvider) return null;
      sinkMap.set(
        repoKey,
        new GitHubIssueSink({
          repository: canonicalRepo,
          tokenProvider,
          apiBaseUrl,
          fetchImpl,
          readIssueRules: () => readIssueRules({ fetchImpl, now: overrides.now }),
        }),
      );
    }
  }
  const resolveSink =
    overrides.resolveSink ??
    (overrides.sink
      ? () => overrides.sink
      : (repository) => {
          const sink = sinkMap.get(repository.toLowerCase());
          if (!sink) throw new Error(`No sink configured for repository "${repository}"`);
          return sink;
        });

  const attachmentsKv = env?.INTAKE_ATTACHMENTS_KV ?? env?.FEEDBACK_ATTACHMENTS_KV;
  const attachmentStore =
    overrides.attachmentStore ??
    (attachmentsKv
      ? new CloudflareKvAttachmentStore({ kv: attachmentsKv, maxBytes: maxAttachmentBytes })
      : undefined);
  return { resolveSink, attachmentStore };
}

function resolveWorkerRateLimiter(env, overrides, rateLimitPerHour) {
  if (overrides.rateLimiter) return overrides.rateLimiter;
  const rateLimitKv = env?.INTAKE_RATELIMIT_KV ?? env?.FEEDBACK_RATELIMIT_KV;
  const isolateLimiter = getIsolateMemoryLimiter(rateLimitPerHour);
  return rateLimitKv
    ? createCompositeRateLimiter([
        isolateLimiter,
        getIsolateKvLimiter(rateLimitKv, rateLimitPerHour),
      ])
    : isolateLimiter;
}

export function createWorkerHandler(env, overrides = {}) {
  const allowedList = parseCsv(env?.ALLOWED_REPOSITORIES ?? env?.TARGET_REPOSITORY);
  const fetchImpl = overrides.fetchImpl ?? DEFAULT_FETCH;
  const maxAttachmentBytes = parsePositiveInt(
    env?.MAX_ATTACHMENT_BYTES,
    FEEDBACK_LIMITS.defaultMaxAttachmentBytes,
  );
  const rateLimitPerHour = parsePositiveInt(
    env?.RATE_LIMIT_PER_HOUR,
    FEEDBACK_LIMITS.defaultRateLimitPerWindow,
  );

  try {
    const { cloudflareAccess, hmacInvite } = buildAuthConfig(env, fetchImpl, allowedList);
    if (allowedList.length === 0 || (!cloudflareAccess && !hmacInvite)) {
      return misconfiguredHandler();
    }
    const allowedRepos = parseAllowedRepositories(allowedList);
    const storage = buildWorkerSinksAndStorage({
      env,
      overrides,
      allowedRepos,
      fetchImpl,
      maxAttachmentBytes,
    });
    if (!storage) return misconfiguredHandler();
    return createFeedbackIngressHandler({
      allowedRepositories: [...allowedRepos.values()],
      allowedOrigins: parseCsv(env?.ALLOWED_ORIGINS),
      allowedTargets: parseCsv(env?.ALLOWED_TARGETS ?? env?.ALLOWED_TARGET_NUMBERS),
      attachmentPublicBaseUrl: String(env?.ATTACHMENT_PUBLIC_BASE_URL ?? "").trim() || undefined,
      resolveSink: storage.resolveSink,
      attachmentStore: storage.attachmentStore,
      cloudflareAccess,
      hmacInvite,
      rateLimiter: resolveWorkerRateLimiter(env, overrides, rateLimitPerHour),
      attachmentRateLimiter:
        overrides.attachmentRateLimiter ?? getIsolateMemoryLimiter(rateLimitPerHour * 10),
      onEvent: overrides.onEvent ?? defaultAuditLogger,
      maxAttachmentBytes,
      maxRequestBodyBytes: computeMaxRequestBodyBytes(maxAttachmentBytes),
      now: overrides.now,
      createId: overrides.createId,
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        service: "melodic-intake",
        kind: "config_error",
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
    return misconfiguredHandler();
  }
}

export default {
  async fetch(request, env) {
    const handler = createWorkerHandler(env);
    return await handler(request);
  },
};

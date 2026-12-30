import { sha256Hex } from "./attachment-stores.ts";
import { serveAuthenticatedAttachment } from "./feedback-attachment-route.ts";
import {
  type CloudflareAccessAuthConfig,
  type FeedbackAuthResult,
  type HmacInviteAuthConfig,
  verifyCloudflareAccessJwt,
  verifyHmacInviteToken,
} from "./feedback-auth.ts";
import { readBoundedJsonObject } from "./feedback-body.ts";
import {
  type AttachmentStore,
  computeMaxRequestBodyBytes,
  FEEDBACK_SCHEMA_VERSION,
  type FeedbackAuditLogger,
  type FeedbackIdentity,
  type FeedbackRateLimiter,
  type FeedbackSink,
  type FeedbackSubmissionRaw,
  type SanitizedFeedbackRecord,
} from "./feedback-contract.ts";
import { buildCorsHeaders, compileOriginAllowlist, isOriginAllowed } from "./feedback-cors.ts";
import {
  checkRateLimitSafe,
  emitAuditSafe as emitAudit,
  type FeedbackSinkResolver,
  jsonResponse,
  persistSubmissionWithRollback,
} from "./feedback-persistence.ts";
import { createMemoryRateLimiter } from "./feedback-rate-limit.ts";
import {
  type CompiledAllowedTargets,
  compileAllowedTargets,
  isIdentityAuthorizedForRepo,
  isTargetAllowedForRepoAndIdentity,
  normalizeSafeBaseUrl,
  parseAllowedRepositories,
  resolveTargetRepository,
} from "./feedback-routing.ts";
import { sanitizeFeedbackSubmission } from "./feedback-sanitizer.ts";

export type { FeedbackSinkResolver } from "./feedback-persistence.ts";

const ATTACHMENT_ROUTE_PREFIX = "/v1/attachments/";

export interface FeedbackIngressHandlerConfig {
  readonly repository?: string | undefined;
  readonly allowedRepositories?: readonly string[] | undefined;
  readonly allowedOrigins: readonly string[];
  readonly allowedTargetNumbers?: readonly number[] | undefined;
  readonly allowedTargets?: readonly string[] | undefined;
  readonly sink?: FeedbackSink | undefined;
  readonly resolveSink?: FeedbackSinkResolver | undefined;
  readonly attachmentStore?: AttachmentStore | undefined;
  readonly attachmentPublicBaseUrl?: string | undefined;
  readonly cloudflareAccess?: CloudflareAccessAuthConfig | undefined;
  readonly hmacInvite?: HmacInviteAuthConfig | undefined;
  readonly rateLimiter?: FeedbackRateLimiter | undefined;
  readonly attachmentRateLimiter?: FeedbackRateLimiter | undefined;
  readonly onEvent?: FeedbackAuditLogger | undefined;
  readonly maxAttachmentBytes?: number | undefined;
  readonly maxRequestBodyBytes?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly createId?: (() => string) | undefined;
}

interface HandlerDeps {
  readonly allowedRepos: ReadonlyMap<string, string>;
  readonly allowedTargets: CompiledAllowedTargets;
  readonly resolveSink: FeedbackSinkResolver;
  readonly attachmentBaseUrl: string | null;
  readonly rateLimiter: FeedbackRateLimiter;
  readonly attachmentRateLimiter: FeedbackRateLimiter;
  readonly maxBodyBytes: number;
  readonly nowFn: () => number;
  readonly idFn: () => string;
}

function extractInviteToken(request: Request): string {
  const direct = request.headers.get("x-feedback-token")?.trim() ?? "";
  if (direct !== "") return direct;
  const auth = request.headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

async function authenticateRequest(
  request: Request,
  config: FeedbackIngressHandlerConfig,
  deps: HandlerDeps,
  nowMs: number,
): Promise<FeedbackAuthResult> {
  const accessToken = request.headers.get("cf-access-jwt-assertion")?.trim() ?? "";
  if (accessToken !== "" && config.cloudflareAccess) {
    return await verifyCloudflareAccessJwt(accessToken, config.cloudflareAccess, nowMs);
  }
  const inviteToken = extractInviteToken(request);
  if (inviteToken !== "" && config.hmacInvite) {
    const singleRepo =
      deps.allowedRepos.size === 1 ? deps.allowedRepos.values().next().value : undefined;
    const hmacConfig: HmacInviteAuthConfig = {
      ...config.hmacInvite,
      expectedRepo: config.hmacInvite.expectedRepo ?? singleRepo,
      requireRepo: config.hmacInvite.requireRepo ?? true,
      expectedScope: config.hmacInvite.expectedScope ?? "feedback",
    };
    return await verifyHmacInviteToken(inviteToken, hmacConfig, nowMs);
  }
  return { ok: false, identity: null, error: "Authentication required" };
}

function defaultSubmissionId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `fb-${Date.now()}`;
}

async function repeatableSubmissionId(
  identity: FeedbackIdentity,
  repository: string,
  targetNumber: number | null,
  senderId: string,
): Promise<string> {
  const parts = [identity.authMethod, identity.subject, repository, targetNumber, senderId];
  return await sha256Hex(new TextEncoder().encode(JSON.stringify(parts)));
}

async function gateAuthAndRateLimit(
  request: Request,
  config: FeedbackIngressHandlerConfig,
  deps: HandlerDeps,
  cors: Readonly<Record<string, string>>,
  routeClass: "intake" | "attachment",
): Promise<
  | { readonly ok: true; readonly identity: FeedbackIdentity; readonly nowMs: number }
  | { readonly ok: false; readonly response: Response }
> {
  const nowMs = deps.nowFn();
  const auth = await authenticateRequest(request, config, deps, nowMs);
  if (!auth.ok || !auth.identity) {
    emitAudit(config.onEvent, { kind: "auth_failed", reason: auth.error || "Unauthorized" });
    return {
      ok: false,
      response: jsonResponse(401, { ok: false, error: auth.error || "Unauthorized" }, cors),
    };
  }
  const limiter = routeClass === "attachment" ? deps.attachmentRateLimiter : deps.rateLimiter;
  const keyPrefix = routeClass === "attachment" ? "attachment:" : "";
  const rateError = await checkRateLimitSafe(
    limiter,
    `${keyPrefix}${auth.identity.authMethod}:${auth.identity.subject}`,
    nowMs,
    config.onEvent,
    cors,
  );
  if (rateError) return { ok: false, response: rateError };
  return { ok: true, identity: auth.identity, nowMs };
}

function authorizeRepositoryForIdentity(
  rawRepo: unknown,
  identity: FeedbackIdentity,
  deps: HandlerDeps,
  onEvent: FeedbackAuditLogger | undefined,
  cors: Readonly<Record<string, string>>,
):
  | { readonly ok: true; readonly repository: string }
  | { readonly ok: false; readonly response: Response } {
  const repoCheck = resolveTargetRepository(rawRepo, deps.allowedRepos);
  if (!repoCheck.ok) {
    if (repoCheck.denied) {
      emitAudit(onEvent, {
        kind: "repository_denied",
        authMethod: identity.authMethod,
        reason: String(rawRepo ?? ""),
      });
    }
    return {
      ok: false,
      response: jsonResponse(repoCheck.status, { ok: false, error: repoCheck.error }, cors),
    };
  }
  if (
    !isIdentityAuthorizedForRepo(
      identity,
      repoCheck.repository.toLowerCase(),
      deps.allowedRepos.size,
    )
  ) {
    emitAudit(onEvent, {
      kind: "repository_denied",
      authMethod: identity.authMethod,
      reason: `mismatch:${repoCheck.repository}`,
    });
    return {
      ok: false,
      response: jsonResponse(
        403,
        { ok: false, error: "Credential is not authorized for target repository" },
        cors,
      ),
    };
  }
  return { ok: true, repository: repoCheck.repository };
}

async function handleIntakePost(
  request: Request,
  requestOrigin: string,
  config: FeedbackIngressHandlerConfig,
  deps: HandlerDeps,
  cors: Readonly<Record<string, string>>,
): Promise<Response> {
  const gated = await gateAuthAndRateLimit(request, config, deps, cors, "intake");
  if (!gated.ok) return gated.response;

  const bodyCheck = await readBoundedJsonObject(request, deps.maxBodyBytes);
  if (!bodyCheck.ok) {
    return jsonResponse(bodyCheck.status, { ok: false, error: bodyCheck.error }, cors);
  }
  const rawBody = bodyCheck.value as FeedbackSubmissionRaw;
  const repoAuth = authorizeRepositoryForIdentity(
    rawBody.repository,
    gated.identity,
    deps,
    config.onEvent,
    cors,
  );
  if (!repoAuth.ok) return repoAuth.response;

  const sanitized = sanitizeFeedbackSubmission(rawBody, {
    maxAttachmentBytes: config.maxAttachmentBytes,
  });
  if (!sanitized.ok || !sanitized.draft) {
    return jsonResponse(400, { ok: false, errors: sanitized.errors }, cors);
  }
  if (
    !isTargetAllowedForRepoAndIdentity(
      gated.identity,
      repoAuth.repository,
      sanitized.draft.targetNumber,
      deps.allowedTargets,
    )
  ) {
    emitAudit(config.onEvent, {
      kind: "target_denied",
      authMethod: gated.identity.authMethod,
      reason: `target=${String(sanitized.draft.targetNumber)}`,
    });
    return jsonResponse(
      403,
      { ok: false, error: "Target issue/PR is not authorized for this credential" },
      cors,
    );
  }
  const { senderId, targetNumber } = sanitized.draft;
  const record: SanitizedFeedbackRecord = {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    id:
      senderId === null
        ? deps.idFn()
        : await repeatableSubmissionId(gated.identity, repoAuth.repository, targetNumber, senderId),
    submittedAt: new Date(gated.nowMs).toISOString(),
    actor: gated.identity.subject,
    authMethod: gated.identity.authMethod,
    repository: repoAuth.repository,
    targetNumber,
    category: sanitized.draft.category,
    decision: sanitized.draft.decision,
    message: sanitized.draft.message,
    pagePath: sanitized.draft.pagePath,
    viewport: sanitized.draft.viewport,
    pins: sanitized.draft.pins,
    attachments: [],
    redactionCount: sanitized.draft.redactionCount,
  };
  const effectiveBaseUrl =
    typeof config.attachmentStore?.get === "function"
      ? (deps.attachmentBaseUrl ?? normalizeSafeBaseUrl(requestOrigin))
      : null;
  return await persistSubmissionWithRollback({
    attachmentStore: config.attachmentStore,
    resolveSink: deps.resolveSink,
    onEvent: config.onEvent,
    record,
    mayBeRepeated: senderId !== null,
    attachments: sanitized.draft.attachments,
    attachmentBaseUrl: effectiveBaseUrl,
    cors,
  });
}

function resolveAttachmentBaseUrl(raw?: string): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const normalized = normalizeSafeBaseUrl(trimmed);
  if (!normalized) {
    throw new Error(`Invalid attachmentPublicBaseUrl "${raw}"`);
  }
  return normalized;
}

function buildHandlerDeps(config: FeedbackIngressHandlerConfig): HandlerDeps {
  const rawRepoList =
    config.allowedRepositories && config.allowedRepositories.length > 0
      ? config.allowedRepositories
      : config.repository
        ? [config.repository]
        : [];
  const allowedRepos = parseAllowedRepositories(rawRepoList);
  if (allowedRepos.size === 0) {
    throw new Error("At least one valid repository must be configured");
  }
  const resolveSink: FeedbackSinkResolver | undefined =
    config.resolveSink ?? (config.sink ? () => config.sink as FeedbackSink : undefined);
  if (!resolveSink) {
    throw new Error("Either sink or resolveSink must be configured");
  }
  const defaultBodyCap = computeMaxRequestBodyBytes(config.maxAttachmentBytes);
  return {
    allowedRepos,
    allowedTargets: compileAllowedTargets(config.allowedTargetNumbers, config.allowedTargets),
    resolveSink,
    attachmentBaseUrl: resolveAttachmentBaseUrl(config.attachmentPublicBaseUrl),
    rateLimiter: config.rateLimiter ?? createMemoryRateLimiter(),
    attachmentRateLimiter:
      config.attachmentRateLimiter ?? createMemoryRateLimiter({ maxRequests: 200 }),
    maxBodyBytes: config.maxRequestBodyBytes ?? defaultBodyCap,
    nowFn: config.now ?? (() => Date.now()),
    idFn: config.createId ?? defaultSubmissionId,
  };
}

async function dispatchAuthorizedRoute(
  request: Request,
  url: URL,
  config: FeedbackIngressHandlerConfig,
  deps: HandlerDeps,
  cors: Readonly<Record<string, string>>,
): Promise<Response> {
  if (request.method === "GET" && url.pathname === "/health") {
    return jsonResponse(200, { ok: true, service: "melodic-intake" }, cors);
  }
  if (request.method === "GET" && url.pathname.startsWith(ATTACHMENT_ROUTE_PREFIX)) {
    const gated = await gateAuthAndRateLimit(request, config, deps, cors, "attachment");
    if (!gated.ok) return gated.response;
    return await serveAuthenticatedAttachment({
      rawKeyTail: url.pathname.slice(ATTACHMENT_ROUTE_PREFIX.length),
      identity: gated.identity,
      allowedRepos: deps.allowedRepos,
      allowedTargets: deps.allowedTargets,
      attachmentStore: config.attachmentStore,
      onEvent: config.onEvent,
      cors,
    });
  }
  if (
    request.method === "POST" &&
    (url.pathname === "/v1/intake" || url.pathname === "/feedback")
  ) {
    return await handleIntakePost(request, url.origin, config, deps, cors);
  }
  return jsonResponse(404, { ok: false, error: "Not found" }, cors);
}

export function createFeedbackIngressHandler(
  config: FeedbackIngressHandlerConfig,
): (request: Request) => Promise<Response> {
  const allowlist = compileOriginAllowlist(config.allowedOrigins);
  if (allowlist.rejected.length > 0) {
    emitAudit(config.onEvent, {
      kind: "origin_config_invalid",
      reason: allowlist.rejected.join(", "),
    });
  }
  const deps = buildHandlerDeps(config);

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (origin !== null && !isOriginAllowed(origin, allowlist)) {
      emitAudit(config.onEvent, { kind: "origin_denied", reason: origin });
      return jsonResponse(403, { ok: false, error: "Origin not allowed" });
    }
    const cors = buildCorsHeaders(origin, allowlist);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }
    return await dispatchAuthorizedRoute(request, url, config, deps, cors);
  };
}

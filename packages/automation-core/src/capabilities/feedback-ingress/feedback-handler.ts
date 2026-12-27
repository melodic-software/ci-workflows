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
  type FeedbackRateLimitDecision,
  type FeedbackRateLimiter,
  type FeedbackSink,
  type FeedbackSubmissionRaw,
  type SanitizedFeedbackRecord,
  type StoredFeedbackAttachment,
  type ValidatedFeedbackAttachment,
} from "./feedback-contract.ts";
import { buildCorsHeaders, compileOriginAllowlist, isOriginAllowed } from "./feedback-cors.ts";
import { createMemoryRateLimiter } from "./feedback-rate-limit.ts";
import { sanitizeFeedbackSubmission } from "./feedback-sanitizer.ts";

const JSON_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
});

export interface FeedbackIngressHandlerConfig {
  readonly repository: string;
  readonly allowedOrigins: readonly string[];
  readonly allowedTargetNumbers?: readonly number[] | undefined;
  readonly sink: FeedbackSink;
  readonly attachmentStore?: AttachmentStore | undefined;
  readonly cloudflareAccess?: CloudflareAccessAuthConfig | undefined;
  readonly hmacInvite?: HmacInviteAuthConfig | undefined;
  readonly rateLimiter?: FeedbackRateLimiter | undefined;
  readonly onEvent?: FeedbackAuditLogger | undefined;
  readonly maxAttachmentBytes?: number | undefined;
  readonly maxRequestBodyBytes?: number | undefined;
  readonly now?: (() => number) | undefined;
  readonly createId?: (() => string) | undefined;
}

function jsonResponse(
  status: number,
  body: Readonly<Record<string, unknown>>,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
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
  nowMs: number,
): Promise<FeedbackAuthResult> {
  const accessToken = request.headers.get("cf-access-jwt-assertion")?.trim() ?? "";
  if (accessToken !== "" && config.cloudflareAccess) {
    return await verifyCloudflareAccessJwt(accessToken, config.cloudflareAccess, nowMs);
  }
  const inviteToken = extractInviteToken(request);
  if (inviteToken !== "" && config.hmacInvite) {
    const hmacConfig: HmacInviteAuthConfig = {
      ...config.hmacInvite,
      expectedRepo: config.hmacInvite.expectedRepo ?? config.repository,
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

function emitAudit(
  onEvent: FeedbackAuditLogger | undefined,
  event: Parameters<FeedbackAuditLogger>[0],
): void {
  if (!onEvent) return;
  try {
    onEvent(event);
  } catch {}
}

async function rollbackAttachments(
  store: AttachmentStore | undefined,
  stored: readonly StoredFeedbackAttachment[],
  submissionId: string,
  onEvent: FeedbackAuditLogger | undefined,
): Promise<void> {
  if (!store || stored.length === 0) return;
  if (typeof store.delete !== "function") {
    emitAudit(onEvent, {
      kind: "attachment_orphaned",
      submissionId,
      reason: stored.map((item) => item.key).join(","),
    });
    return;
  }
  const failedKeys: string[] = [];
  for (const item of stored) {
    try {
      await store.delete(item.key);
    } catch {
      failedKeys.push(item.key);
    }
  }
  if (failedKeys.length > 0) {
    emitAudit(onEvent, {
      kind: "attachment_orphaned",
      submissionId,
      reason: failedKeys.join(","),
    });
  }
}

async function persistDraftAttachments(
  config: FeedbackIngressHandlerConfig,
  submissionId: string,
  submittedAt: string,
  attachments: readonly ValidatedFeedbackAttachment[],
): Promise<{
  readonly ok: boolean;
  readonly stored: readonly StoredFeedbackAttachment[];
  readonly error: string;
}> {
  if (attachments.length === 0) return { ok: true, stored: [], error: "" };
  if (!config.attachmentStore) {
    return { ok: false, stored: [], error: "Attachments are not enabled on this ingress" };
  }
  const stored: StoredFeedbackAttachment[] = [];
  try {
    for (let index = 0; index < attachments.length; index += 1) {
      const attachment = attachments[index];
      if (!attachment) continue;
      stored.push(
        await config.attachmentStore.put({ submissionId, submittedAt, attachment, index }),
      );
    }
    return { ok: true, stored, error: "" };
  } catch (error) {
    await rollbackAttachments(config.attachmentStore, stored, submissionId, config.onEvent);
    throw error;
  }
}

function isTargetAllowedForIdentity(
  identity: FeedbackIdentity,
  targetNumber: number | null,
  allowedTargets: ReadonlySet<number>,
): boolean {
  if (identity.allowedTargetNumber !== undefined) {
    return targetNumber === identity.allowedTargetNumber;
  }
  if (targetNumber === null) return true;
  return allowedTargets.has(targetNumber);
}

interface HandlerDeps {
  readonly rateLimiter: FeedbackRateLimiter;
  readonly allowedTargets: ReadonlySet<number>;
  readonly maxBodyBytes: number;
  readonly nowFn: () => number;
  readonly idFn: () => string;
}

async function checkRateLimitSafe(
  rateLimiter: FeedbackRateLimiter,
  identityKey: string,
  nowMs: number,
  onEvent: FeedbackAuditLogger | undefined,
  cors: Readonly<Record<string, string>>,
): Promise<Response | null> {
  let rate: FeedbackRateLimitDecision;
  try {
    rate = await rateLimiter.checkAndConsume(identityKey, nowMs);
  } catch (error) {
    emitAudit(onEvent, {
      kind: "rate_limit_error",
      reason: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse(
      503,
      { ok: false, error: "Rate limiter unavailable" },
      { ...cors, "retry-after": "60" },
    );
  }
  if (!rate.allowed) {
    emitAudit(onEvent, { kind: "rate_limited", reason: identityKey });
    return jsonResponse(
      429,
      { ok: false, error: "Rate limit exceeded", retryAfterSeconds: rate.retryAfterSeconds },
      { ...cors, "retry-after": String(rate.retryAfterSeconds) },
    );
  }
  return null;
}

async function persistRecordWithRollback(
  config: FeedbackIngressHandlerConfig,
  record: SanitizedFeedbackRecord,
  attachments: readonly ValidatedFeedbackAttachment[],
  cors: Readonly<Record<string, string>>,
): Promise<Response> {
  let storedAttachments: readonly StoredFeedbackAttachment[] = [];
  try {
    const attResult = await persistDraftAttachments(
      config,
      record.id,
      record.submittedAt,
      attachments,
    );
    if (!attResult.ok) {
      return jsonResponse(400, { ok: false, error: attResult.error }, cors);
    }
    storedAttachments = attResult.stored;
  } catch (error) {
    emitAudit(config.onEvent, {
      kind: "attachment_error",
      submissionId: record.id,
      reason: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse(502, { ok: false, error: "Feedback attachment storage failed" }, cors);
  }

  const finalRecord: SanitizedFeedbackRecord = { ...record, attachments: storedAttachments };
  let sinkName: string;
  try {
    const sinkResult = await config.sink.persist(finalRecord);
    sinkName = sinkResult.sink;
  } catch (error) {
    await rollbackAttachments(
      config.attachmentStore,
      storedAttachments,
      finalRecord.id,
      config.onEvent,
    );
    emitAudit(config.onEvent, {
      kind: "sink_error",
      submissionId: finalRecord.id,
      reason: error instanceof Error ? error.message : String(error),
    });
    return jsonResponse(502, { ok: false, error: "Feedback sink persistence failed" }, cors);
  }
  emitAudit(config.onEvent, {
    kind: "submitted",
    submissionId: finalRecord.id,
    authMethod: finalRecord.authMethod,
  });
  return jsonResponse(
    201,
    {
      ok: true,
      id: finalRecord.id,
      sink: sinkName,
      attachmentsCount: storedAttachments.length,
      redactionCount: finalRecord.redactionCount,
    },
    cors,
  );
}

async function handleFeedbackPost(
  request: Request,
  config: FeedbackIngressHandlerConfig,
  deps: HandlerDeps,
  cors: Readonly<Record<string, string>>,
): Promise<Response> {
  const nowMs = deps.nowFn();
  const auth = await authenticateRequest(request, config, nowMs);
  if (!auth.ok || !auth.identity) {
    emitAudit(config.onEvent, { kind: "auth_failed", reason: auth.error || "Unauthorized" });
    return jsonResponse(401, { ok: false, error: auth.error || "Unauthorized" }, cors);
  }
  const rateError = await checkRateLimitSafe(
    deps.rateLimiter,
    `${auth.identity.authMethod}:${auth.identity.subject}`,
    nowMs,
    config.onEvent,
    cors,
  );
  if (rateError) return rateError;

  const bodyCheck = await readBoundedJsonObject(request, deps.maxBodyBytes);
  if (!bodyCheck.ok) {
    return jsonResponse(bodyCheck.status, { ok: false, error: bodyCheck.error }, cors);
  }
  const sanitized = sanitizeFeedbackSubmission(bodyCheck.value as FeedbackSubmissionRaw, {
    maxAttachmentBytes: config.maxAttachmentBytes,
  });
  if (!sanitized.ok || !sanitized.draft) {
    return jsonResponse(400, { ok: false, errors: sanitized.errors }, cors);
  }
  if (
    !isTargetAllowedForIdentity(auth.identity, sanitized.draft.targetNumber, deps.allowedTargets)
  ) {
    emitAudit(config.onEvent, {
      kind: "target_denied",
      authMethod: auth.identity.authMethod,
      reason: `target=${String(sanitized.draft.targetNumber)}`,
    });
    return jsonResponse(
      403,
      { ok: false, error: "Target issue/PR is not authorized for this credential" },
      cors,
    );
  }
  const record: SanitizedFeedbackRecord = {
    schemaVersion: FEEDBACK_SCHEMA_VERSION,
    id: deps.idFn(),
    submittedAt: new Date(nowMs).toISOString(),
    actor: auth.identity.subject,
    authMethod: auth.identity.authMethod,
    repository: config.repository,
    targetNumber: sanitized.draft.targetNumber,
    category: sanitized.draft.category,
    decision: sanitized.draft.decision,
    message: sanitized.draft.message,
    pagePath: sanitized.draft.pagePath,
    viewport: sanitized.draft.viewport,
    pins: sanitized.draft.pins,
    attachments: [],
    redactionCount: sanitized.draft.redactionCount,
  };
  return await persistRecordWithRollback(config, record, sanitized.draft.attachments, cors);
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
  const allowedTargets = new Set(
    (config.allowedTargetNumbers ?? []).filter((n) => Number.isSafeInteger(n) && n > 0),
  );
  const defaultBodyCap = computeMaxRequestBodyBytes(config.maxAttachmentBytes);
  const deps: HandlerDeps = {
    rateLimiter: config.rateLimiter ?? createMemoryRateLimiter(),
    allowedTargets,
    maxBodyBytes: config.maxRequestBodyBytes ?? defaultBodyCap,
    nowFn: config.now ?? (() => Date.now()),
    idFn: config.createId ?? defaultSubmissionId,
  };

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
    if (request.method === "GET" && url.pathname === "/health") {
      return jsonResponse(200, { ok: true, service: "feedback-ingress" }, cors);
    }
    if (request.method !== "POST" || url.pathname !== "/feedback") {
      return jsonResponse(404, { ok: false, error: "Not found" }, cors);
    }
    return await handleFeedbackPost(request, config, deps, cors);
  };
}
